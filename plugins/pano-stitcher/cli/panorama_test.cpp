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

bool test_dji_alignment_at_absolute_yaw() {
    const cv::Size size{640, 480};
    const double focal = std::hypot(size.width, size.height) * 24.0 / 43.2666;
    const cv::Matx33d K{focal, 0, size.width * 0.5, 0, focal, size.height * 0.5, 0, 0, 1};
    const auto rotation = [](double yaw) { return dji_pose_to_cv_rotation(yaw, 0.0, 0.0); };
    cv::Mat scene(size, CV_8UC3);
    cv::RNG rng(1729);
    rng.fill(scene, cv::RNG::UNIFORM, 30, 225);
    cv::GaussianBlur(scene, scene, {5, 5}, 1.0);
    for (int i = 0; i < 120; ++i) {
        cv::circle(scene, {rng.uniform(0, size.width), rng.uniform(0, size.height)},
                   rng.uniform(3, 16), cv::Scalar::all(rng.uniform(5, 250)), 2, cv::LINE_AA);
    }
    std::vector<cv::Mat> tiles{scene, cv::Mat()};
    cv::warpPerspective(scene, tiles[1], K * rotation(120).t() * rotation(140) * K.inv(),
                        size, cv::INTER_LINEAR | cv::WARP_INVERSE_MAP, cv::BORDER_REFLECT);

    PoseStitchOutput reference, actual;
    if (!stitch_with_dji_poses(tiles, {{120, 0, 0, 24}, {140, 0, 0, 24}},
                               "none", "none", "multiband", 3, reference)
        || !stitch_with_dji_poses(tiles, {{118.5, 0, 0, 24}, {141.5, 0, 0, 24}},
                                  "none", "none", "multiband", 3, actual)) {
        return false;
    }

    // Compare texture in the overlap on a common spherical grid, independent of crop/scale.
    const auto sample_at_yaw = [](const PoseStitchOutput& output, double yaw) {
        cv::Mat map(100, 120, CV_32FC2), sample;
        for (int y = 0; y < map.rows; ++y) {
            for (int x = 0; x < map.cols; ++x) {
                map.at<cv::Vec2f>(y, x) = {
                    static_cast<float>((yaw * CV_PI / 180 + (x - 60) * 0.002) * output.scale - output.crop.x),
                    static_cast<float>((CV_PI * 0.5 + (y - 50) * 0.002) * output.scale - output.crop.y)};
            }
        }
        cv::remap(output.pano, sample, map, cv::Mat(), cv::INTER_LINEAR);
        return sample;
    };
    const cv::Mat expected = sample_at_yaw(reference, 130);
    const cv::Mat observed = sample_at_yaw(actual, 130);
    const double error = cv::norm(expected, observed, cv::NORM_L1) / (expected.total() * 3);
    if (cv::mean(expected)[0] < 30 || error >= 8.0) {
        std::cerr << "DJI alignment should recover texture at the original absolute yaw (MAE=" << error << ")\n";
        return false;
    }

    const cv::Mat sky_tile(size, CV_8UC3, cv::Scalar(180, 150, 120));
    tiles.insert(tiles.end(), 3, sky_tile);
    PoseStitchOutput with_sky;
    if (!stitch_with_dji_poses(tiles, {{118.5, 0, 0, 24}, {141.5, 0, 0, 24},
                                      {-30, 0, 0, 24}, {-65, 0, 0, 24}, {-100, 0, 0, 24}},
                               "none", "none", "multiband", 3, with_sky)
        || cv::mean(sample_at_yaw(with_sky, -65))[0] < 170) {
        std::cerr << "Unmatched sky tiles should remain visible at their DJI yaw\n";
        return false;
    }
    return true;
}

bool test_dji_block_exposure() {
    const cv::Size size{640, 480};
    const cv::Mat left(size, CV_8UC3, cv::Scalar::all(115));
    cv::Mat right(size, CV_8UC3);
    for (int y = 0; y < size.height; ++y) {
        right.row(y).setTo(cv::Scalar::all(70 + y * 110 / size.height));
    }
    const std::vector<DjiFullPose> poses{{-18, 0, 0, 24}, {18, 0, 0, 24}};
    const auto seam_error = [&](const std::string& mode) {
        PoseStitchOutput output;
        if (!stitch_with_dji_poses({left, right}, poses, mode, "none", "none", 1, output)) {
            return 255;
        }
        const auto sample = [&](double yaw, double pitch) {
            const int x = std::lround(yaw * CV_PI / 180 * output.scale) - output.crop.x;
            const int y = std::lround((90 + pitch) * CV_PI / 180 * output.scale) - output.crop.y;
            return output.pano.at<cv::Vec3b>(y, x)[0];
        };
        return std::abs(sample(-20, -14) - sample(-15, -14))
             + std::abs(sample(-20, 14) - sample(-15, 14));
    };

    const int global = seam_error("channels");
    const int blocks = seam_error("channels_blocks");
    if (global >= 255 || blocks * 5 >= global * 4) {
        std::cerr << "Block exposure should reduce a spatial brightness step (global="
                  << global << ", blocks=" << blocks << ")\n";
        return false;
    }
    return true;
}

int main() {
    if (!test_dji_alignment_at_absolute_yaw() || !test_dji_block_exposure()) {
        return 1;
    }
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
