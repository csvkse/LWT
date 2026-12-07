#include "dji_nadir.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <string>
#include <vector>
#include <opencv2/calib3d.hpp>
#include <opencv2/imgproc.hpp>

namespace {

std::optional<double> read_angle(const std::string& xmp, const std::string& attribute) {
    const auto start = xmp.find(attribute);
    if (start == std::string::npos) {
        return std::nullopt;
    }
    const char* first = xmp.c_str() + start + attribute.size();
    char* end = nullptr;
    const double angle = std::strtod(first, &end);
    if (end == first || *end != '"' || !std::isfinite(angle)) {
        return std::nullopt;
    }
    return angle;
}

float smoothstep(float t) {
    t = std::clamp(t, 0.0f, 1.0f);
    return t * t * (3 - 2 * t);
}

}  // namespace

std::optional<DjiNadirPose> read_dji_nadir_pose(const std::filesystem::path& path) {
    // DJI records both angles in a standard JPEG XMP APP1 segment.
    std::ifstream stream(path, std::ios::binary);
    if (stream.get() != 0xff || stream.get() != 0xd8) {
        return std::nullopt;
    }
    while (stream.get() == 0xff) {
        int marker = stream.get();
        while (marker == 0xff) {
            marker = stream.get();
        }
        if (marker < 0 || marker == 0xda || marker == 0xd9) {
            break;
        }
        const int high = stream.get();
        const int low = stream.get();
        if (high < 0 || low < 0 || high * 256 + low < 2) {
            break;
        }
        const auto size = high * 256 + low - 2;
        if (marker != 0xe1) {
            stream.seekg(size, std::ios::cur);
            continue;
        }
        std::string xmp(size, '\0');
        if (!stream.read(xmp.data(), size)) {
            break;
        }
        if (xmp.compare(0, 29, "http://ns.adobe.com/xap/1.0/\0", 29) != 0) {
            continue;
        }
        const auto pitch = read_angle(xmp, "drone-dji:GimbalPitchDegree=\"");
        const auto roll = read_angle(xmp, "drone-dji:GimbalRollDegree=\"");
        if (pitch && roll && std::abs(*pitch + 90) <= 2 && std::abs(*roll) <= 180) {
            return DjiNadirPose{*pitch, *roll};
        }
        return std::nullopt;
    }
    return std::nullopt;
}

