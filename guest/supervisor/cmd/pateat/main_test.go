package main

import (
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
)

const (
	testBrowseID     = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testBrowseRecord = `{"external_crx":"/opt/lustret/browse.crx","external_version":"1.2.3"}` + "\n"
)

// Synthetic bytes stand in for a release already verified by the publisher checks.
type sampleRelease struct{ version, id, data string }

func samples() (sampleRelease, sampleRelease) {
	return sampleRelease{"0.1.0", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "first\x00release"},
		sampleRelease{"2.0.0", "pppppppppppppppppppppppppppppppp", "second\xffrelease"}
}

func (r sampleRelease) digest() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(r.data)))
}

func (r sampleRelease) args(mode string) []string {
	return []string{mode, r.version, r.id, r.digest(), strconv.Itoa(len(r.data))}
}

func fixtureFile(t *testing.T, name, data string) {
	t.Helper()
	if err := os.WriteFile(name, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(name, 0o444); err != nil { //nolint:gosec // Match read-only Chrome files under a private test root.
		t.Fatal(err)
	}
}

func testPaths(t *testing.T) paths {
	t.Helper()
	root := t.TempDir()
	p := paths{
		descriptors: filepath.Join(root, "extensions"),
		packages:    filepath.Join(root, "pateat"),
		browse:      filepath.Join(root, "browse"),
		uid:         os.Getuid(),
		gid:         os.Getgid(),
	}
	for _, name := range []string{p.descriptors, p.packages, p.browse} {
		if err := os.Mkdir(name, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(name, 0o755); err != nil { //nolint:gosec // Match the guest directories under a private test root.
			t.Fatal(err)
		}
	}
	fixtureFile(t, filepath.Join(p.browse, testBrowseID+".json"), testBrowseRecord)
	return p
}

type fileState struct {
	mode fs.FileMode
	data string
}

func snapshot(t *testing.T, p paths) map[string]fileState {
	t.Helper()
	files := make(map[string]fileState)
	for _, dir := range []string{p.browse, p.descriptors, p.packages} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			name := filepath.Join(dir, entry.Name())
			info, err := entry.Info()
			if err != nil {
				t.Fatal(err)
			}
			item := fileState{mode: info.Mode()}
			if item.mode.IsRegular() {
				data, err := os.ReadFile(filepath.Clean(name))
				if err != nil {
					t.Fatal(err)
				}
				item.data = string(data)
			} else if item.mode&os.ModeSymlink != 0 {
				item.data, err = os.Readlink(name)
				if err != nil {
					t.Fatal(err)
				}
			}
			files[name] = item
		}
	}
	return files
}

func checkStatus(t *testing.T, p paths, r sampleRelease, want int) {
	t.Helper()
	before := snapshot(t, p)
	input := strings.NewReader("unused")
	if got := run(p, r.args("check"), input); got != want {
		t.Fatalf("check returned %d, want %d", got, want)
	}
	if input.Len() != len("unused") || !maps.Equal(before, snapshot(t, p)) {
		t.Fatal("check consumed the stream or changed local files")
	}
}

func installSample(t *testing.T, p paths, r sampleRelease, input io.Reader) {
	t.Helper()
	if got := run(p, r.args("install"), input); got != 0 {
		t.Fatalf("install returned %d", got)
	}
	crx := filepath.Join(p.packages, r.digest()+".crx")
	want := map[string]fileState{
		filepath.Join(p.browse, testBrowseID+".json"): {0o444, testBrowseRecord},
		crx: {0o444, r.data},
		filepath.Join(p.descriptors, r.id+".json"): {0o444, fmt.Sprintf(`{"external_crx":%q,"external_version":%q}`+"\n", crx, r.version)},
	}
	if !maps.Equal(want, snapshot(t, p)) {
		t.Fatal("unexpected descriptor, package, permissions or leftover files")
	}
}

func reject(t *testing.T, p paths, args []string, input io.Reader) {
	t.Helper()
	before := snapshot(t, p)
	if got := run(p, args, input); got == 0 || got == 3 {
		t.Fatalf("rejected operation returned reserved status %d", got)
	}
	if !maps.Equal(before, snapshot(t, p)) {
		t.Fatal("failure changed existing files or left staged files")
	}
}

func TestInstallUpdateAndRollback(t *testing.T) {
	p := testPaths(t)
	first, next := samples()
	for _, r := range []sampleRelease{first, next, first} {
		checkStatus(t, p, r, 3)
		installSample(t, p, r, iotest.OneByteReader(strings.NewReader(r.data)))
		checkStatus(t, p, r, 0)
		installSample(t, p, r, iotest.DataErrReader(strings.NewReader(r.data)))
	}
}

func TestSizeAndVersionLimits(t *testing.T) {
	first, next := samples()
	first.version, first.data = "0.0.1", "\x00"
	next.version, next.data = "65535.65535.65535", strings.Repeat("x", 25<<20)
	for _, r := range []sampleRelease{first, next} {
		t.Run(r.version, func(t *testing.T) {
			p := testPaths(t)
			installSample(t, p, r, strings.NewReader(r.data))
			checkStatus(t, p, r, 0)
		})
	}
}

