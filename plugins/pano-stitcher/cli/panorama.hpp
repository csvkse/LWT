#pragma once

#include <opencv2/core.hpp>

cv::Mat normalize_panorama(const cv::Mat& stitched, const cv::Mat& coverage,
                           int out_width, int sky_blur, bool ball);