bool reproject_dji_ball(cv::Mat& image, cv::Mat& coverage, int width,
                        const SphericalCrop& crop, const NadirFrame& nadir) {
    if (crop.bounds.size() != image.size() || coverage.size() != image.size() || crop.scale <= 0
        || width >= 32767 || image.cols >= 32767 || image.rows >= 32767
        || nadir.image.cols >= 32767 || nadir.image.rows >= 32767) {
        return false;
    }

    constexpr double radians = CV_PI / 180;
    const double tilt = (nadir.pose.pitch + 90) * radians;
    const double roll = nadir.pose.roll * radians;
    const cv::Vec3d down_in_frame{std::sin(tilt) * std::sin(roll),
                                 std::sin(tilt) * std::cos(roll), std::cos(tilt)};
    const cv::Vec3d down = cv::normalize(nadir.camera_to_sphere * down_in_frame);
    if (!std::isfinite(down[1]) || down[1] < std::cos(20 * radians)) {
        return false;
    }
    // Rotate the output's +Y axis onto the registered physical nadir.
    const cv::Vec3d axis{down[2], 0, -down[0]};
    const double sine = cv::norm(axis);
    cv::Matx33d level = cv::Matx33d::eye();
    if (sine > 1e-9) {
        cv::Rodrigues(axis * (std::atan2(sine, down[1]) / sine), level);
    }

    constexpr double cap_radius = 18;
    constexpr double solid_radius = 9;
    const int height = width / 2;
    const int cap_top = height - std::max(1, cvCeil(height * cap_radius / 180));
    const cv::Matx33d to_tile = nadir.intrinsics * nadir.camera_to_sphere.t();
    cv::Mat sphere_map(height, width, CV_32FC2);
    cv::Mat tile_map(height - cap_top, width, CV_32FC2, cv::Scalar(-1, -1));
    std::vector<cv::Vec3d> meridians(width);
    for (int x = 0; x < width; ++x) {
        const double longitude = (2 * (x + .5) / width - 1) * CV_PI;
        meridians[x] = level * cv::Vec3d(std::sin(longitude), 0, std::cos(longitude));
    }
    const bool full_width = crop.bounds.x <= -CV_PI * crop.scale + 1
        && crop.bounds.br().x >= CV_PI * crop.scale - 1;
    cv::parallel_for_(cv::Range(0, height), [&](const cv::Range& range) {
        for (int y = range.start; y < range.end; ++y) {
            const double latitude = ((y + .5) / height - .5) * CV_PI;
            const double cos_lat = std::cos(latitude);
            const cv::Vec3d offset = down * std::sin(latitude);
            auto* map = sphere_map.ptr<cv::Vec2f>(y);
            auto* polar = y >= cap_top ? tile_map.ptr<cv::Vec2f>(y - cap_top) : nullptr;
            for (int x = 0; x < width; ++x) {
                const cv::Vec3d ray = meridians[x] * cos_lat + offset;
                double u = crop.scale * std::atan2(ray[0], ray[2]) - crop.bounds.x;
                if (full_width) {
                    u = std::clamp(u, 0.0, image.cols - 1.0);
                }
                const double v = crop.scale * (CV_PI / 2 + std::asin(std::clamp(ray[1], -1.0, 1.0))) - crop.bounds.y;
                map[x] = cv::Vec2f(u, v);
                if (polar) {
                    const cv::Vec3d px = to_tile * ray;
                    if (px[2] > 0) {
                        polar[x] = cv::Vec2f(px[0] / px[2], px[1] / px[2]);
                    }
                }
            }
        }
    });

    cv::Mat projected, projected_mask, tile, tile_mask;
    cv::remap(image, projected, sphere_map, cv::noArray(), cv::INTER_LINEAR);
    cv::remap(coverage, projected_mask, sphere_map, cv::noArray(), cv::INTER_LINEAR);
    sphere_map.release();
    cv::remap(nadir.image, tile, tile_map, cv::noArray(), cv::INTER_LINEAR);
    cv::Mat source_mask(nadir.image.size(), CV_8UC1, cv::Scalar(255));
    cv::remap(source_mask, tile_mask, tile_map, cv::noArray(), cv::INTER_LINEAR);
    if (cv::countNonZero(tile_mask.row(tile_mask.rows - 1) == 255) != width) {
        return false;
    }

    // Match exposure in the overlap, then feather through the outer part of the cap.
    const cv::Mat projected_cap = projected.rowRange(cap_top, height);
    cv::Mat projected_cap_mask = projected_mask.rowRange(cap_top, height);
    const cv::Mat overlap = (projected_cap_mask == 255) & (tile_mask == 255);
    const cv::Scalar reference = cv::mean(projected_cap, overlap);
    const cv::Scalar sample = cv::mean(tile, overlap);
    cv::Vec3f gain;
    for (int c = 0; c < 3; ++c) {
        gain[c] = sample[c] > 1 ? std::clamp(reference[c] / sample[c], 0.7, 1.4) : 1;
    }
    for (int y = cap_top; y < height; ++y) {
        const double angle = (height - y - .5) * 180 / height;
        const float blend = smoothstep((cap_radius - angle) / (cap_radius - solid_radius));
        auto* row = projected.ptr<cv::Vec3b>(y);
        auto* mask = projected_mask.ptr<unsigned char>(y);
        const auto* polar = tile.ptr<cv::Vec3b>(y - cap_top);
        const auto* valid = tile_mask.ptr<unsigned char>(y - cap_top);
        for (int x = 0; x < width; ++x) {
            if (valid[x] != 255) {
                continue;
            }
            const float weight = mask[x] == 255 ? blend : 1;
            row[x] = cv::Vec3f(row[x]) * (1 - weight) + cv::Vec3f(polar[x]).mul(gain) * weight;
            mask[x] = 255;
        }
    }
    image = std::move(projected);
    coverage = std::move(projected_mask);
    return true;
}
