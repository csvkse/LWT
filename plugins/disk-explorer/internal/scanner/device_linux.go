package scanner

import (
	"os"
	"syscall"
)

func fileDevice(info os.FileInfo) uint64 {
	return uint64(info.Sys().(*syscall.Stat_t).Dev)
}
