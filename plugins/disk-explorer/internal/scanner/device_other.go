//go:build !linux

package scanner

import "os"

func fileDevice(os.FileInfo) uint64 { return 0 }
