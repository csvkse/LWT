#include "dji_pose_stitch.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <fstream>
#include <string>
#include <vector>

#include <opencv2/features2d.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/stitching/detail/blenders.hpp>
#include <opencv2/stitching/detail/camera.hpp>
#include <opencv2/stitching/detail/exposure_compensate.hpp>
#include <opencv2/stitching/detail/matchers.hpp>
#include <opencv2/stitching/detail/motion_estimators.hpp>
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

cv::Range largest_interior_column_gap(const cv::Mat& mask) {
    cv::Mat columns;
    cv::reduce(mask, columns, 0, cv::REDUCE_MAX);
    const auto* covered = columns.ptr<unsigned char>();
    cv::Range gap(0, 0);
    int last_covered = -1;
    for (int x = 0; x < columns.cols; ++x) {
        if (covered[x]) {
            if (last_covered >= 0 && x - last_covered - 1 > gap.size()) {
                gap = cv::Range(last_covered + 1, x);
            }
            last_covered = x;
        }
    }
    return gap;
}

void find_compact_graph_cut_seams(const std::vector<cv::UMat>& images,
                                  const std::vector<cv::Point>& corners,
                                  const std::vector<cv::UMat>& masks,
                                  float spherical_scale,
                                  int cost) {
    std::vector<cv::UMat> compact_images, compact_masks;
    std::vector<cv::Point> compact_corners;
    const double wrap_threshold = 0.55 * 2 * CV_PI * spherical_scale;
    for (std::size_t k = 0; k < images.size(); ++k) {
        const cv::Mat mask = masks[k].getMat(cv::ACCESS_READ);
        const auto add_strip = [&](int begin, int end) {
            if (begin >= end) return;
            cv::Rect roi = cv::boundingRect(mask.colRange(begin, end));
            if (roi.empty()) return;
            roi.x += begin;
            compact_images.push_back(images[k](roi));
            // GraphCut updates this view in place, keeping the original mask and warp coordinates.
            compact_masks.push_back(masks[k](roi));
            compact_corners.push_back(corners[k] + roi.tl());
        };
        // OpenCV sizes each graph from overlapping rectangles. Keep a wrapped tile's empty middle out of them.
        const cv::Range gap = mask.cols > wrap_threshold ? largest_interior_column_gap(mask) : cv::Range(0, 0);
        add_strip(0, gap.start);
        add_strip(gap.end, mask.cols);
    }

    if (compact_images.size() > 1) {
        cv::detail::GraphCutSeamFinder seam_finder(cost);
        seam_finder.find(compact_images, compact_corners, compact_masks);
    }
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

    // Refine DJI rotations and focal lengths using ORB matches between neighboring tiles.
    {
        const double reg_target_area = 450000.0;
        const double avg_area = static_cast<double>(imgs[ring_indices[0]].cols) * imgs[ring_indices[0]].rows;
        const double reg_ratio = std::min(1.0, std::sqrt(reg_target_area / std::max(1.0, avg_area)));
        cv::Ptr<cv::Feature2D> finder = cv::ORB::create(1000);
        std::vector<cv::detail::ImageFeatures> features(m);
        for (std::size_t k = 0; k < m; ++k) {
            const std::size_t i = ring_indices[k];
            cv::Mat reg_img;
            if (reg_ratio < 1.0) {
                const cv::Size rsz(
                    std::max(16, static_cast<int>(std::lround(imgs[i].cols * reg_ratio))),
                    std::max(16, static_cast<int>(std::lround(imgs[i].rows * reg_ratio))));
                cv::resize(imgs[i], reg_img, rsz, 0, 0, cv::INTER_AREA);
            } else {
                reg_img = imgs[i];
            }
            cv::detail::computeImageFeatures(finder, reg_img, features[k]);
            features[k].img_idx = static_cast<int>(k);
        }

        cv::Mat mask_mat(static_cast<int>(m), static_cast<int>(m), CV_8U, cv::Scalar(0));
        constexpr double kCos95 = -0.0871557427;
        for (std::size_t a = 0; a < m; ++a) {
            const cv::Mat& Ra = Rs[ring_indices[a]];
            const double ax = Ra.at<float>(0, 2), ay = Ra.at<float>(1, 2), az = Ra.at<float>(2, 2);
            for (std::size_t b = a + 1; b < m; ++b) {
                const cv::Mat& Rb = Rs[ring_indices[b]];
                const double dot = ax * Rb.at<float>(0, 2) + ay * Rb.at<float>(1, 2) + az * Rb.at<float>(2, 2);
                if (dot > kCos95) {
                    mask_mat.at<unsigned char>(static_cast<int>(a), static_cast<int>(b)) = 1;
                    mask_mat.at<unsigned char>(static_cast<int>(b), static_cast<int>(a)) = 1;
                }
            }
        }
        cv::UMat match_mask;
        mask_mat.copyTo(match_mask);

        cv::detail::BestOf2NearestMatcher matcher(false, 0.3f);
        std::vector<cv::detail::MatchesInfo> pairwise_matches;
        matcher(features, pairwise_matches, match_mask);
        matcher.collectGarbage();

        constexpr float min_confidence = 0.8f;
        for (auto& match : pairwise_matches) {
            if (match.confidence <= min_confidence || match.num_inliers < 6 || match.H.empty()) {
                match = cv::detail::MatchesInfo();
            }
        }
        // A disconnected camera has no relative pose constraint. Its XMP pose still goes to the warper.
        const auto connected = cv::detail::leaveBiggestComponent(features, pairwise_matches, min_confidence);

        if (connected.size() >= 2) {
            std::vector<cv::detail::CameraParams> cameras(connected.size());
            for (std::size_t k = 0; k < connected.size(); ++k) {
                const std::size_t i = ring_indices[connected[k]];
                cameras[k].focal = focals[i] * reg_ratio;
                cameras[k].aspect = 1.0;
                cameras[k].ppx = features[k].img_size.width * 0.5;
                cameras[k].ppy = features[k].img_size.height * 0.5;
                cameras[k].R = Rs[i].clone();
                cameras[k].t = cv::Mat::zeros(3, 1, CV_32F);
            }

            cv::detail::BundleAdjusterRay adjuster;
            adjuster.setConfThresh(min_confidence);
            // DJI poses already seed the solve close to the expected motion. Bound the costly numerical iterations.
            adjuster.setTermCriteria({cv::TermCriteria::COUNT | cv::TermCriteria::EPS, 20, 1e-5});
            if (adjuster(features, pairwise_matches, cameras)) {
                // OpenCV normalizes the solution to its center camera. Fit one shared rotation
                // back to the DJI world frame so the relative alignment and nadir stay compatible.
                cv::Mat rotation_sum = cv::Mat::zeros(3, 3, CV_32F);
                for (std::size_t k = 0; k < connected.size(); ++k) {
                    rotation_sum += Rs[ring_indices[connected[k]]] * cameras[k].R.t();
                }
                cv::SVD fit(rotation_sum);
                const cv::Mat to_world = fit.u * fit.vt;

                constexpr double kCos5Deg = 0.996194698;
                std::vector<cv::Mat> aligned;
                for (std::size_t k = 0; k < connected.size(); ++k) {
                    const std::size_t i = ring_indices[connected[k]];
                    const double refined_f = cameras[k].focal / reg_ratio;
                    const cv::Mat R = to_world * cameras[k].R;
                    const cv::Mat dR = R.t() * Rs[i];
                    const double trace = dR.at<float>(0, 0) + dR.at<float>(1, 1) + dR.at<float>(2, 2);
                    if (!(refined_f >= focals[i] * 0.85 && refined_f <= focals[i] * 1.15
                          && (trace - 1.0) * 0.5 >= kCos5Deg)) {
                        break;
                    }
                    aligned.push_back(R);
                }
                // Mixing old and refined cameras inside one component would undo its seam alignment.
                if (aligned.size() == connected.size()) {
                    for (std::size_t k = 0; k < connected.size(); ++k) {
                        const std::size_t i = ring_indices[connected[k]];
                        Rs[i] = aligned[k];
                        focals[i] = cameras[k].focal / reg_ratio;
                        Ks[i].at<float>(0, 0) = static_cast<float>(focals[i]);
                        Ks[i].at<float>(1, 1) = static_cast<float>(focals[i]);
                    }
                }
            }
        }
    }

    std::vector<double> sorted_f = focals;
    std::sort(sorted_f.begin(), sorted_f.end());
    const float warped_scale = static_cast<float>(sorted_f[sorted_f.size() / 2]);
    const int full_w = std::max(64, static_cast<int>(std::lround(2.0 * 3.14159265358979323846 * warped_scale)));

    cv::detail::SphericalWarper warper(warped_scale);
    std::vector<cv::Point> raw_corners(m);
    std::vector<cv::Size> raw_sizes(m);
    std::vector<cv::UMat> raw_images(m);
    std::vector<cv::UMat> raw_masks(m);

    for (std::size_t k = 0; k < m; ++k) {
        const std::size_t i = ring_indices[k];
        cv::Mat mask(imgs[i].size(), CV_8U, cv::Scalar(255));
        raw_corners[k] = warper.warp(imgs[i], Ks[i], Rs[i], cv::INTER_LINEAR, cv::BORDER_REFLECT, raw_images[k]);
        warper.warp(mask, Ks[i], Rs[i], cv::INTER_NEAREST, cv::BORDER_CONSTANT, raw_masks[k]);
        raw_sizes[k] = raw_images[k].size();
    }

    // Seam finding & exposure gain at ~0.15 MP scale so GraphCut & Compensator stay fast (<1s) and <50MB
    const double target_seam_area = 150000.0;
    const double avg_area = static_cast<double>(imgs[ring_indices[0]].cols) * imgs[ring_indices[0]].rows;
    const float seam_ratio = static_cast<float>(std::min(1.0, std::sqrt(target_seam_area / std::max(1.0, avg_area))));
    const float seam_scale = warped_scale * seam_ratio;

    cv::detail::SphericalWarper seam_warper(seam_scale);
    std::vector<cv::Point> seam_corners(m);
    std::vector<cv::UMat> seam_imgs(m);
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

        seam_corners[k] = seam_warper.warp(small_img, K_small, Rs[i], cv::INTER_LINEAR, cv::BORDER_REFLECT, seam_imgs[k]);
        cv::Mat small_mask(small_sz, CV_8U, cv::Scalar(255));
        seam_warper.warp(small_mask, K_small, Rs[i], cv::INTER_NEAREST, cv::BORDER_CONSTANT, seam_masks[k]);
    }

    // Exposure compensation computed on fast 0.15MP images, then applied to full-res warped images
    const std::string ex = lower_str(exposure_mode);
    if (ex != "none") {
        cv::Ptr<cv::detail::ExposureCompensator> compensator;
        // Coarse blocks keep the low-resolution gain solve small, including for tiles that wrap around.
        constexpr int block_size = 96;
        constexpr int gain_feeds = 2;
        if (ex == "channels_blocks") {
            compensator = cv::makePtr<cv::detail::BlocksChannelsCompensator>(block_size, block_size, gain_feeds);
        } else if (ex == "gain_blocks") {
            compensator = cv::makePtr<cv::detail::BlocksGainCompensator>(block_size, block_size, gain_feeds);
        } else if (ex == "gain") {
            compensator = cv::makePtr<cv::detail::GainCompensator>();
        } else {
            compensator = cv::makePtr<cv::detail::ChannelsCompensator>();
        }
        compensator->feed(seam_corners, seam_imgs, seam_masks);
        for (std::size_t k = 0; k < m; ++k) {
            compensator->apply(static_cast<int>(k), raw_corners[k], raw_images[k], raw_masks[k]);
            compensator->apply(static_cast<int>(k), seam_corners[k], seam_imgs[k], seam_masks[k]);
        }
    }

    // Seam finding (GraphCut routes seams around buildings/roofs to eliminate parallax ghosting)
    const std::string sm = lower_str(seam_mode);
    if (sm != "none") {
        // Choose seams using the same compensated color as the final blend.
        for (std::size_t k = 0; k < m; ++k) {
            seam_imgs[k].convertTo(seam_imgs_f[k], CV_32F);
        }
        if (sm == "voronoi") {
            cv::detail::VoronoiSeamFinder seam_finder;
            seam_finder.find(seam_imgs_f, seam_corners, seam_masks);
        } else {
            const int cost = sm == "gc_color" ? cv::detail::GraphCutSeamFinderBase::COST_COLOR
                                               : cv::detail::GraphCutSeamFinderBase::COST_COLOR_GRAD;
            find_compact_graph_cut_seams(seam_imgs_f, seam_corners, seam_masks, seam_scale, cost);
        }

        cv::Mat dilate_kernel = cv::getStructuringElement(cv::MORPH_RECT, cv::Size(5, 5));
        for (std::size_t k = 0; k < m; ++k) {
            cv::Mat sm_mat = seam_masks[k].getMat(cv::ACCESS_READ);
            cv::Mat sm_up;
            const cv::Size expected_up(
                std::max(1, static_cast<int>(std::lround(sm_mat.cols / seam_ratio))),
                std::max(1, static_cast<int>(std::lround(sm_mat.rows / seam_ratio))));
            cv::resize(sm_mat, sm_up, expected_up, 0, 0, cv::INTER_NEAREST);

            cv::Mat aligned = cv::Mat::zeros(raw_sizes[k], CV_8U);
            const int dx = static_cast<int>(std::lround(seam_corners[k].x / seam_ratio)) - raw_corners[k].x;
            const int dy = static_cast<int>(std::lround(seam_corners[k].y / seam_ratio)) - raw_corners[k].y;
            const cv::Rect moved(dx, dy, sm_up.cols, sm_up.rows);
            const cv::Rect dst_clip = moved & cv::Rect(0, 0, aligned.cols, aligned.rows);
            if (dst_clip.width > 0 && dst_clip.height > 0) {
                const cv::Rect src_clip(dst_clip.x - dx, dst_clip.y - dy, dst_clip.width, dst_clip.height);
                sm_up(src_clip).copyTo(aligned(dst_clip));
            }
            // Dilate after alignment so +/-1px seam_ratio quantization at col=0 / row=0 never leaves a 1px crack
            cv::dilate(aligned, aligned, dilate_kernel);
            cv::bitwise_and(aligned, raw_masks[k].getMat(cv::ACCESS_READ), aligned);
            aligned.copyTo(raw_masks[k]);
        }
    }

    // Split wide +/-180-deg wrap-around tiles into compact left/right pieces and add 64px wrap margin
    // so MultiBandBlender never allocates an 8000px sparse box and blends seamlessly across the 360-deg seam.
    std::vector<cv::Point> corners;
    std::vector<cv::Size> sizes;
    std::vector<cv::Mat> feed_imgs;
    std::vector<cv::Mat> feed_masks;

    const int wrap_pad = 64;
    const int half_w = full_w / 2;

    for (std::size_t k = 0; k < m; ++k) {
        cv::Mat img_m = raw_images[k].getMat(cv::ACCESS_READ);
        cv::Mat mask_m = raw_masks[k].getMat(cv::ACCESS_READ);
        const int cx = raw_corners[k].x;
        const int cy = raw_corners[k].y;

        if (img_m.cols > static_cast<int>(full_w * 0.55)) {
            const cv::Range gap = largest_interior_column_gap(mask_m);
            if (!gap.empty()) {
                cv::Rect r_left(0, 0, gap.start, img_m.rows);
                corners.emplace_back(cx, cy);
                sizes.push_back(r_left.size());
                feed_imgs.push_back(img_m(r_left).clone());
                feed_masks.push_back(mask_m(r_left).clone());

                cv::Rect r_right(gap.end, 0, img_m.cols - gap.end, img_m.rows);
                corners.emplace_back(cx + gap.end, cy);
                sizes.push_back(r_right.size());
                feed_imgs.push_back(img_m(r_right).clone());
                feed_masks.push_back(mask_m(r_right).clone());
                continue;
            }
        }
        corners.emplace_back(cx, cy);
        sizes.push_back(img_m.size());
        feed_imgs.push_back(img_m.clone());
        feed_masks.push_back(mask_m.clone());
    }

    // Match the exact wrapped 360-degree span emitted by SphericalWarper (avoids 1px crack from 2*pi*scale rounding)
    int span_x0 = -full_w / 2;
    int span_w = full_w;
    if (!raw_corners.empty()) {
        int min_rx = raw_corners[0].x;
        int max_rx = raw_corners[0].x + raw_sizes[0].width;
        for (std::size_t k = 1; k < m; ++k) {
            min_rx = std::min(min_rx, raw_corners[k].x);
            max_rx = std::max(max_rx, raw_corners[k].x + raw_sizes[k].width);
        }
        const int actual_span = max_rx - min_rx;
        if (actual_span >= full_w - 4 && actual_span <= full_w + 4) {
            span_x0 = min_rx;
            span_w = actual_span;
        }
    }

    // Duplicate boundary slices wrapped by +/- span_w so +/-180 deg seam has full pyramid overlap
    const std::size_t base_count = feed_imgs.size();
    const int span_x1 = span_x0 + span_w;
    for (std::size_t k = 0; k < base_count; ++k) {
        const int x0 = corners[k].x;
        const int x1 = x0 + sizes[k].width;
        if (x0 < span_x0 + wrap_pad) {
            corners.emplace_back(x0 + span_w, corners[k].y);
            sizes.push_back(sizes[k]);
            feed_imgs.push_back(feed_imgs[k]);
            feed_masks.push_back(feed_masks[k]);
        }
        if (x1 > span_x1 - wrap_pad) {
            corners.emplace_back(x0 - span_w, corners[k].y);
            sizes.push_back(sizes[k]);
            feed_imgs.push_back(feed_imgs[k]);
            feed_masks.push_back(feed_masks[k]);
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

    for (std::size_t k = 0; k < feed_imgs.size(); ++k) {
        cv::Mat img_s;
        feed_imgs[k].convertTo(img_s, CV_16S);
        blender->feed(img_s, feed_masks[k], corners[k]);
    }

    cv::Mat result_s, result_mask;
    blender->blend(result_s, result_mask);
    cv::Mat blended_u8;
    result_s.convertTo(blended_u8, CV_8U);

    // Crop horizontally back to the exact [span_x0, span_x0 + span_w) 360-degree span
    const int crop_x = span_x0 - dst_roi.x;
    if (crop_x >= 0 && crop_x + span_w <= blended_u8.cols && span_w > 64) {
        cv::Rect exact_360(crop_x, 0, span_w, blended_u8.rows);
        out.pano = blended_u8(exact_360).clone();
        out.coverage = result_mask(exact_360).clone();
        out.crop = cv::Rect(span_x0, dst_roi.y, span_w, blended_u8.rows);
    } else {
        out.pano = blended_u8;
        out.coverage = result_mask;
        out.crop = dst_roi;
    }
    // Close any 1-2px horizontal seam crack (including across the +/-180 deg col=0 <-> col=w-1 boundary)
    if (!out.pano.empty() && out.coverage.size() == out.pano.size()) {
        const int w = out.pano.cols;
        const int h = out.pano.rows;
        for (int y = 0; y < h; ++y) {
            auto* prow = out.pano.ptr<cv::Vec3b>(y);
            auto* mrow = out.coverage.ptr<unsigned char>(y);
            for (int x = 0; x < w; ++x) {
                if (mrow[x] != 0) continue;
                int lx = -1, rx = -1;
                for (int d = 1; d <= 2; ++d) {
                    const int cx = (x - d + w) % w;
                    if (mrow[cx] > 0) { lx = cx; break; }
                }
                for (int d = 1; d <= 2; ++d) {
                    const int cx = (x + d) % w;
                    if (mrow[cx] > 0) { rx = cx; break; }
                }
                if (lx >= 0 && rx >= 0) {
                    const cv::Vec3f c = (cv::Vec3f(prow[lx]) + cv::Vec3f(prow[rx])) * 0.5f;
                    prow[x] = cv::Vec3b(
                        static_cast<unsigned char>(std::clamp(std::lround(c[0]), 0l, 255l)),
                        static_cast<unsigned char>(std::clamp(std::lround(c[1]), 0l, 255l)),
                        static_cast<unsigned char>(std::clamp(std::lround(c[2]), 0l, 255l)));
                    mrow[x] = 255;
                }
            }
        }
    }

    out.scale = warped_scale;
    out.nadir_index = (lowest_pitch <= -75.0) ? nadir_idx : -1;
    if (out.nadir_index >= 0) {
        out.nadir_K = cv::Matx33d(Ks[out.nadir_index]);
        out.nadir_R = cv::Matx33d(Rs[out.nadir_index]);
    }
    return !out.pano.empty();
}
