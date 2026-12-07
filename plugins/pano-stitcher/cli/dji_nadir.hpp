#pragma once

#include <filesystem>
#include <optional>
#include <opencv2/core.hpp>

struct DjiNadirPose {
    double pitch;
    double roll;
};

std::optional<DjiNadirPose> read_dji_nadir_pose(const std::filesystem::path& path);

struct SphericalCrop {
    cv::Rect bounds;
    float scale = 0;
};

struct NadirFrame {
    cv::Mat image;
    cv::Matx33d intrinsics;
    cv::Matx33d camera_to_sphere;
    DjiNadirPose pose;
};

// Reproject the crop and replace the polar cap using the registered perspective frame.
bool reproject_dji_ball(cv::Mat& image, cv::Mat& coverage, int width,
                        const SphericalCrop& crop, const NadirFrame& nadir);
