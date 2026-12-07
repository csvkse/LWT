#include "dji_pose_stitch.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <fstream>
#include <string>
#include <vector>

#include <opencv2/imgproc.hpp>
#include <opencv2/stitching/detail/blenders.hpp>
#include <opencv2/stitching/detail/exposure_compensate.hpp>
#include <opencv2/stitching/detail/seam_finders.hpp>
#include <opencv2/stitching/detail/util.hpp>
#include <opencv2/stitching/detail/warpers.hpp>

namespace {

std::optional<double> extract_xmp_attr(const std::string& buf, const std::string& attr) {
    const std::string needle = "drone-dji:" + attr + "=\"";
    auto pos = buf.find(needle);
    if (pos == std::string::npos) {
        return std::nullopt;
    }
    pos += needle.size();
    auto end = buf.find('"', pos);
    if (end == std::string::npos || end == pos) {
        return std::nullopt;
    }
    try {
        return std::stod(buf.substr(pos, end - pos));
    } catch (...) {
        return std::nullopt;
    }
}

double extract_focal35_exif(const std::string& buf) {
    const auto* bytes = reinterpret_cast<const unsigned char*>(buf.data());
    const std::size_t n = buf.size();
    if (n < 24 || bytes[0] != 0xFF || bytes[1] != 0xD8) {
        return 24.0;
    }
    std::size_t offset = 2;
    while (offset + 4 < n && bytes[offset] == 0xFF) {
        const unsigned char marker = bytes[offset + 1];
        const std::size_t seg_len = (static_cast<std::size_t>(bytes[offset + 2]) << 8) | bytes[offset + 3];
        if (marker == 0xE1 && offset + 18 < n
            && bytes[offset + 4] == 'E' && bytes[offset + 5] == 'x'
            && bytes[offset + 6] == 'i' && bytes[offset + 7] == 'f') {
            const std::size_t tiff = offset + 10;
            const bool little = bytes[tiff] == 'I' && bytes[tiff + 1] == 'I';
            auto u16 = [&](std::size_t p) -> unsigned int {
                if (p + 2 > n) return 0;
                return little
                    ? (bytes[p] | (bytes[p + 1] << 8))
                    : ((bytes[p] << 8) | bytes[p + 1]);
            };
            auto u32 = [&](std::size_t p) -> std::size_t {
                if (p + 4 > n) return 0;
                return little
                    ? (bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16) | (bytes[p + 3] << 24))
                    : ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]);
            };
            auto find_tag = [&](std::size_t ifd, unsigned int tag, bool as_short) -> std::size_t {
                const unsigned int cnt = u16(ifd);
                for (unsigned int i = 0; i < cnt; ++i) {
                    const std::size_t e = ifd + 2 + i * 12;
                    if (e + 12 > n) break;
                    if (u16(e) == tag) {
                        return as_short ? u16(e + 8) : u32(e + 8);
                    }
                }
                return 0;
            };
            const std::size_t ifd0 = tiff + u32(tiff + 4);
            const std::size_t exif_off = find_tag(ifd0, 0x8769, false);
            if (exif_off > 0) {
                const std::size_t val = find_tag(tiff + exif_off, 0xA405, true);
                if (val > 5 && val < 400) {
                    return static_cast<double>(val);
                }
            }
            break;
        }
        if (seg_len < 2) break;
        offset += 2 + seg_len;
    }
    return 24.0;
}

std::string lower_str(std::string s) {
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

}  // namespace

std::optional<DjiFullPose> read_dji_full_pose(const std::filesystem::path& path) {
    std::ifstream ifs(path, std::ios::binary);
    if (!ifs) {
        return std::nullopt;
    }
    std::string buf(131072, '\0');
    ifs.read(buf.data(), static_cast<std::streamsize>(buf.size()));
    buf.resize(static_cast<std::size_t>(ifs.gcount()));

    auto yaw = extract_xmp_attr(buf, "GimbalYawDegree");
    auto pitch = extract_xmp_attr(buf, "GimbalPitchDegree");
    if (!yaw || !pitch) {
        return std::nullopt;
    }
    double roll = extract_xmp_attr(buf, "GimbalRollDegree").value_or(0.0);
    double focal35 = extract_focal35_exif(buf);
    return DjiFullPose{*yaw, *pitch, roll, focal35};
}

cv::Matx33d dji_pose_to_cv_rotation(double yaw_deg, double pitch_deg, double roll_deg) {
    constexpr double kDegToRad = 3.14159265358979323846 / 180.0;
    const double y = -yaw_deg * kDegToRad;
    const double p = -pitch_deg * kDegToRad;
    const double r = -roll_deg * kDegToRad;

    const double cy = std::cos(y), sy = std::sin(y);
    const double cp = std::cos(p), sp = std::sin(p);
    const double cr = std::cos(r), sr = std::sin(r);

    const cv::Matx33d Ry(cy, 0, sy, 0, 1, 0, -sy, 0, cy);
    const cv::Matx33d Rx(1, 0, 0, 0, cp, -sp, 0, sp, cp);
    const cv::Matx33d Rz(cr, -sr, 0, sr, cr, 0, 0, 0, 1);

    // OpenCV CameraParams::R is camera-to-world (transpose of world-to-camera Rz*Rx*Ry)
    return (Rz * Rx * Ry).t();
}

