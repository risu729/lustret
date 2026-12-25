package main

import (
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/bus"
)

func TestDisplayCommand(t *testing.T) {
	cmd := xvfb(t.Context()) // Inspect only. Never start the installed server in a test.
	args := []string{
		"/usr/bin/Xvfb", "-displayfd", "3", "-screen", "0", "1920x1080x24",
		"-nolisten", "tcp", "-noreset",
	}
	if cmd.Path != args[0] || !slices.Equal(cmd.Args, args) || cmd.Dir != "/home/guest" ||
		cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil {
		t.Fatal("unexpected display command, directory or standard streams")
	}
}

func TestSessionBusCommand(t *testing.T) {
	cmd := sessionBus(t.Context())
	args := []string{
		"/usr/bin/dbus-daemon", "--config-file=/opt/lustret/bus.conf", "--print-address=3",
		"--nofork", "--nopidfile",
	}
	if cmd.Path != args[0] || !slices.Equal(cmd.Args, args) || cmd.Dir != "/home/guest" ||
		cmd.Stdin != nil || cmd.Stdout != nil || cmd.Stderr != nil {
		t.Fatal("unexpected bus command, directory or standard streams")
	}
	line := "unix:path=/tmp/lustret-bus,guid=0123456789abcdef0123456789abcdef\n"
	if !busAddress.MatchString(line) || busAddress.MatchString("unix:path=/tmp/other"+line[len(bus.Address):]) {
		t.Fatal("unexpected bus address")
	}
}

func TestDisplay(t *testing.T) {
	t.Parallel()
	for script, want := range map[string]string{
		"echo 7 >&3; exec sleep 60":    "7",
		"echo ../7 >&3; exec sleep 60": "",
		"exec sleep 60":                "",
		"exit 1":                       "",
		"trap '' TERM; echo 7 >&3; while :; do sleep 1; done": "7",
	} {
		t.Run(script, func(t *testing.T) {
			t.Parallel()
			cmd := exec.CommandContext(t.Context(), "/bin/sh", "-c", script) //nolint:gosec // G204: the scripts are fixed above.
			d, name := openHelper(cmd, displayNumber, time.Second)
			if name != want || (d == nil) != (want == "") {
				t.Fatalf("got %q", name)
			}
			if d != nil {
				d.stop()
				d.stop()
			}
			if cmd.ProcessState == nil {
				t.Fatal("left the server running")
			}
		})
	}
}
