#include <algorithm>
#include <cctype>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include <opencv2/core.hpp>
#include <opencv2/features2d.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/stitching.hpp>

#include "dji_nadir.hpp"
#include "dji_pose_stitch.hpp"
#include "panorama.hpp"

namespace fs = std::filesystem;

namespace {

class TrackedSphericalWarper final : public cv::SphericalWarper {
public:
    cv::Ptr<cv::detail::RotationWarper> create(float value) const override {
        scale = value;
        return cv::SphericalWarper::create(value);
    }

    mutable float scale = 0;
};

class TrackedBlender final : public cv::detail::Blender {
public:
    explicit TrackedBlender(cv::Ptr<cv::detail::Blender> blender) : blender_(std::move(blender)) {}

    void prepare(cv::Rect bounds) override {
        crop = bounds;
        blender_->prepare(bounds);
    }
    void feed(cv::InputArray image, cv::InputArray mask, cv::Point corner) override {
        blender_->feed(image, mask, corner);
    }
    void blend(cv::InputOutputArray image, cv::InputOutputArray mask) override {
        blender_->blend(image, mask);
    }

    cv::Rect crop;

private:
    cv::Ptr<cv::detail::Blender> blender_;
};

struct StitchOptions {
    std::string input_dir;
    std::string output_path;
    std::string mode = "BALL";               // BALL | SECTOR
    std::string stitch_mode = "panorama";    // panorama | scans
    int out_width = 4096;
    int max_tile_width = 1280;               // 0 = keep original resolution
    int quality = 92;                        // JPEG quality 1..100
    int sky_blur = 51;                       // odd kernel width for sky/border blur
    double reg_resol = 0.6;                  // registration megapixel (-1 = orig)
    double seam_resol = 0.1;                 // seam estimation megapixel
    double comp_resol = 1.0;                 // compositing megapixel (-1 = orig)
    double conf_thresh = 0.8;                // pano confidence threshold
    std::string finder = "orb";              // orb | akaze | brisk
    int nfeatures = 1500;                    // ORB max keypoints
    std::string warper = "spherical";        // spherical | cylindrical | plane
    std::string wave_correct = "horiz";      // horiz | vert | none
    std::string seam = "gc_color";           // gc_color | gc_colorgrad | voronoi | none
    std::string exposure = "gain_blocks";    // gain_blocks | gain | channels | channels_blocks | none
    std::string blend = "multiband";         // multiband | feather | none
    int blend_bands = 5;                     // MultiBandBlender pyramid bands
    double feather_sharpness = 0.02;         // FeatherBlender sharpness
    bool fallback_default = true;            // retry with default Stitcher on failure
    bool use_dji_pose = true;                // use DJI XMP yaw/pitch/roll + GraphCut when available
};

std::string to_upper(std::string s) {
    for (char& c : s) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    return s;
}

std::string to_lower(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::string json_escape(const std::string& s) {
    std::ostringstream oss;
    for (char c : s) {
        switch (c) {
            case '\\': oss << "\\\\"; break;
            case '"':  oss << "\\\""; break;
            case '\n': oss << "\\n"; break;
            case '\r': oss << "\\r"; break;
            case '\t': oss << "\\t"; break;
            default:   oss << c; break;
        }
    }
    return oss.str();
}

int fail_json(const std::string& msg, int code = 1) {
    std::cerr << "{\"ok\":false,\"error\":\"" << json_escape(msg) << "\"}\n";
    return code;
}

void emit_progress(int pct, const std::string& msg) {
    std::cout << "{\"progress\":" << pct << ",\"message\":\"" << json_escape(msg) << "\"}\n" << std::flush;
}

void print_help() {
    std::cout <<
        "Usage: pano-stitch-cli --input-dir <dir> --output <out.jpg> [options]\n"
        "  --mode <BALL|SECTOR>                Output vertical anchoring (default: BALL)\n"
        "  --stitch-mode <panorama|scans>      OpenCV Stitcher mode (default: panorama)\n"
        "  --out-width <int>                   2:1 output width (default: 4096)\n"
        "  --max-tile-width <int>              Pre-resize tile width cap, 0=off (default: 1280)\n"
        "  --quality <1..100>                  JPEG quality (default: 92)\n"
        "  --sky-blur <int>                    Odd Gaussian blur width for zenith cap (default: 51)\n"
        "  --reg-resol <double>                Registration Mpx, -1=orig (default: 0.6)\n"
        "  --seam-resol <double>               Seam estimation Mpx (default: 0.1)\n"
        "  --comp-resol <double>               Compositing Mpx, -1=orig (default: 1.0)\n"
        "  --conf-thresh <double>              Pano confidence threshold (default: 0.8)\n"
        "  --finder <orb|akaze|brisk>          Feature detector (default: orb)\n"
        "  --nfeatures <int>                   ORB max keypoints (default: 1500)\n"
        "  --warper <spherical|cylindrical|plane> Projection warper (default: spherical)\n"
        "  --wave-correct <horiz|vert|none>    Wave correction mode (default: horiz)\n"
        "  --seam <gc_color|gc_colorgrad|voronoi|none> Seam finder (default: gc_color)\n"
        "  --exposure <gain_blocks|gain|channels|channels_blocks|none> Exposure compensator\n"
        "  --blend <multiband|feather|none>    Blender type (default: multiband)\n"
        "  --blend-bands <int>                 Multi-band pyramid levels (default: 5)\n"
        "  --feather-sharpness <double>        Feather blender sharpness (default: 0.02)\n"
        "  --fallback-default <0|1>            Retry with default Stitcher on failure (default: 1)\n"
        "  --version                           Print OpenCV version JSON\n";
}

cv::Ptr<cv::Stitcher> build_stitcher(const StitchOptions& opt) {
    auto smode = (to_lower(opt.stitch_mode) == "scans") ? cv::Stitcher::SCANS : cv::Stitcher::PANORAMA;
    auto stitcher = cv::Stitcher::create(smode);

    stitcher->setRegistrationResol(opt.reg_resol);
    stitcher->setSeamEstimationResol(opt.seam_resol);
    stitcher->setCompositingResol(opt.comp_resol);
    stitcher->setPanoConfidenceThresh(opt.conf_thresh);

    std::string f = to_lower(opt.finder);
    if (f == "akaze") {
        stitcher->setFeaturesFinder(cv::AKAZE::create());
    } else if (f == "brisk") {
        stitcher->setFeaturesFinder(cv::BRISK::create());
    } else {
        stitcher->setFeaturesFinder(cv::ORB::create(std::max(200, opt.nfeatures)));
    }

    std::string wp = to_lower(opt.warper);
    if (wp == "cylindrical") {
        stitcher->setWarper(cv::makePtr<cv::CylindricalWarper>());
    } else if (wp == "plane") {
        stitcher->setWarper(cv::makePtr<cv::PlaneWarper>());
    } else {
        stitcher->setWarper(cv::makePtr<cv::SphericalWarper>());
    }

    std::string wc = to_lower(opt.wave_correct);
    if (wc == "none") {
        stitcher->setWaveCorrection(false);
    } else if (wc == "vert") {
        stitcher->setWaveCorrection(true);
        stitcher->setWaveCorrectKind(cv::detail::WAVE_CORRECT_VERT);
    } else {
        stitcher->setWaveCorrection(true);
        stitcher->setWaveCorrectKind(cv::detail::WAVE_CORRECT_HORIZ);
    }

    std::string sm = to_lower(opt.seam);
    if (sm == "none") {
        stitcher->setSeamFinder(cv::makePtr<cv::detail::NoSeamFinder>());
    } else if (sm == "voronoi") {
        stitcher->setSeamFinder(cv::makePtr<cv::detail::VoronoiSeamFinder>());
    } else if (sm == "gc_colorgrad") {
        stitcher->setSeamFinder(cv::makePtr<cv::detail::GraphCutSeamFinder>(
            cv::detail::GraphCutSeamFinderBase::COST_COLOR_GRAD));
    } else {
        stitcher->setSeamFinder(cv::makePtr<cv::detail::GraphCutSeamFinder>(
            cv::detail::GraphCutSeamFinderBase::COST_COLOR));
    }

    std::string ex = to_lower(opt.exposure);
    if (ex == "none") {
        stitcher->setExposureCompensator(
            cv::detail::ExposureCompensator::createDefault(cv::detail::ExposureCompensator::NO));
    } else if (ex == "gain") {
        stitcher->setExposureCompensator(
            cv::detail::ExposureCompensator::createDefault(cv::detail::ExposureCompensator::GAIN));
    } else if (ex == "channels") {
        stitcher->setExposureCompensator(
            cv::detail::ExposureCompensator::createDefault(cv::detail::ExposureCompensator::CHANNELS));
    } else if (ex == "channels_blocks") {
        stitcher->setExposureCompensator(
            cv::detail::ExposureCompensator::createDefault(cv::detail::ExposureCompensator::CHANNELS_BLOCKS));
    } else {
        stitcher->setExposureCompensator(
            cv::detail::ExposureCompensator::createDefault(cv::detail::ExposureCompensator::GAIN_BLOCKS));
    }

    std::string bl = to_lower(opt.blend);
    if (bl == "none") {
        stitcher->setBlender(cv::detail::Blender::createDefault(cv::detail::Blender::NO));
    } else if (bl == "feather") {
        stitcher->setBlender(cv::makePtr<cv::detail::FeatherBlender>(static_cast<float>(opt.feather_sharpness)));
    } else {
        stitcher->setBlender(cv::makePtr<cv::detail::MultiBandBlender>(false, std::clamp(opt.blend_bands, 1, 10)));
    }

    return stitcher;
}

}  // namespace

int main(int argc, char** argv) {
    StitchOptions opt;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        auto next_val = [&](std::string& dst) -> bool {
            if (i + 1 >= argc) return false;
            dst = argv[++i];
            return true;
        };
        std::string tmp;
        if (arg == "--help" || arg == "-h") {
            print_help();
            return 0;
        } else if (arg == "--version") {
            std::cout << "{\"ok\":true,\"opencv\":\"" << json_escape(CV_VERSION) << "\"}\n";
            return 0;
        } else if (arg == "--input-dir" && next_val(tmp)) {
            opt.input_dir = tmp;
        } else if (arg == "--output" && next_val(tmp)) {
            opt.output_path = tmp;
        } else if (arg == "--mode" && next_val(tmp)) {
            opt.mode = to_upper(tmp);
        } else if (arg == "--stitch-mode" && next_val(tmp)) {
            opt.stitch_mode = tmp;
        } else if (arg == "--out-width" && next_val(tmp)) {
            opt.out_width = std::max(512, std::stoi(tmp));
        } else if (arg == "--max-tile-width" && next_val(tmp)) {
            opt.max_tile_width = std::max(0, std::stoi(tmp));
        } else if (arg == "--quality" && next_val(tmp)) {
            opt.quality = std::clamp(std::stoi(tmp), 1, 100);
        } else if (arg == "--sky-blur" && next_val(tmp)) {
            opt.sky_blur = std::max(3, std::stoi(tmp));
        } else if (arg == "--reg-resol" && next_val(tmp)) {
            opt.reg_resol = std::stod(tmp);
        } else if (arg == "--seam-resol" && next_val(tmp)) {
            opt.seam_resol = std::stod(tmp);
        } else if (arg == "--comp-resol" && next_val(tmp)) {
            opt.comp_resol = std::stod(tmp);
        } else if (arg == "--conf-thresh" && next_val(tmp)) {
            opt.conf_thresh = std::stod(tmp);
        } else if (arg == "--finder" && next_val(tmp)) {
            opt.finder = tmp;
        } else if (arg == "--nfeatures" && next_val(tmp)) {
            opt.nfeatures = std::stoi(tmp);
        } else if (arg == "--warper" && next_val(tmp)) {
            opt.warper = tmp;
        } else if (arg == "--wave-correct" && next_val(tmp)) {
            opt.wave_correct = tmp;
        } else if (arg == "--seam" && next_val(tmp)) {
            opt.seam = tmp;
        } else if (arg == "--exposure" && next_val(tmp)) {
            opt.exposure = tmp;
        } else if (arg == "--blend" && next_val(tmp)) {
            opt.blend = tmp;
        } else if (arg == "--blend-bands" && next_val(tmp)) {
            opt.blend_bands = std::stoi(tmp);
        } else if (arg == "--feather-sharpness" && next_val(tmp)) {
            opt.feather_sharpness = std::stod(tmp);
        } else if (arg == "--fallback-default" && next_val(tmp)) {
            opt.fallback_default = (std::stoi(tmp) != 0);
        } else if (arg == "--use-dji-pose" && next_val(tmp)) {
            opt.use_dji_pose = (std::stoi(tmp) != 0);
        }
    }

