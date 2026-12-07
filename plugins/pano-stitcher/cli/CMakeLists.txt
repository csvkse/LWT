cmake_minimum_required(VERSION 3.16)
project(pano_stitch_cli LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(OpenCV REQUIRED COMPONENTS core imgproc features2d flann calib3d stitching imgcodecs)

add_executable(pano-stitch-cli main.cpp)
target_include_directories(pano-stitch-cli PRIVATE ${OpenCV_INCLUDE_DIRS})
target_link_libraries(pano-stitch-cli PRIVATE ${OpenCV_LIBS})

if(UNIX AND NOT APPLE)
  target_link_options(pano-stitch-cli PRIVATE -static -s)
endif()
