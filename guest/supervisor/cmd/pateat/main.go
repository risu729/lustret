// Command pateat installs one CI-verified managed release before Chrome starts.
// The trusted controller supplies the release identity. No argument selects a path.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

const (
	maxBytes = 25 << 20
	failed   = 1
	missing  = 3
)

type paths struct {
	descriptors, packages, browse string
	uid, gid                      int
}

type release struct {
	version, id, digest string
	size                int64
}

type descriptor struct {
	CRX     string `json:"external_crx"`
	Version string `json:"external_version"`
}

var (
	idPattern     = regexp.MustCompile(`^[a-p]{32}$`)
	digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func validVersion(s string) bool {
	if len(s) > 17 || s == "0.0.0" || strings.Count(s, ".") != 2 {
		return false
	}
	for part := range strings.SplitSeq(s, ".") {
		n, err := strconv.ParseUint(part, 10, 16)
		if err != nil || strconv.FormatUint(n, 10) != part {
			return false
		}
	}
	return true
}

func (r release) valid() bool {
	return validVersion(r.version) && idPattern.MatchString(r.id) &&
		digestPattern.MatchString(r.digest) && r.size > 0 && r.size <= maxBytes
}

func (r release) verify(input io.Reader, dst io.Writer) bool {
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, sum), io.LimitReader(input, r.size+1))
	return err == nil && n == r.size && hex.EncodeToString(sum.Sum(nil)) == r.digest
}

func (d descriptor) encode() []byte {
	body, err := json.Marshal(d)
	if err != nil {
		return nil
	}
	return append(body, '\n')
}

func (p paths) packagePath(r release) string {
	return filepath.Join(p.packages, r.digest+".crx")
}

func (p paths) descriptorPath(r release) string {
	return filepath.Join(p.descriptors, r.id+".json")
}

func closeFile(f *os.File) {
	_ = f.Close()
}