    if (opt.input_dir.empty() || opt.output_path.empty()) {
        return fail_json("usage: pano-stitch-cli --input-dir <dir> --output <out.jpg> [options]", 2);
    }

    auto t0 = std::chrono::steady_clock::now();

    std::vector<fs::path> tile_paths;
    std::error_code ec;
    for (const auto& entry : fs::directory_iterator(opt.input_dir, ec)) {
        if (!entry.is_regular_file()) continue;
        std::string ext = to_lower(entry.path().extension().string());
        if (ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".webp") {
            tile_paths.push_back(entry.path());
        }
    }
    if (ec) {
        return fail_json("failed to read input directory: " + ec.message());
    }

    std::sort(tile_paths.begin(), tile_paths.end(),
              [](const fs::path& a, const fs::path& b) { return a.filename().string() < b.filename().string(); });

    std::vector<cv::Mat> imgs;
    std::vector<fs::path> decoded_paths;
    std::vector<std::optional<DjiNadirPose>> nadir_poses;
    std::vector<DjiFullPose> full_poses;
    bool all_have_full_pose = true;
    imgs.reserve(tile_paths.size());
    for (const auto& p : tile_paths) {
        cv::Mat img = cv::imread(p.string(), cv::IMREAD_COLOR);
        if (!img.empty()) {
            if (opt.max_tile_width > 0 && img.cols > opt.max_tile_width) {
                double scale = static_cast<double>(opt.max_tile_width) / static_cast<double>(img.cols);
                int new_h = std::max(1, static_cast<int>(std::llround(img.rows * scale)));
                cv::resize(img, img, cv::Size(opt.max_tile_width, new_h), 0, 0, cv::INTER_AREA);
            }
            imgs.push_back(std::move(img));
            decoded_paths.push_back(p);
            nadir_poses.push_back(opt.mode == "BALL" ? read_dji_nadir_pose(p) : std::nullopt);
            auto fp = read_dji_full_pose(p);
            if (fp) {
                full_poses.push_back(*fp);
            } else {
                all_have_full_pose = false;
            }
        }
    }