func TestFailedTransferPreservesRelease(t *testing.T) {
	first, next := samples()
	for _, tc := range []struct {
		name   string
		target sampleRelease
		input  io.Reader
	}{
		{"absent", next, nil},
		{"empty", next, strings.NewReader("")},
		{"truncated", next, strings.NewReader(next.data[:len(next.data)-1])},
		{"extra-byte", next, strings.NewReader(next.data + "x")},
		{"wrong-hash", next, strings.NewReader(strings.Repeat("x", len(next.data)))},
		{"interrupted", next, io.MultiReader(strings.NewReader(next.data[:3]), iotest.ErrReader(io.ErrUnexpectedEOF))},
		{"error-after-final-byte", next, io.MultiReader(strings.NewReader(next.data), iotest.ErrReader(io.ErrUnexpectedEOF))},
		{"already-installed", first, strings.NewReader(first.data + "x")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := testPaths(t)
			installSample(t, p, first, strings.NewReader(first.data))
			reject(t, p, tc.target.args("install"), tc.input)
			checkStatus(t, p, first, 0)
		})
	}
}

func TestInvalidArguments(t *testing.T) {
	first, next := samples()
	for _, tc := range []struct {
		name  string
		index int
		bad   string
	}{
		{"no-version", 1, ""},
		{"version-components", 1, "1.2"},
		{"version-zero", 1, "0.0.0"},
		{"version-leading-zero", 1, "1.00.0"},
		{"version-overflow", 1, "1.2.65536"},
		{"version-sign", 1, "+1.2.3"},
		{"version-tag", 1, "v1.2.3"},
		{"short-id", 2, next.id[1:]},
		{"bad-id", 2, "q" + next.id[1:]},
		{"upper-id", 2, strings.ToUpper(next.id)},
		{"browse-id", 2, testBrowseID},
		{"short-digest", 3, next.digest()[1:]},
		{"non-hex-digest", 3, "x" + next.digest()[1:]},
		{"upper-digest", 3, strings.ToUpper(next.digest())},
		{"empty", 4, "0"},
		{"oversized", 4, strconv.Itoa((25 << 20) + 1)},
		{"overflow", 4, "18446744073709551616"},
		{"noncanonical-size", 4, "0" + strconv.Itoa(len(next.data))},
		{"signed-size", 4, "+1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := testPaths(t)
			for _, mode := range []string{"check", "install"} {
				args := next.args(mode)
				args[tc.index] = tc.bad
				reject(t, p, args, strings.NewReader(next.data))
			}
		})
	}
	p := testPaths(t)
	for _, bad := range [][]string{nil, first.args("install")[:4], append(first.args("check"), "extra"), first.args("remove")} {
		reject(t, p, bad, strings.NewReader(first.data))
	}
}

func TestConflictingRelease(t *testing.T) {
	first, next := samples()
	t.Run("different-size-only", func(t *testing.T) {
		p := testPaths(t)
		installSample(t, p, first, strings.NewReader(first.data))
		for _, mode := range []string{"check", "install"} {
			args := first.args(mode)
			args[4] = strconv.Itoa(len(first.data) - 1)
			reject(t, p, args, strings.NewReader(first.data))
		}
	})
	for _, tc := range []struct {
		name   string
		target sampleRelease
	}{
		{"same-version", sampleRelease{first.version, next.id, next.data}},
		{"same-id", sampleRelease{next.version, first.id, next.data}},
		{"same-digest", sampleRelease{next.version, next.id, first.data}},
		{"different-id-only", sampleRelease{first.version, next.id, first.data}},
		{"different-digest-only", sampleRelease{first.version, first.id, strings.Repeat("x", len(first.data))}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := testPaths(t)
			installSample(t, p, first, strings.NewReader(first.data))
			for _, mode := range []string{"check", "install"} {
				reject(t, p, tc.target.args(mode), strings.NewReader(tc.target.data))
			}
		})
	}
}