// The image owns the parent directories. Neither Chrome nor its profile
// owns these leaves. Bound directory reads even when rejecting extra files.
func single(dir string, uid, gid int) (string, bool) {
	f, err := os.OpenFile(filepath.Clean(dir), os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return "", false
	}
	defer closeFile(f)
	info, err := f.Stat()
	if err != nil || info.Mode() != os.ModeDir|0o755 {
		return "", false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != uid || int(stat.Gid) != gid {
		return "", false
	}
	entries, err := f.ReadDir(2)
	if errors.Is(err, io.EOF) && len(entries) == 0 {
		return "", true
	}
	if err != nil || len(entries) != 1 {
		return "", false
	}
	return entries[0].Name(), true
}

func regular(path string, uid, gid int, limit int64) (*os.File, int64, bool) {
	f, err := os.OpenFile(filepath.Clean(path), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, false
	}
	info, err := f.Stat()
	if err == nil && info.Mode() == 0o444 && info.Size() > 0 && info.Size() <= limit {
		stat, ok := info.Sys().(*syscall.Stat_t)
		if ok && stat.Nlink == 1 && int(stat.Uid) == uid && int(stat.Gid) == gid {
			return f, info.Size(), true
		}
	}
	closeFile(f)
	return nil, 0, false
}

func version(path, crx string, uid, gid int) string {
	const limit = 1024
	f, _, ok := regular(path, uid, gid, limit)
	if !ok {
		return ""
	}
	defer closeFile(f)
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	var d descriptor
	if err != nil || json.Unmarshal(raw, &d) != nil || d.CRX != crx ||
		!validVersion(d.Version) || !bytes.Equal(raw, d.encode()) {
		return ""
	}
	return d.Version
}

func (p paths) browseID() string {
	parent, err := os.Lstat(filepath.Dir(p.browse))
	if err != nil || !parent.IsDir() {
		return ""
	}
	stat, ok := parent.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	uid, gid := int(stat.Uid), int(stat.Gid)
	name, ok := single(p.browse, uid, gid)
	id, jsonFile := strings.CutSuffix(name, ".json")
	if !ok || !jsonFile || !idPattern.MatchString(id) ||
		version(filepath.Join(p.browse, name), "/opt/lustret/browse.crx", uid, gid) == "" {
		return ""
	}
	return id
}

// Treat only a completely empty pair or a consistent previous release as
// replaceable. Each release has its own signing key. The controller
// authorizes upgrades and rollbacks independently of version ordering.
func (p paths) inspect(want release) (release, int) {
	browse := p.browseID()
	name, one := single(p.descriptors, p.uid, p.gid)
	pkg, two := single(p.packages, p.uid, p.gid)
	if browse == "" || want.id == browse || !one || !two {
		return release{}, failed
	}
	if name == "" && pkg == "" {
		return release{}, missing
	}
	id, jsonFile := strings.CutSuffix(name, ".json")
	digest, crxFile := strings.CutSuffix(pkg, ".crx")
	if !jsonFile || !crxFile || !idPattern.MatchString(id) || id == browse ||
		!digestPattern.MatchString(digest) {
		return release{}, failed
	}
	path := filepath.Join(p.packages, pkg)
	v := version(filepath.Join(p.descriptors, name), path, p.uid, p.gid)
	if v == "" {
		return release{}, failed
	}
	f, size, ok := regular(path, p.uid, p.gid, maxBytes)
	if !ok {
		return release{}, failed
	}
	defer closeFile(f)
	old := release{v, id, digest, size}
	if !old.verify(f, io.Discard) {
		return release{}, failed
	}
	if old == want {
		return old, 0
	}
	if v == want.version || id == want.id || digest == want.digest {
		return release{}, failed
	}
	return old, missing
}

// Stage on the destination filesystem. The previous pair stays intact
// until both files are complete and the new descriptor has been published.
func stage(path string, write func(io.Writer) bool) string {
	f, err := os.CreateTemp(filepath.Dir(path), ".pending-")
	if err != nil {
		return ""
	}
	ok := write(f) && f.Chmod(0o444) == nil && f.Sync() == nil
	if f.Close() != nil || !ok {
		_ = os.Remove(f.Name())
		return ""
	}
	return f.Name()
}

// Linking within the destination directory makes the absence check and
// publication one operation. A leftover second link fails the next probe.
func publish(tmp, path string) bool {
	return os.Link(tmp, path) == nil && os.Remove(tmp) == nil
}

func (p paths) install(old, want release, input io.Reader) bool {
	if old == want {
		return want.verify(input, io.Discard)
	}
	crx := p.packagePath(want)
	pkg := stage(crx, func(w io.Writer) bool { return want.verify(input, w) })
	if pkg == "" {
		return false
	}
	name := p.descriptorPath(want)
	metadata := stage(name, func(w io.Writer) bool {
		raw := descriptor{crx, want.version}.encode()
		n, err := w.Write(raw)
		return err == nil && n == len(raw) && n > 0
	})
	if metadata == "" || !publish(pkg, crx) {
		_ = os.Remove(pkg)
		if metadata != "" {
			_ = os.Remove(metadata)
		}
		return false
	}
	if !publish(metadata, name) {
		_ = os.Remove(metadata)
		_ = os.Remove(crx)
		return false
	}
	return old.id == "" || (os.Remove(p.descriptorPath(old)) == nil && os.Remove(p.packagePath(old)) == nil)
}

func run(p paths, args []string, input io.Reader) int {
	if len(args) != 5 || (args[0] != "check" && args[0] != "install") ||
		os.Getuid() != p.uid || os.Geteuid() != p.uid || os.Getgid() != p.gid || os.Getegid() != p.gid {
		return failed
	}
	size, err := strconv.ParseInt(args[4], 10, 64)
	want := release{args[1], args[2], args[3], size}
	if err != nil || strconv.FormatInt(size, 10) != args[4] || !want.valid() {
		return failed
	}
	lock, err := os.OpenFile(p.descriptors, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return failed
	}
	defer closeFile(lock)
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return failed
	}
	old, status := p.inspect(want)
	if args[0] == "check" || status == failed {
		return status
	}
	if input == nil || !p.install(old, want, input) {
		return failed
	}
	if _, status := p.inspect(want); status != 0 {
		return failed
	}
	return 0
}

func main() {
	os.Exit(run(paths{
		descriptors: "/usr/share/google-chrome/extensions",
		packages:    "/var/lib/lustret/pateat",
		browse:      "/opt/google/chrome/extensions",
		uid:         10002, gid: 10002,
	}, os.Args[1:], os.Stdin))
}
