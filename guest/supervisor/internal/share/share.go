// Package share fixes where the guest finds the files of its task.
package share

import (
	"os"
	"syscall"
)

const (
	// Root is where the runtime mounts the files. in/ holds what the owner
	// uploaded.
	Root = "/files"
	// Output is the only place that keeps what the guest writes.
	Output = Root + "/out"
)

// Mounted tells whether path is a directory on another file system than its
// parent.
func Mounted(path, parent string) bool {
	device := func(name string) (uint64, bool) {
		info, err := os.Lstat(name)
		if err != nil || !info.IsDir() {
			return 0, false
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		return stat.Dev, ok
	}
	inner, ok := device(path)
	outer, known := device(parent)
	return ok && known && inner != outer
}
