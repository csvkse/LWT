#include "panorama.hpp"

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <vector>
#include <opencv2/imgproc.hpp>

namespace {

cv::Mat fill_vertical_band(const cv::Mat& border_row, int height, int sky_blur) {
    cv::Mat blurred;
    cv::GaussianBlur(border_row, blurred, cv::Size(sky_blur, 1), 0);
    return cv::repeat(blurred, height, 1);
}

void fill_sky_gaps(cv::Vec3b* row, const unsigned char* coverage, const std::vector<int>& edges, int y) {
    const int width = static_cast<int>(edges.size());
    const auto filled = [&](int x) { return y < edges[x] || coverage[x] == 255; };
    int start = 0;
    while (start < width && !filled(start)) {
        ++start;
    }
    if (start == width) {
        return;
    }

    // Scan a full turn so gaps crossing the 360-degree seam have both endpoints.
    int left = start;
    for (int right = start + 1; right <= start + width; ++right) {
        const int x = right < width ? right : right - width;
        if (!filled(x)) {
            continue;
        }
        if (right - left > 1) {
            const cv::Vec3f color = row[left % width];
            const cv::Vec3f step = (cv::Vec3f(row[x]) - color) * (1.0f / (right - left));
            for (int gap = left + 1; gap < right; ++gap) {
                row[gap % width] = color + step * static_cast<float>(gap - left);
            }
        }
        left = right;
    }
}

void soften_sky_fill(cv::Mat& cap, const cv::Mat& coverage, int feather) {
    if (cap.empty()) {
        return;
    }

    // Smooth changes across longitude on the synthesized sky. Wrap the blur at the seam.
    const int width = std::max(1, cap.cols / 4);
    const double sigma = std::max(1.0, width / 32.0);
    const int radius = static_cast<int>(std::ceil(3 * sigma));
    cv::Mat reduced, wrapped, softened;
    cv::resize(cap, reduced, cv::Size(width, cap.rows), 0, 0, cv::INTER_AREA);
    cv::copyMakeBorder(reduced, wrapped, 0, 0, radius, radius, cv::BORDER_WRAP);
    cv::GaussianBlur(wrapped, wrapped, cv::Size(2 * radius + 1, 1), sigma);
    cv::resize(wrapped.colRange(radius, radius + width), softened, cap.size(), 0, 0, cv::INTER_LINEAR);

    // Keep the local boundary color near captured pixels and feather into the broad gradient.
    constexpr int boundary_margin = 2;
    const int padding = feather + boundary_margin;
    cv::Mat missing, distances;
    cv::compare(coverage.rowRange(0, std::min(coverage.rows, cap.rows + padding)), 255, missing, cv::CMP_NE);
    cv::copyMakeBorder(missing, wrapped, 0, 0, padding, padding, cv::BORDER_WRAP);
    cv::distanceTransform(wrapped, distances, cv::DIST_L2, cv::DIST_MASK_3);
    for (int y = 0; y < cap.rows; ++y) {
        auto* row = cap.ptr<cv::Vec3b>(y);
        const auto* blurred = softened.ptr<cv::Vec3b>(y);
        const auto* distance = distances.ptr<float>(y) + padding;
        for (int x = 0; x < cap.cols; ++x) {
            if (distance[x] > boundary_margin) {
                const float t = std::min(1.0f, (distance[x] - boundary_margin) / feather);
                const float weight = t * t * (3.0f - 2.0f * t);
                row[x] = cv::Vec3f(row[x]) * (1.0f - weight) + cv::Vec3f(blurred[x]) * weight;
            }
        }
    }
}

void fill_ball_cap(cv::Mat& canvas, const cv::Mat& coverage, int sky_blur) {
    std::vector<int> edge_rows(canvas.cols, canvas.rows);
    cv::Mat edge_colors(1, canvas.cols, CV_32FC3);
    auto* colors = edge_colors.ptr<cv::Vec3f>();
    int highest_edge = canvas.rows;
    const int max_sky_scan = std::max(1, static_cast<int>(canvas.rows * 0.62));
    for (int x = 0; x < canvas.cols; ++x) {
        for (int y = 0; y < max_sky_scan; ++y) {
            // A fully covered sample avoids black mixed into the resampled boundary.
            if (coverage.at<unsigned char>(y, x) == 255) {
                edge_rows[x] = y;
                colors[x] = canvas.at<cv::Vec3b>(y, x);
                highest_edge = std::min(highest_edge, y);
                break;
            }
        }
    }
    if (highest_edge == canvas.rows) {
        return;
    }

    // Use the highest photographed band for the shared color at the pole.
    cv::Vec3f zenith{};
    int sample_count = 0;
    const int sample_limit = highest_edge + std::max(1, canvas.rows / 40);
    for (int x = 0; x < canvas.cols; ++x) {
        if (edge_rows[x] < canvas.rows && edge_rows[x] <= sample_limit) {
            zenith += colors[x];
            ++sample_count;
        }
    }
    zenith *= 1.0f / sample_count;
    zenith += (cv::Vec3f{255, 255, 255} - zenith) * 0.15f;

    int cap_end = highest_edge;
    for (int x = 0; x < canvas.cols; ++x) {
        if (edge_rows[x] == canvas.rows) {
            // A completely empty longitude has no local boundary to extend.
            edge_rows[x] = highest_edge;
            colors[x] = zenith;
        }
        cap_end = std::max(cap_end, edge_rows[x]);
    }

    const int radius = sky_blur / 2;
    cv::Mat wrapped;
    cv::copyMakeBorder(edge_colors, wrapped, 0, 0, radius, radius, cv::BORDER_WRAP);
    cv::GaussianBlur(wrapped, wrapped, cv::Size(sky_blur, 1), 0);
    const auto* smoothed = wrapped.ptr<cv::Vec3f>() + radius;

    for (int y = 0; y < cap_end; ++y) {
        auto* row = canvas.ptr<cv::Vec3b>(y);
        for (int x = 0; x < canvas.cols; ++x) {
            const int edge = edge_rows[x];
            if (y >= edge) {
                continue;
            }
            const float t = static_cast<float>(y) / edge;
            const float weight = t * t * (3.0f - 2.0f * t);
            const float smooth = std::min(1.0f, static_cast<float>(edge - y - 1) / sky_blur);
            const cv::Vec3f boundary = colors[x] * (1.0f - smooth) + smoothed[x] * smooth;
            row[x] = zenith * (1.0f - weight) + boundary * weight;
        }
        fill_sky_gaps(row, coverage.ptr<unsigned char>(y), edge_rows, y);
    }
    cv::Mat cap = canvas.rowRange(0, cap_end);
    soften_sky_fill(cap, coverage, std::max(1, sky_blur / 2));
}

void fill_nadir_edge(cv::Mat& canvas, const cv::Mat& coverage) {
    // Extend thin projection gaps at the bottom without stretching an incomplete ground region.
    const int limit = canvas.rows - std::max(1, canvas.rows / 32);
    for (int x = 0; x < canvas.cols; ++x) {
        int y = canvas.rows - 1;
        while (y >= limit && coverage.at<unsigned char>(y, x) != 255) {
            --y;
        }
        if (y >= limit) {
            const cv::Vec3b color = canvas.at<cv::Vec3b>(y, x);
            for (++y; y < canvas.rows; ++y) {
                canvas.at<cv::Vec3b>(y, x) = color;
            }
        }
    }
}

}  // namespace

