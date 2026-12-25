package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestChromeCommand(t *testing.T) {
	cmd := chrome(t.Context(), ":7") // Inspect only. Never start the installed browser in a test.
	args := []string{
		"/opt/google/chrome/chrome", "--no-first-run",
		"--no-default-browser-check", "--accept-lang=en-US,en,ja-JP,ja",
		"--deny-permission-prompts", "--silent-debugger-extension-api",
		"--remote-debugging-pipe",
		"--user-data-dir=/home/guest/profile",
		"--proxy-server=http://127.0.0.1:19989", "about:blank",
	}
	env := []string{
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/lustret-bus",
		"DISPLAY=:7", "HOME=/home/guest", "LANG=C.UTF-8", "PATH=/usr/bin:/bin", "TZ=Asia/Tokyo",
	}
	if cmd.Path != args[0] || !slices.Equal(cmd.Args, args) || cmd.Dir != "/home/guest" ||
		!slices.Equal(cmd.Env, env) || cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil {
		t.Fatal("unexpected Chrome command, environment or standard streams")
	}
}

// Run this test alone in a child with the same private descriptors as Chrome.
func TestPipeChild(t *testing.T) {
	mode := os.Getenv("LUSTRET_TEST_CHILD")
	if mode == "" {
		return
	}
	in := bufio.NewReader(os.NewFile(3, "commands"))
	out := os.NewFile(4, "replies")
	expect := func(want string) {
		t.Helper()
		if got, err := in.ReadString(0); err != nil || got != want+"\x00" {
			t.Fatal("unexpected pipe command")
		}
	}
	reply := func(frame string) {
		t.Helper()
		if _, err := io.WriteString(out, frame+"\x00"); err != nil {
			t.Fatal(err)
		}
	}
	expect(`{"id":1,"method":"Browser.getVersion"}`)
	version := `{"id":1,"result":{"product":"Chrome/1"}}`
	switch mode {
	case "malformed":
		version = "{"
	case "event":
		version = `{"method":"Synthetic.event"}`
	case "wrong-id":
		version = `{"id":2,"result":{"product":"Chrome/1"}}`
	case "wrong-version":
		version = `{"id":1,"result":{"product":"Chrome/2"}}`
	case "oversized":
		version = strings.Repeat(" ", frameLimit+64<<10) + version
	case "silent":
		_, _ = io.Copy(io.Discard, in)
		return
	}
	reply(version)
	// The test has no mount.
	expect(`{"id":2,"method":"Browser.setDownloadBehavior","params":{"behavior":"deny"}}`)
	if mode == "download-error" {
		reply(`{"id":2,"error":{"code":1}}`)
		return
	}
	reply(`{"id":2,"result":{}}`)
	if mode == "early-exit" {
		return
	}
	expect(`{"id":3,"method":"Browser.close"}`)
	switch mode {
	case "close-error":
		reply(`{"id":3,"error":{"code":1},"result":{}}`)
		return
	case "missing-close-reply":
		return
	case "left-lock":
		if err := os.Symlink("missing", "SingletonLock"); err != nil {
			t.Fatal(err)
		}
	}
	reply(`{"id":3,"result":{}}`)
	switch mode {
	case "nonzero":
		os.Exit(3)
	case "late-reply":
		time.Sleep(40 * time.Millisecond)
		reply(`{"id":4,"result":{}}`)
	case "still-running":
		_, _ = io.Copy(io.Discard, in)
	}
}

func privateDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "profile")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

// The child is waiting on fd 3 at this point. No sleeps or polling needed.
type onStarted func()

func (hook onStarted) Write(p []byte) (int, error) {
	if string(p) == "started\n" {
		hook()
	}
	return len(p), nil
}

// absent stands in for browse where only Chrome matters.
type absent struct{}

func (absent) connect(*browser, time.Time) bool { return true }
func (absent) gone() <-chan struct{}            { return nil }
func (absent) stop() bool                       { return true }
func (absent) clean() bool                      { return true }

