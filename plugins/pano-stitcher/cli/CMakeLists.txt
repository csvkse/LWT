cmake_minimum_required(VERSION 3.16)
project(pano_stitch_cli LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(OpenCV REQUIRED COMPONENTS core imgproc features2d flann calib3d stitching imgcodecs)

add_library(pano-normalization STATIC panorama.cpp dji_nadir.cpp dji_pose_stitch.cpp)
target_include_directories(pano-normalization PUBLIC ${OpenCV_INCLUDE_DIRS})
target_link_libraries(pano-normalization PUBLIC ${OpenCV_LIBS})

add_executable(pano-stitch-cli main.cpp)
target_link_libraries(pano-stitch-cli PRIVATE pano-normalization)

if(UNIX AND NOT APPLE)
  target_link_options(pano-stitch-cli PRIVATE -static -s)
endif()

include(CTest)
if(BUILD_TESTING)
  add_executable(pano-normalization-test panorama_test.cpp)
  target_link_libraries(pano-normalization-test PRIVATE pano-normalization)
  if(UNIX AND NOT APPLE)
    target_link_options(pano-normalization-test PRIVATE -static)
  endif()
  add_test(NAME pano-normalization COMMAND pano-normalization-test)
endif()
