#include "dji_nadir.hpp"
#include "dji_pose_stitch.hpp"
#include "panorama.hpp"

#include <cmath>
#include <iostream>
#include <opencv2/imgproc.hpp>

bool test_nadir_reprojection() {
    cv::Mat crop(92, 240, CV_8UC3, cv::Scalar(100, 100, 100));
    cv::Mat coverage(crop.size(), CV_8UC1, cv::Scalar(255));
    const cv::Vec3b horizon{30, 60, 90};
    crop.rowRange(39, 42).setTo(horizon);
    cv::Mat nadir(101, 101, CV_8UC3);
    for (int y = 0; y < nadir.rows; ++y) {
        for (int x = 0; x < nadir.cols; ++x) {
            nadir.at<cv::Vec3b>(y, x) = cv::Vec3b(x * 2, y * 2, 130);
        }
    }
    const NadirFrame frame{nadir, {50, 0, 50, 0, 50, 50, 0, 0, 1},
                           {1, 0, 0, 0, 0, 1, 0, -1, 0}, {-90, 0}};
    if (!reproject_dji_ball(crop, coverage, 240, {{-120, 20, 240, 92}, 240 / (2.f * CV_PI)}, frame)) {
        return false;
    }
    cv::Scalar mean, deviation;
    cv::meanStdDev(crop.row(119), mean, deviation);
    return cv::countNonZero(coverage.row(119)) == 240
        && deviation[0] < 2 && deviation[1] < 2
        && crop.at<cv::Vec3b>(115, 150)[0] > crop.at<cv::Vec3b>(115, 90)[0] + 4
        && crop.at<cv::Vec3b>(60, 120) == horizon;
}

int main() {
    if (!test_nadir_reprojection()) {
        std::cerr << "DJI nadir should preserve latitude and converge on the registered frame center\n";
        return 1;
    }

    const cv::Vec3b sky{180, 130, 70};
    const cv::Vec3b ground{40, 80, 100};
    const cv::Vec3b black{0, 0, 0};
    cv::Mat stitched = cv::Mat::zeros(100, 240, CV_8UC3);
    cv::Mat coverage = cv::Mat::zeros(stitched.size(), CV_8UC1);
    const cv::Rect lower{0, 50, 240, 50};
    const cv::Rect upper{80, 5, 80, 45};
    stitched(lower).setTo(ground);
    stitched(upper).setTo(sky);
    coverage(lower).setTo(255);
    coverage(upper).setTo(255);
    const cv::Rect gap{81, 29, 3, 12};
    coverage(gap).setTo(0);
    stitched(gap).setTo(black);
    const cv::Rect bottom_gap{0, 98, 35, 2};
    coverage(bottom_gap).setTo(0);
    stitched(bottom_gap).setTo(black);
    stitched.at<cv::Vec3b>(58, 15) = black;
    stitched.at<cv::Vec3b>(99, 50) = black;

    const cv::Mat ball = normalize_panorama(stitched, coverage, 240, 15, true);
    const cv::Vec3b zenith = ball.at<cv::Vec3b>(0, 10);
    if (ball.size() != cv::Size(240, 120)
        || zenith[0] <= sky[0] || zenith[1] <= sky[1] || zenith[2] <= sky[2]
        || zenith != ball.at<cv::Vec3b>(0, 230)
        || ball.at<cv::Vec3b>(55, 15) == black
        || ball.at<cv::Vec3b>(55, 225) == black) {
        std::cerr << "BALL should brighten the zenith and fill both irregular upper margins\n";
        return 1;
    }
    if (ball.at<cv::Vec3b>(119, 15) != ground
        || ball.at<cv::Vec3b>(119, 50) != black) {
        std::cerr << "BALL should fill the uncovered nadir edge and preserve covered black pixels\n";
        return 1;
    }
    if (ball.at<cv::Vec3b>(30, 100) != sky || ball.at<cv::Vec3b>(78, 15) != black
        || ball.at<cv::Vec3b>(90, 15) != ground) {
        std::cerr << "BALL should preserve covered sky, ground and black pixels\n";
        return 1;
    }
    if (ball.at<cv::Vec3b>(54, 82) != sky) {
        std::cerr << "BALL should fill a bounded gap below the first covered sky pixel\n";
        return 1;
    }

    const cv::Matx33d R_nadir = dji_pose_to_cv_rotation(0.0, -90.0, 0.0);
    if (std::abs(R_nadir(1, 2) - 1.0) > 1e-6 || std::abs(R_nadir(2, 1) + 1.0) > 1e-6) {
        std::cerr << "Nadir rotation matrix mismatch\n";
        return 1;
    }

    std::vector<cv::Mat> syn_imgs = {
        cv::Mat(240, 320, CV_8UC3, cv::Scalar(120, 140, 160)),
        cv::Mat(240, 320, CV_8UC3, cv::Scalar(125, 145, 165)),
        cv::Mat(240, 320, CV_8UC3, cv::Scalar(122, 142, 162)),
        cv::Mat(240, 320, CV_8UC3, cv::Scalar(124, 144, 164)),
        cv::Mat(240, 320, CV_8UC3, cv::Scalar(110, 130, 150)),
    };
    std::vector<DjiFullPose> syn_poses = {
        {0.0, 0.0, 0.0, 24.0},
        {30.0, 0.0, 0.0, 24.0},
        {170.0, 0.0, 0.0, 24.0},
        {-170.0, 0.0, 0.0, 24.0},
        {35.0, -89.91, 0.0, 24.0},
    };
    PoseStitchOutput syn_out;
    if (!stitch_with_dji_poses(syn_imgs, syn_poses, "channels", "gc_colorgrad", "multiband", 4, syn_out)
        || syn_out.pano.empty() || syn_out.nadir_index != 4) {
        std::cerr << "Pose-guided GraphCut stitch should handle +/-180 wraparound & exclude nadir\n";
        return 1;
    }
    // Verify no 1px seam gap across the +/-180-deg meridian where 170 and -170 overlap
    const int mid_y = syn_out.coverage.rows / 2;
    const int nz_left = cv::countNonZero(syn_out.coverage.row(mid_y).colRange(0, 10));
    if (nz_left < 10) {
        std::cerr << "Wrap-around meridian should have continuous coverage with zero 1px crack"
                  << " (size=" << syn_out.coverage.size() << " crop=" << syn_out.crop
                  << " scale=" << syn_out.scale << " nz_left=" << nz_left << " left10=";
        for (int c = 0; c < std::min(10, syn_out.coverage.cols); ++c) {
            std::cerr << static_cast<int>(syn_out.coverage.at<unsigned char>(mid_y, c)) << ",";
        }
        std::cerr << " right10=";
        for (int c = std::max(0, syn_out.coverage.cols - 10); c < syn_out.coverage.cols; ++c) {
            std::cerr << static_cast<int>(syn_out.coverage.at<unsigned char>(mid_y, c)) << ",";
        }
        std::cerr << ")\n";
        return 1;
    }

    const cv::Mat sector = normalize_panorama(stitched, coverage, 240, 15, false);
    if (sector.at<cv::Vec3b>(55, 15) != black
        || sector.at<cv::Vec3b>(30, 100) != sky
        || sector.at<cv::Vec3b>(80, 15) != ground) {
        std::cerr << "SECTOR should retain its centered layout\n";
        return 1;
    }
}