func TestSupervise(t *testing.T) {
	previous := product
	product = "Chrome/1"
	t.Cleanup(func() { product = previous })
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const (
		id        = "0f8fad5b-d9cb-469f-a165-70867728950e"
		closeLine = "close " + id + "\n"
		started   = "started\n"
		closed    = started + "closed " + id + "\n"
	)
	for _, tc := range []struct{ mode, input, want string }{
		{"clean", closeLine, closed},
		{"unverified", closeLine, ""},
		{"download-error", closeLine, ""},
		{"already-locked", closeLine, ""},
		{"malformed", closeLine, ""},
		{"event", closeLine, ""},
		{"wrong-id", closeLine, ""},
		{"wrong-version", closeLine, ""},
		{"oversized", closeLine, ""},
		{"silent", closeLine, ""},
		{"early-exit", "", started},
		{"interrupted", "", started},
		{"close-error", closeLine, started},
		{"missing-close-reply", closeLine, started},
		{"nonzero", closeLine, started},
		{"late-reply", closeLine, started},
		{"held-pipe", closeLine, started},
		{"still-running", closeLine, started},
		{"left-lock", closeLine, started},
		{"lost-input", "", started},
		{"truncated-input", closeLine[:len(closeLine)-1], started},
		{"unnamed-input", "close\n", started},
		{"unknown-input", strings.Replace(closeLine, "close", "other", 1), started},
		{"unterminated-input", closeLine[:len(closeLine)-1] + "0", started},
		{"unsafe-input", strings.Replace(closeLine, "-", "\n", 1), started},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			childCtx, interrupt := context.WithCancel(ctx)
			defer interrupt()
			cmd := exec.CommandContext(childCtx, exe, "-test.run=^TestPipeChild$")
			cmd.Env = []string{"LUSTRET_TEST_CHILD=" + tc.mode}
			cmd.Dir = privateDir(t)
			var input io.Reader = strings.NewReader(tc.input)
			switch tc.mode {
			case "unverified":
				product = ""
				t.Cleanup(func() { product = "Chrome/1" })
			case "already-locked":
				if err := os.WriteFile(filepath.Join(cmd.Dir, "SingletonLock"), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			case "early-exit", "interrupted":
				// Keep stdin open so the child exit must wake the supervisor.
				r, w := io.Pipe()
				defer func() { _ = r.Close() }()
				context.AfterFunc(ctx, func() { _ = w.Close() })
				input = r
			}
			var output strings.Builder
			report := io.MultiWriter(&output, onStarted(func() {
				switch tc.mode {
				case "interrupted":
					interrupt()
				case "held-pipe":
					// Keep the synthetic child's reply pipe open after its clean
					// exit without spawning an orphan or writing a second frame.
					path := fmt.Sprintf("/proc/%d/fd/4", cmd.Process.Pid)
					held, err := os.OpenFile(filepath.Clean(path), os.O_WRONLY, 0)
					if err != nil {
						t.Fatal(err)
					}
					context.AfterFunc(ctx, func() { _ = held.Close() })
				}
			}))
			ok := supervise(cmd, cmd.Dir, absent{}, input, report, time.Second)
			if ok != (tc.want == closed) || output.String() != tc.want {
				t.Fatalf("supervise returned %t with %q, expected %q", ok, output.String(), tc.want)
			}
			if tc.mode == "unverified" || tc.mode == "already-locked" {
				if cmd.Process != nil {
					t.Fatal("launched child despite failed preflight")
				}
				return
			}
			if ctx.Err() != nil || cmd.ProcessState == nil {
				t.Fatal("child was not reaped within the test deadline")
			}
			if tc.mode == "interrupted" {
				if !errors.Is(childCtx.Err(), context.Canceled) || cmd.ProcessState.Success() {
					t.Fatal("context cancellation did not terminate the child")
				}
				return
			}
			if tc.mode == "nonzero" && cmd.ProcessState.ExitCode() != 3 {
				t.Fatal("expected the synthetic close failure")
			}
			cleanExit := tc.input != closeLine || tc.mode == "late-reply" || tc.mode == "left-lock" || tc.mode == "held-pipe"
			if cleanExit && !cmd.ProcessState.Success() {
				t.Fatal("expected the child to exit cleanly")
			}
			if tc.mode == "left-lock" {
				if _, err := os.Lstat(filepath.Join(cmd.Dir, "SingletonLock")); err != nil {
					t.Fatal("the dangling lock must remain in place")
				}
			}
		})
	}
}

func TestAttended(t *testing.T) {
	for text, want := range map[string]bool{"open\nrest": true, "open": false, "": false, "close\n": false} {
		var output strings.Builder
		input := bufio.NewReader(strings.NewReader(text))
		if got := attended(t.Context(), input, &output); got != want || output.String() != "screen\n" {
			t.Errorf("attended(%q) is %t after %q", text, got, output.String())
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	input, lost := io.Pipe()
	defer func() { _ = lost.Close() }()
	if attended(ctx, bufio.NewReader(input), io.Discard) {
		t.Error("went on after an interruption")
	}
}

func TestUnlocked(t *testing.T) {
	dir := privateDir(t)
	link := filepath.Join(t.TempDir(), "profile")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	if !unlocked(dir) || unlocked(link) || unlocked(filepath.Join(dir, "missing")) {
		t.Fatal("expected only a real private profile directory")
	}
	if err := os.Chmod(dir, 0o750); err != nil { //nolint:gosec // Deliberately test rejection of a group-accessible empty fixture.
		t.Fatal(err)
	}
	if unlocked(dir) {
		t.Fatal("accepted a group-accessible profile")
	}
	for _, name := range []string{"SingletonLock", "SingletonCookie", "SingletonSocket", "DevToolsActivePort"} {
		path := privateDir(t)
		lock := filepath.Join(path, name)
		if err := os.Symlink("missing", lock); err != nil {
			t.Fatal(err)
		}
		if unlocked(path) {
			t.Errorf("ignored dangling %s", name)
		}
		if _, err := os.Lstat(lock); err != nil {
			t.Errorf("removed %s", name)
		}
	}
}
