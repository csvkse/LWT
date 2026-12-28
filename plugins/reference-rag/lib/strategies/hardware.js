'use strict';

/**
 * Hardware Acceleration Profile Strategies (used by DockerSidecarAdapter).
 * Auto-detect order: NVIDIA CUDA -> AMD ROCm -> Intel OpenVINO -> CPU fallback.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function defaultProbes() {
  return {
    hasNvidia: () => {
      try {
        execFileSync('nvidia-smi', ['-L'], { stdio: 'ignore', timeout: 2000 });
        return true;
      } catch {
        return false;
      }
    },
    hasPath: (p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    }
  };
}

const PROFILES = Object.freeze({
  cuda: {
    id: 'cuda',
    label: 'NVIDIA CUDA 12.8',
    imageTag: 'cuda',
    dockerArgs: ['--gpus', 'all']
  },
  rocm: {
    id: 'rocm',
    label: 'AMD ROCm GPU',
    imageTag: 'rocm',
    dockerArgs: ['--device=/dev/kfd', '--device=/dev/dri', '--group-add', 'video']
  },
  intel: {
    id: 'intel',
    label: 'Intel Arc / OpenVINO',
    imageTag: 'intel',
    dockerArgs: ['--device=/dev/dri']
  },
  cpu: {
    id: 'cpu',
    label: 'CPU 通用兼容',
    imageTag: 'latest',
    dockerArgs: []
  }
});

function detectHardwareProfile(preferred = 'auto', probes = defaultProbes()) {
  if (preferred && preferred !== 'auto' && PROFILES[preferred]) {
    return { ...PROFILES[preferred], detectedBy: 'manual' };
  }
  if (probes.hasNvidia()) {
    return { ...PROFILES.cuda, detectedBy: 'auto' };
  }
  if (probes.hasPath('/dev/kfd') && probes.hasPath('/dev/dri')) {
    return { ...PROFILES.rocm, detectedBy: 'auto' };
  }
  if (probes.hasPath('/dev/dri')) {
    return { ...PROFILES.intel, detectedBy: 'auto' };
  }
  return { ...PROFILES.cpu, detectedBy: 'auto' };
}

module.exports = { PROFILES, detectHardwareProfile };
