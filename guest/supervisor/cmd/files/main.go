// Command files reports the complete files that the task has produced, once the
// storage behind the mount has taken their contents.
package main

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/share"
)

const (
	limit = 100
	// Chrome writes under this ending and renames the file once it is complete.
	partial = ".crdownload"
	// Selkies does the same with what the owner sends. A part stays if the owner
	// leaves before the last one.
	sending = ".selkies-upload-"
)

type file struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

// sync succeeds only if the storage has confirmed the contents under this name.
func sync(path string) (int64, bool) {
	f, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // G304: an entry of the fixed directory.
	if err != nil {
		return 0, false
	}
	synced := f.Sync() == nil
	info, err := f.Stat()
	closed := f.Close() == nil
	return size(info), synced && err == nil && closed
}

func size(info os.FileInfo) int64 {
	if info == nil {
		return 0
	}
	return info.Size()
}

// report leaves out a file that the storage did not confirm. The next report
// tries it again.
func report(directory string, output io.Writer) error {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return err
	}
	lines := json.NewEncoder(output)
	left := limit
	for _, entry := range entries {
		if left == 0 {
			break
		}
		if !entry.Type().IsRegular() || strings.HasSuffix(entry.Name(), partial) ||
			strings.HasPrefix(entry.Name(), sending) {
			continue
		}
		left--
		bytes, ok := sync(filepath.Join(directory, entry.Name()))
		if !ok {
			continue
		}
		if err := lines.Encode(file{entry.Name(), bytes}); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	if os.Geteuid() == 0 || len(os.Args) != 1 {
		os.Exit(2)
	}
	// The runtime calls this right after it has started the mounts. A mount of
	// the uploads that broke later must not hold up the other one.
	for end := time.Now().Add(10 * time.Second); !share.Mounted(share.Output, share.Root) || share.Bare(share.Input, share.Root); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			os.Exit(1)
		}
	}
	if report(share.Output, os.Stdout) != nil {
		os.Exit(1)
	}
}