    if (imgs.size() < 2) {
        return fail_json("at least 2 valid tile images are required");
    }

    cv::Mat pano;
    cv::Mat coverage;
    bool used_fallback = false;
    std::string nadir_tile;

    if (opt.use_dji_pose && all_have_full_pose && full_poses.size() == imgs.size()
        && to_lower(opt.stitch_mode) != "scans"
        && to_lower(opt.warper) != "cylindrical" && to_lower(opt.warper) != "plane") {
        emit_progress(35, "已读取 DJI 云台姿态，正在执行图割最佳接缝与多频带融合...");
        PoseStitchOutput pose_out;
        if (stitch_with_dji_poses(imgs, full_poses, opt.exposure, opt.seam, opt.blend, opt.blend_bands, pose_out)) {
            pano = std::move(pose_out.pano);
            coverage = std::move(pose_out.coverage);
            if (opt.mode == "BALL" && pose_out.nadir_index >= 0) {
                emit_progress(82, "正在校正球面纬度并重投影正下方极点...");
                const int idx = pose_out.nadir_index;
                const DjiNadirPose np{full_poses[idx].pitch, full_poses[idx].roll};
                const NadirFrame frame{imgs[idx], pose_out.nadir_K, pose_out.nadir_R, np};
                if (reproject_dji_ball(pano, coverage, opt.out_width, {pose_out.crop, pose_out.scale}, frame)) {
                    nadir_tile = decoded_paths[idx].filename().string();
                }
            }
        }
    }

