#include <algorithm>
#include <cctype>
#include <filesystem>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include <opencv2/core.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/stitching.hpp>

namespace fs = std::filesystem;

namespace {

std::string to_upper(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
    }
    return s;
}

std::string to_lower(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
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

cv::Mat fill_vertical_band(const cv::Mat& border_row, int target_h, int out_w) {
    int repeat_rows = std::min(32, target_h);
    cv::Mat repeated;
    cv::repeat(border_row, repeat_rows, 1, repeated);
    cv::Mat blurred;
    cv::GaussianBlur(repeated, blurred, cv::Size(51, 1), 0);
    cv::Mat band;
    cv::resize(blurred, band, cv::Size(out_w, target_h), 0, 0, cv::INTER_LINEAR);
    return band;
}

cv::Mat normalize_to_equirectangular_2_1(const cv::Mat& stitched, const std::string& mode, int out_w) {
    int out_h = out_w / 2;
    int sw = stitched.cols;
    int sh = stitched.rows;
    if (sw <= 0 || sh <= 0) {
        throw std::runtime_error("empty stitched image");
    }

    double scale = static_cast<double>(out_w) / static_cast<double>(sw);
    int target_w = out_w;
    int target_h = std::max(1, std::min(out_h, static_cast<int>(std::llround(sh * scale))));

    cv::Mat resized;
    cv::resize(stitched, resized, cv::Size(target_w, target_h), 0, 0,
               scale < 1.0 ? cv::INTER_AREA : cv::INTER_LINEAR);

    cv::Mat canvas = cv::Mat::zeros(out_h, out_w, CV_8UC3);
    int y_offset = (mode == "BALL" && target_h < out_h)
        ? (out_h - target_h)
        : std::max(0, (out_h - target_h) / 2);

    resized.copyTo(canvas(cv::Rect(0, y_offset, target_w, target_h)));

    if (y_offset > 0) {
        cv::Mat top_band = fill_vertical_band(resized.row(0), y_offset, out_w);
        top_band.copyTo(canvas(cv::Rect(0, 0, out_w, y_offset)));
    }
    if (y_offset + target_h < out_h) {
        int rem = out_h - (y_offset + target_h);
        cv::Mat bot_band = fill_vertical_band(resized.row(resized.rows - 1), rem, out_w);
        bot_band.copyTo(canvas(cv::Rect(0, y_offset + target_h, out_w, rem)));
    }

    return canvas;
}

}  // namespace

int main(int argc, char** argv) {
    std::string input_dir;
    std::string output_path;
    std::string mode = "BALL";
    int out_width = 4096;
    int max_tile_width = 1280;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--version") {
            std::cout << "{\"ok\":true,\"opencv\":\"" << json_escape(CV_VERSION) << "\"}\n";
            return 0;
        } else if (arg == "--input-dir" && i + 1 < argc) {
            input_dir = argv[++i];
        } else if (arg == "--output" && i + 1 < argc) {
            output_path = argv[++i];
        } else if (arg == "--mode" && i + 1 < argc) {
            mode = to_upper(argv[++i]);
        } else if (arg == "--out-width" && i + 1 < argc) {
            out_width = std::max(512, std::stoi(argv[++i]));
        } else if (arg == "--max-tile-width" && i + 1 < argc) {
            max_tile_width = std::max(320, std::stoi(argv[++i]));
        }
    }

    if (input_dir.empty() || output_path.empty()) {
        return fail_json("usage: pano-stitch-cli --input-dir <dir> --output <out.jpg> [--mode BALL|SECTOR] [--out-width 4096]", 2);
    }

    std::vector<fs::path> tile_paths;
    std::error_code ec;
    for (const auto& entry : fs::directory_iterator(input_dir, ec)) {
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
    imgs.reserve(tile_paths.size());
    for (const auto& p : tile_paths) {
        cv::Mat img = cv::imread(p.string(), cv::IMREAD_COLOR);
        if (!img.empty()) {
            if (img.cols > max_tile_width) {
                double scale = static_cast<double>(max_tile_width) / static_cast<double>(img.cols);
                int new_h = std::max(1, static_cast<int>(std::llround(img.rows * scale)));
                cv::resize(img, img, cv::Size(max_tile_width, new_h), 0, 0, cv::INTER_AREA);
            }
            imgs.push_back(std::move(img));
        }
    }

    if (imgs.size() < 2) {
        return fail_json("at least 2 valid tile images are required");
    }

    cv::Mat pano;
    auto stitcher = cv::Stitcher::create(cv::Stitcher::PANORAMA);
    stitcher->setRegistrationResol(0.6);
    stitcher->setSeamEstimationResol(0.1);
    stitcher->setCompositingResol(1.0);
    cv::Stitcher::Status status = stitcher->stitch(imgs, pano);
    if (status != cv::Stitcher::OK) {
        auto fallback_stitcher = cv::Stitcher::create(cv::Stitcher::PANORAMA);
        fallback_stitcher->setCompositingResol(1.0);
        status = fallback_stitcher->stitch(imgs, pano);
    }

    if (status != cv::Stitcher::OK || pano.empty()) {
        return fail_json("OpenCV Stitcher failed with status=" + std::to_string(static_cast<int>(status)));
    }

    try {
        cv::Mat equirect = normalize_to_equirectangular_2_1(pano, mode, out_width);
        std::vector<int> params = {cv::IMWRITE_JPEG_QUALITY, 92};
        if (!cv::imwrite(output_path, equirect, params)) {
            return fail_json("failed to write output JPEG");
        }
        std::cout << "{\"ok\":true,\"width\":" << equirect.cols << ",\"height\":" << equirect.rows << "}\n";
        return 0;
    } catch (const std::exception& ex) {
        return fail_json(ex.what());
    }
}