func TestRejectInconsistentLocalState(t *testing.T) {
	first, next := samples()
	for _, name := range []string{
		"missing-crx", "missing-descriptor", "modified-crx", "malformed-descriptor", "wrong-path",
		"writable-crx", "writable-descriptor", "extra-crx", "extra-extension", "extra-browse",
		"missing-browse", "symlink", "hardlink", "wrong-owner", "wrong-group",
		"browse-collision", "unknown-key", "directory-mode", "busy",
	} {
		t.Run(name, func(t *testing.T) {
			p := testPaths(t)
			installSample(t, p, first, strings.NewReader(first.data))
			desc := filepath.Join(p.descriptors, first.id+".json")
			crx := filepath.Join(p.packages, first.digest()+".crx")
			browse := filepath.Join(p.browse, testBrowseID+".json")
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			switch name {
			case "missing-crx":
				must(os.Remove(crx))
			case "missing-descriptor":
				must(os.Remove(desc))
			case "modified-crx":
				must(os.Remove(crx))
				fixtureFile(t, crx, strings.Repeat("x", len(first.data)))
			case "malformed-descriptor":
				must(os.Remove(desc))
				fixtureFile(t, desc, "{")
			case "wrong-path":
				must(os.Remove(desc))
				fixtureFile(t, desc, testBrowseRecord)
			case "writable-crx":
				must(os.Chmod(crx, 0o600))
			case "writable-descriptor":
				must(os.Chmod(desc, 0o600))
			case "extra-crx":
				fixtureFile(t, filepath.Join(p.packages, next.digest()+".crx"), next.data)
			case "extra-extension":
				fixtureFile(t, filepath.Join(p.descriptors, next.id+".json"), testBrowseRecord)
			case "extra-browse":
				fixtureFile(t, filepath.Join(p.browse, next.id+".json"), testBrowseRecord)
			case "missing-browse":
				must(os.Remove(browse))
			case "symlink":
				must(os.Remove(crx))
				other := filepath.Join(t.TempDir(), "other.crx")
				fixtureFile(t, other, first.data)
				must(os.Symlink(other, crx))
			case "hardlink":
				must(os.Link(crx, filepath.Join(t.TempDir(), "other.crx")))
			case "wrong-owner":
				p.uid++
			case "wrong-group":
				p.gid++
			case "browse-collision":
				must(os.Rename(desc, filepath.Join(p.descriptors, testBrowseID+".json")))
			case "unknown-key":
				must(os.Remove(desc))
				fixtureFile(t, desc, fmt.Sprintf(`{"external_crx":%q,"external_version":%q,"extra":true}`+"\n", crx, first.version))
			case "directory-mode":
				must(os.Chmod(p.packages, 0o700)) //nolint:gosec // A private directory denies Chrome traversal but remains accessible to the test.
			case "busy":
				dir, err := os.Open(filepath.Clean(p.descriptors))
				must(err)
				t.Cleanup(func() { must(dir.Close()) })
				must(syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB))
			}
			for _, r := range []sampleRelease{first, next} {
				for _, mode := range []string{"check", "install"} {
					reject(t, p, r.args(mode), strings.NewReader(r.data))
				}
			}
		})
	}
}

// Simulate a destination occupied between the initial check and publication.
type beforeEOF func()

func (f beforeEOF) Read([]byte) (int, error) {
	f()
	return 0, io.EOF
}

func TestPublicationConflictKeepsOldRelease(t *testing.T) {
	first, next := samples()
	for _, kind := range []string{"package", "descriptor", "descriptor-directory"} {
		t.Run(kind, func(t *testing.T) {
			p := testPaths(t)
			installSample(t, p, first, strings.NewReader(first.data))
			before := snapshot(t, p)
			name := filepath.Join(p.descriptors, next.id+".json")
			if kind == "package" {
				name = filepath.Join(p.packages, next.digest()+".crx")
			}
			occupy := beforeEOF(func() {
				if kind == "descriptor-directory" {
					if err := os.Mkdir(name, 0o700); err != nil {
						t.Fatal(err)
					}
					before[name] = fileState{mode: os.ModeDir | 0o700}
				} else {
					fixtureFile(t, name, "reserved")
					before[name] = fileState{0o444, "reserved"}
				}
			})
			input := io.MultiReader(strings.NewReader(next.data), occupy)
			if got := run(p, next.args("install"), input); got == 0 || got == 3 || !maps.Equal(before, snapshot(t, p)) {
				t.Fatal("publication conflict replaced a file or left a partial release")
			}
			if err := os.Remove(name); err != nil {
				t.Fatal(err)
			}
			checkStatus(t, p, first, 0)
		})
	}
}

// The CLI checks the caller first. Exercise file and directory ownership
// independently by varying the expected IDs against the same local fixture.
func TestStoredOwners(t *testing.T) {
	p := testPaths(t)
	name := testBrowseID + ".json"
	for _, tc := range []struct {
		name     string
		uid, gid int
		want     bool
	}{
		{"matching", p.uid, p.gid, true},
		{"other-user", p.uid + 1, p.gid, false},
		{"other-group", p.uid, p.gid + 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := single(p.browse, tc.uid, tc.gid)
			if ok != tc.want || (ok && got != name) {
				t.Error("unexpected descriptor directory ownership result")
			}
			f, size, ok := regular(filepath.Join(p.browse, name), tc.uid, tc.gid, 1024)
			if f != nil {
				if err := f.Close(); err != nil {
					t.Fatal(err)
				}
			}
			if ok != tc.want || (f != nil) != tc.want || (ok && size != int64(len(testBrowseRecord))) {
				t.Error("unexpected descriptor file ownership result")
			}
		})
	}
}