    if (pano.empty()) {
        auto stitcher = build_stitcher(opt);
        const bool has_nadir = std::any_of(nadir_poses.begin(), nadir_poses.end(),
                                          [](const auto& pose) { return pose.has_value(); });
        cv::Ptr<TrackedSphericalWarper> tracked_warper;
        cv::Ptr<TrackedBlender> tracked_blender;
        const auto track_spherical_crop = [&] {
            tracked_warper = cv::makePtr<TrackedSphericalWarper>();
            tracked_blender = cv::makePtr<TrackedBlender>(stitcher->blender());
            stitcher->setWarper(tracked_warper);
            stitcher->setBlender(tracked_blender);
        };
        if (has_nadir && to_lower(opt.stitch_mode) != "scans"
            && to_lower(opt.warper) != "cylindrical" && to_lower(opt.warper) != "plane") {
            track_spherical_crop();
        }
        emit_progress(25, "OpenCV 正在提取特征点并配对 (" + std::to_string(imgs.size()) + " 张)...");
        cv::Stitcher::Status status = stitcher->estimateTransform(imgs);
        if (status == cv::Stitcher::OK) {
            emit_progress(55, "特征对齐完成，正在计算接缝、曝光补偿与多频带融合...");
            status = stitcher->composePanorama(pano);
        }

        if (status != cv::Stitcher::OK && opt.fallback_default) {
            used_fallback = true;
            emit_progress(35, "使用默认参数重试特征匹配与融合...");
            stitcher = cv::Stitcher::create(cv::Stitcher::PANORAMA);
            stitcher->setCompositingResol(opt.comp_resol);
            if (has_nadir) {
                track_spherical_crop();
            }
            status = stitcher->estimateTransform(imgs);
            if (status == cv::Stitcher::OK) {
                emit_progress(60, "默认参数对齐完成，正在融合全景画布...");
                status = stitcher->composePanorama(pano);
            }
        }

        if (status != cv::Stitcher::OK || pano.empty()) {
            return fail_json("OpenCV Stitcher failed with status=" + std::to_string(static_cast<int>(status)));
        }

        const auto result_mask = stitcher->resultMask();
        coverage = result_mask.getMat(cv::ACCESS_READ);
        if (tracked_warper && tracked_blender) {
            emit_progress(82, "正在校正球面纬度并重投影正下方极点...");
            const auto cameras = stitcher->cameras();
            const auto component = stitcher->component();
            for (std::size_t i = 0; i < component.size(); ++i) {
                const int index = component[i];
                if (!nadir_poses[index]) {
                    continue;
                }
                auto camera = cameras[i];
                camera.focal /= stitcher->workScale();
                camera.ppx /= stitcher->workScale();
                camera.ppy /= stitcher->workScale();
                const NadirFrame frame{imgs[index], cv::Matx33d(camera.K()), cv::Matx33d(camera.R),
                                       *nadir_poses[index]};
                if (reproject_dji_ball(pano, coverage, opt.out_width,
                                       {tracked_blender->crop, tracked_warper->scale}, frame)) {
                    nadir_tile = decoded_paths[index].filename().string();
                    break;
                }
            }
        }
    }

    try {
        emit_progress(92, "正在生成 2:1 等距柱状全景图并编码 JPEG...");
        cv::Mat equirect = normalize_panorama(pano, coverage, opt.out_width, opt.sky_blur, opt.mode == "BALL");
        std::vector<int> params = {cv::IMWRITE_JPEG_QUALITY, opt.quality};
        if (!cv::imwrite(opt.output_path, equirect, params)) {
            return fail_json("failed to write output JPEG");
        }
        auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - t0).count();
        std::cout << "{\"ok\":true,\"width\":" << equirect.cols
                  << ",\"height\":" << equirect.rows
                  << ",\"tileCount\":" << imgs.size()
                  << ",\"elapsedMs\":" << elapsed_ms
                  << ",\"usedFallback\":" << (used_fallback ? "true" : "false");
        if (!nadir_tile.empty()) {
            std::cout << ",\"nadirTile\":\"" << json_escape(nadir_tile) << '"';
        }
        std::cout << "}\n";
        return 0;
    } catch (const std::exception& ex) {
        return fail_json(ex.what());
    }
}
