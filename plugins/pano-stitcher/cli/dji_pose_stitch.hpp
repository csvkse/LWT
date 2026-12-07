#pragma once

#include <filesystem>
#include <optional>
#include <vector>
#include <opencv2/core.hpp>

struct DjiFullPose {
    double yaw = 0.0;
    double pitch = 0.0;
    double roll = 0.0;
    double focal35 = 24.0;
};

struct PoseStitchOutput {
    cv::Mat pano;
    cv::Mat coverage;
    cv::Rect crop;
    float scale = 0.0f;
    int nadir_index = -1;
    cv::Matx33d nadir_K;
    cv::Matx33d nadir_R;
};

std::optional<DjiFullPose> read_dji_full_pose(const std::filesystem::path& path);

cv::Matx33d dji_pose_to_cv_rotation(double yaw_deg, double pitch_deg, double roll_deg);

bool stitch_with_dji_poses(const std::vector<cv::Mat>& imgs,
                           const std::vector<DjiFullPose>& poses,
                           const std::string& exposure_mode,
                           const std::string& seam_mode,
                           const std::string& blend_mode,
                           int blend_bands,
                           PoseStitchOutput& out);