cv::Mat normalize_panorama(const cv::Mat& stitched, const cv::Mat& coverage,
                           int out_width, int sky_blur, bool ball) {
    if (stitched.empty()) {
        throw std::runtime_error("empty stitched image");
    }

    const int out_height = out_width / 2;
    const double scale = static_cast<double>(out_width) / stitched.cols;
    const int target_height = std::max(1, std::min(out_height, static_cast<int>(std::llround(stitched.rows * scale))));
    const int y_offset = ball ? out_height - target_height : (out_height - target_height) / 2;
    const cv::Rect target{0, y_offset, out_width, target_height};
    const int interpolation = scale < 1.0 ? cv::INTER_AREA : cv::INTER_LINEAR;
    const int kernel = std::clamp(sky_blur | 1, 3, (out_width - 1) | 1);

    cv::Mat canvas = cv::Mat::zeros(out_height, out_width, CV_8UC3);
    cv::resize(stitched, canvas(target), target.size(), 0, 0, interpolation);
    if (ball) {
        cv::Mat resized_coverage = cv::Mat::zeros(canvas.size(), CV_8UC1);
        cv::resize(coverage, resized_coverage(target), target.size(), 0, 0, interpolation);
        fill_ball_cap(canvas, resized_coverage, kernel);
        fill_nadir_edge(canvas, resized_coverage);
    } else {
        if (y_offset > 0) {
            fill_vertical_band(canvas.row(y_offset), y_offset, kernel).copyTo(canvas.rowRange(0, y_offset));
        }
        const int bottom = y_offset + target_height;
        if (bottom < out_height) {
            fill_vertical_band(canvas.row(bottom - 1), out_height - bottom, kernel)
                .copyTo(canvas.rowRange(bottom, out_height));
        }
    }
    return canvas;
}
