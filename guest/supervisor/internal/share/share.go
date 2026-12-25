// Package share fixes where the guest finds the files of its task.
package share

import (
	"os"
	"syscall"
)

const (
	// Root holds the two mounts of the runtime.
	Root = "/files"
	// Input has the files that the owner uploaded.
	Input = Root + "/in"
	// Output is the only place that keeps what the guest writes.
	Output = Root + "/out"
)

// Mounted tells whether path is a directory on another file system than its
// parent.
func Mounted(path, parent string) bool {
	inner, ok := device(path)
	outer, known := device(parent)
	return ok && known && inner != outer
}

// Bare tells whether path is a directory without a mount. The mount of a program
// that was killed answers with an error, so it is neither.
func Bare(path, parent string) bool {
	inner, ok := device(path)
	outer, known := device(parent)
	return ok && known && inner == outer
}

func device(name string) (uint64, bool) {
	info, err := os.Lstat(name)
	if err != nil || !info.IsDir() {
		return 0, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return stat.Dev, true
}
