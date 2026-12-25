package main

import (
	"bufio"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The browse program of these tests. The page that Chrome opens lets pair end.
const script = `#!/bin/sh
test "$HOME" = "$STATE" && test "$(pwd)" = "$STATE" || exit 9
case "$1:$MODE" in
serve:dies) exit 0 ;;
serve:*) exec sleep 30 ;;
pair:silent) exit 0 ;;
pair:refused) echo "Pairing code: AB-12"; exit 3 ;;
pair:*) echo "Pairing code: AB-12" ;;
esac
`

// Answer like Chrome's private pipe, without any browser.
func chromePipe(t *testing.T, id string, seen *[]string) *browser {
	t.Helper()
	commandRead, commandWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	replyRead, replyWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer func() { _ = replyWrite.Close() }()
		in := bufio.NewReader(commandRead)
		for {
			command, err := in.ReadString(0)
			if err != nil {
				return
			}
			*seen = append(*seen, strings.TrimSuffix(command, "\x00"))
			number, _, _ := strings.Cut(strings.TrimPrefix(command, `{"id":`), ",")
			result := "{}"
			if strings.Contains(command, "getTargets") {
				result = `{"targetInfos":[{"targetId":"W","type":"service_worker","url":"chrome-extension://` + id +
					`/background.js"},{"targetId":"P","type":"page","url":"chrome-extension://` + id +
					`/welcome.html"},{"targetId":"B","type":"page","url":"about:blank"}]}`
			}
			if strings.Contains(command, "getWindowForTarget") {
				result = `{"windowId":7,"bounds":{}}`
			}
			if _, err := replyWrite.WriteString(`{"id":` + number + `,"result":` + result + "}\x00"); err != nil {
				return
			}
		}
	}()
	b := &browser{command: commandWrite, reply: replyRead, frames: bufio.NewReaderSize(replyRead, 64<<10)}
	t.Cleanup(func() {
		release(commandWrite)
		release(replyRead)
	})
	return b
}

func TestRelay(t *testing.T) {
	const id = "abcdefghijklmnopabcdefghijklmnop"
	for _, tc := range []struct {
		mode string
		ok   bool
	}{{"pairs", true}, {"silent", false}, {"refused", false}, {"dies", true}, {"deaf", false}, {"stale", false}, {"unknown", false}} {
		t.Run(tc.mode, func(t *testing.T) {
			dir := t.TempDir()
			state := filepath.Join(dir, "state")
			program := filepath.Join(dir, "browse")
			if err := os.WriteFile(program, []byte(script), 0o700); err != nil { //nolint:gosec // The test must execute it.
				t.Fatal(err)
			}
			listener, err := net.Listen("tcp", "127.0.0.1:0") //nolint:noctx // Closed by the test.
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = listener.Close() }()
			r := &relay{
				program: program, address: listener.Addr().String(), state: state, id: id,
				env:    []string{"PATH=/usr/bin:/bin", "HOME=" + state, "STATE=" + state, "MODE=" + tc.mode},
				exited: make(chan struct{}),
			}
			switch tc.mode {
			case "deaf":
				_ = listener.Close()
			case "stale":
				if err := os.Mkdir(state, 0o700); err != nil {
					t.Fatal(err)
				}
			case "unknown":
				r.id = ""
			}
			var seen []string
			b := chromePipe(t, id, &seen)
			if ok := r.connect(b, time.Now().Add(time.Second)); ok != tc.ok {
				t.Fatalf("connect returned %t", ok)
			}
			if tc.mode == "dies" {
				select {
				case <-r.gone():
				case <-time.After(time.Second):
					t.Fatal("did not report the lost relay")
				}
			}
			if tc.mode == "pairs" {
				want := []string{
					`{"id":2,"method":"Target.createTarget","params":{"url":"chrome-extension://` + id + `/welcome.html#code=AB12"}}`,
					`{"id":3,"method":"Target.getTargets"}`,
					`{"id":4,"method":"Target.closeTarget","params":{"targetId":"P"}}`,
					`{"id":5,"method":"Target.getTargets"}`,
					`{"id":6,"method":"Browser.getWindowForTarget","params":{"targetId":"B"}}`,
					`{"id":7,"method":"Browser.setWindowBounds","params":{"bounds":{"height":1080,"left":0,"top":0,"width":1920},"windowId":7}}`,
				}
				if strings.Join(seen[1:], "\n") != strings.Join(want, "\n") {
					t.Fatalf("unexpected commands %q", seen)
				}
			}
			for range 2 {
				if !r.stop() {
					t.Fatal("stop failed")
				}
			}
			if _, err := os.Lstat(state); err == nil {
				t.Fatal("kept the state of the relay")
			}
			if r.child != nil && r.child.ProcessState == nil {
				t.Fatal("kept the relay")
			}
		})
	}
}

// A profile is only worth saving after both programs ended as asked.
type unstoppable struct{ absent }

func (unstoppable) stop() bool { return false }

// The next task must not find what a script left.
type dirty struct{ absent }

func (dirty) clean() bool { return false }

type lost struct{ absent }

func (lost) gone() <-chan struct{} {
	done := make(chan struct{})
	close(done)
	return done
}

func TestDriverFailure(t *testing.T) {
	previous := product
	product = "Chrome/1"
	t.Cleanup(func() { product = previous })
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for name, driver := range map[string]companion{
		"unstoppable": unstoppable{}, "dirty": dirty{}, "lost": lost{},
	} {
		t.Run(name, func(t *testing.T) {
			cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestPipeChild$")
			cmd.Env = []string{"LUSTRET_TEST_CHILD=clean"}
			cmd.Dir = privateDir(t)
			input, writer, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer release(input)
			defer release(writer)
			if name != "lost" {
				if _, err := writer.WriteString("close 0f8fad5b-d9cb-469f-a165-70867728950e\n"); err != nil {
					t.Fatal(err)
				}
			}
			var output strings.Builder
			if supervise(cmd, cmd.Dir, driver, input, &output, time.Second) || output.String() != "started\n" {
				t.Fatalf("confirmed a close with %q", output.String())
			}
			if !cmd.ProcessState.Success() {
				t.Fatal("did not close Chrome")
			}
		})
	}
}

func TestClean(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "kept")
	scratch := t.TempDir()
	if err := errors.Join(
		os.WriteFile(outside, nil, 0o600),
		os.MkdirAll(filepath.Join(scratch, "left", "deep"), 0o700),
		os.WriteFile(filepath.Join(scratch, "left", "deep", "file"), nil, 0o600),
		os.WriteFile(filepath.Join(scratch, ".hidden"), nil, 0o600),
		os.Symlink(outside, filepath.Join(scratch, "link")),
		os.Symlink(filepath.Dir(outside), filepath.Join(scratch, "folder")),
	); err != nil {
		t.Fatal(err)
	}
	r := &relay{scratch: scratch}
	if !r.clean() {
		t.Fatal("clean failed")
	}
	if entries, err := os.ReadDir(scratch); err != nil || len(entries) != 0 {
		t.Fatalf("left %v, %v", entries, err)
	}
	if _, err := os.Lstat(outside); err != nil {
		t.Fatal("followed a link")
	}
	r.scratch = filepath.Join(scratch, "missing")
	if r.clean() {
		t.Fatal("confirmed a folder that it could not read")
	}
}