bool stitch_with_dji_poses(const std::vector<cv::Mat>& imgs,
                           const std::vector<DjiFullPose>& poses,
                           const std::string& exposure_mode,
                           const std::string& seam_mode,
                           const std::string& blend_mode,
                           int blend_bands,
                           PoseStitchOutput& out) {
    const std::size_t n = imgs.size();
    if (n < 2 || poses.size() != n) {
        return false;
    }

    std::vector<double> focals;
    focals.reserve(n);
    std::vector<cv::Mat> Ks(n);
    std::vector<cv::Mat> Rs(n);

    int nadir_idx = -1;
    double lowest_pitch = 999.0;
    std::vector<std::size_t> ring_indices;

    for (std::size_t i = 0; i < n; ++i) {
        const double w = static_cast<double>(imgs[i].cols);
        const double h = static_cast<double>(imgs[i].rows);
        const double diag = std::hypot(w, h);
        const double f = diag * (std::max(8.0, poses[i].focal35) / 43.2666);
        focals.push_back(f);

        Ks[i] = (cv::Mat_<float>(3, 3) << static_cast<float>(f), 0.0f, static_cast<float>(w * 0.5),
                                          0.0f, static_cast<float>(f), static_cast<float>(h * 0.5),
                                          0.0f, 0.0f, 1.0f);
        cv::Matx33d R64 = dji_pose_to_cv_rotation(poses[i].yaw, poses[i].pitch, poses[i].roll);
        cv::Mat R32(3, 3, CV_32F);
        for (int rr = 0; rr < 3; ++rr) {
            for (int cc = 0; cc < 3; ++cc) {
                R32.at<float>(rr, cc) = static_cast<float>(R64(rr, cc));
            }
        }
        Rs[i] = R32;

        if (poses[i].pitch < lowest_pitch) {
            lowest_pitch = poses[i].pitch;
            nadir_idx = static_cast<int>(i);
        }
        // Exclude polar tiles (|pitch| > 75 deg) from SphericalWarper to avoid pole ROI singularity;
        // nadir tile is reprojected cleanly afterward via reproject_dji_ball().
        if (std::abs(poses[i].pitch) <= 75.0) {
            ring_indices.push_back(i);
        }
    }

    const std::size_t m = ring_indices.size();
    if (m < 2) {
        return false;
    }

    std::vector<double> sorted_f = focals;
    std::sort(sorted_f.begin(), sorted_f.end());
    const float warped_scale = static_cast<float>(sorted_f[sorted_f.size() / 2]);

    cv::detail::SphericalWarper warper(warped_scale);
    std::vector<cv::Point> corners(m);
    std::vector<cv::Size> sizes(m);
    std::vector<cv::UMat> images_warped(m);
    std::vector<cv::UMat> masks_warped(m);

    for (std::size_t k = 0; k < m; ++k) {
        const std::size_t i = ring_indices[k];
        cv::Mat mask(imgs[i].size(), CV_8U, cv::Scalar(255));
        corners[k] = warper.warp(imgs[i], Ks[i], Rs[i], cv::INTER_LINEAR, cv::BORDER_REFLECT, images_warped[k]);
        warper.warp(mask, Ks[i], Rs[i], cv::INTER_NEAREST, cv::BORDER_CONSTANT, masks_warped[k]);
        sizes[k] = images_warped[k].size();
    }

    // Exposure compensation (guard against wrap-around seam tiles causing BlocksCompensator OOM)
    bool has_wide_wrap = false;
    for (std::size_t k = 0; k < m; ++k) {
        if (sizes[k].width > 4096) {
            has_wide_wrap = true;
            break;
        }
    }
    const std::string ex = lower_str(exposure_mode);
    int comp_type = cv::detail::ExposureCompensator::CHANNELS;
    if (ex == "none") comp_type = cv::detail::ExposureCompensator::NO;
    else if (ex == "gain") comp_type = cv::detail::ExposureCompensator::GAIN;
    else if (ex == "gain_blocks") comp_type = has_wide_wrap ? cv::detail::ExposureCompensator::GAIN : cv::detail::ExposureCompensator::GAIN_BLOCKS;
    else if (ex == "channels_blocks") comp_type = has_wide_wrap ? cv::detail::ExposureCompensator::CHANNELS : cv::detail::ExposureCompensator::CHANNELS_BLOCKS;

    if (comp_type != cv::detail::ExposureCompensator::NO) {
        auto compensator = cv::detail::ExposureCompensator::createDefault(comp_type);
        compensator->feed(corners, images_warped, masks_warped);
        for (std::size_t k = 0; k < m; ++k) {
            compensator->apply(static_cast<int>(k), corners[k], images_warped[k], masks_warped[k]);
        }
    }

    // Seam finding at ~0.1 MP scale (matching OpenCV Stitcher::seam_est_resol) so GraphCut GCGraph stays <50MB and <0.5s
    const std::string sm = lower_str(seam_mode);
    if (sm != "none") {
        const double target_seam_area = 100000.0;
        const double avg_area = static_cast<double>(imgs[ring_indices[0]].cols) * imgs[ring_indices[0]].rows;
        const float seam_ratio = static_cast<float>(std::min(1.0, std::sqrt(target_seam_area / std::max(1.0, avg_area))));
        const float seam_scale = warped_scale * seam_ratio;

        cv::detail::SphericalWarper seam_warper(seam_scale);
        std::vector<cv::Point> seam_corners(m);
        std::vector<cv::UMat> seam_imgs_f(m);
        std::vector<cv::UMat> seam_masks(m);

        for (std::size_t k = 0; k < m; ++k) {
            const std::size_t i = ring_indices[k];
            cv::Mat small_img;
            const cv::Size small_sz(
                std::max(16, static_cast<int>(std::lround(imgs[i].cols * seam_ratio))),
                std::max(16, static_cast<int>(std::lround(imgs[i].rows * seam_ratio))));
            cv::resize(imgs[i], small_img, small_sz, 0, 0, cv::INTER_AREA);
            cv::Mat K_small = Ks[i].clone();
            K_small.at<float>(0, 0) *= seam_ratio;
            K_small.at<float>(1, 1) *= seam_ratio;
            K_small.at<float>(0, 2) *= seam_ratio;
            K_small.at<float>(1, 2) *= seam_ratio;

            cv::UMat warped_small;
            seam_corners[k] = seam_warper.warp(small_img, K_small, Rs[i], cv::INTER_LINEAR, cv::BORDER_REFLECT, warped_small);
            warped_small.convertTo(seam_imgs_f[k], CV_32F);
            cv::Mat small_mask(small_sz, CV_8U, cv::Scalar(255));
            seam_warper.warp(small_mask, K_small, Rs[i], cv::INTER_NEAREST, cv::BORDER_CONSTANT, seam_masks[k]);
        }

        cv::Ptr<cv::detail::SeamFinder> seam_finder;
        if (sm == "voronoi") {
            seam_finder = cv::makePtr<cv::detail::VoronoiSeamFinder>();
        } else if (sm == "gc_color") {
            seam_finder = cv::makePtr<cv::detail::GraphCutSeamFinder>(cv::detail::GraphCutSeamFinderBase::COST_COLOR);
        } else {
            seam_finder = cv::makePtr<cv::detail::GraphCutSeamFinder>(cv::detail::GraphCutSeamFinderBase::COST_COLOR_GRAD);
        }
        seam_finder->find(seam_imgs_f, seam_corners, seam_masks);

        for (std::size_t k = 0; k < m; ++k) {
            cv::Mat upscaled_seam;
            cv::resize(seam_masks[k].getMat(cv::ACCESS_READ), upscaled_seam, sizes[k], 0, 0, cv::INTER_NEAREST);
            cv::bitwise_and(upscaled_seam, masks_warped[k].getMat(cv::ACCESS_READ), upscaled_seam);
            upscaled_seam.copyTo(masks_warped[k]);
        }
    }

    // Multi-band blending with ROI safety bound
    const cv::Rect dst_roi = cv::detail::resultRoi(corners, sizes);
    if (dst_roi.width <= 0 || dst_roi.height <= 0 || static_cast<double>(dst_roi.width) * dst_roi.height > 150000000.0) {
        return false;
    }
    cv::Ptr<cv::detail::Blender> blender;
    const std::string bl = lower_str(blend_mode);
    if (bl == "none") {
        blender = cv::detail::Blender::createDefault(cv::detail::Blender::NO);
    } else if (bl == "feather") {
        blender = cv::makePtr<cv::detail::FeatherBlender>(0.02f);
    } else {
        blender = cv::makePtr<cv::detail::MultiBandBlender>(false, std::clamp(blend_bands, 1, 8));
    }
    blender->prepare(dst_roi);

    for (std::size_t k = 0; k < m; ++k) {
        cv::Mat img_s;
        images_warped[k].convertTo(img_s, CV_16S);
        blender->feed(img_s, masks_warped[k], corners[k]);
        images_warped[k].release();
        masks_warped[k].release();
    }

    cv::Mat result_s, result_mask;
    blender->blend(result_s, result_mask);
    result_s.convertTo(out.pano, CV_8U);
    out.coverage = result_mask;
    out.crop = dst_roi;
    out.scale = warped_scale;
    out.nadir_index = (lowest_pitch <= -75.0) ? nadir_idx : -1;
    if (out.nadir_index >= 0) {
        out.nadir_K = cv::Matx33d(Ks[out.nadir_index]);
        out.nadir_R = cv::Matx33d(Rs[out.nadir_index]);
    }
    return !out.pano.empty();
}
