// Command role verifies the privileges left by setpriv before replacing
// itself with one of the guest's fixed programs.
package main

import (
	"bytes"
	"io"
	"os"
	"regexp"
	"strings"
	"syscall"

	"github.com/risu729/lustret/guest/supervisor/internal/browse"
	"github.com/risu729/lustret/guest/supervisor/internal/receipt"
	"github.com/risu729/lustret/guest/supervisor/internal/view"
)

const (
	guest          = "10001"
	installer      = "10002"
	maxStatus      = 64 << 10
	supervisorPath = "/opt/lustret/supervisor"
	pateatPath     = "/opt/lustret/pateat"
	filesPath      = "/opt/lustret/files"
	viewPath       = "/opt/lustret/view"
	deskPath       = "/opt/lustret/selkies"
)

var (
	statusValue = regexp.MustCompile("^[0-9 \t]*$")
	password    = regexp.MustCompile("^[0-9a-f]{64}$")
)

// Selkies shows the whole screen of the supervisor's X server. Sites in Chrome
// may reach its port, so it needs a password that only the runtime knows.
var desk = []string{
	deskPath, "--public", "--port", "8082",
	// The screen keeps the size that sites have seen.
	"--manual-width", "1920", "--manual-height", "1080", "--framerate", "10,8-30",
	"--use-cpu", "true", "--audio-enabled", "false", "--microphone-enabled", "false",
	"--webcam-enabled", "false", "--gamepad-enabled", "false", "--file-transfers", "none",
	"--printing-enabled", "false", "--enable-sharing", "false",
}

func command(args []string) (program, id string) {
	if len(args) == 1 && args[0] == "supervisor" {
		return supervisorPath, guest
	}
	if len(args) == 1 && args[0] == "browse" {
		return browse.Program, guest
	}
	if len(args) == 1 && args[0] == "files" {
		return filesPath, guest
	}
	if len(args) == 2 && args[0] == "view" && view.Directory(args[1]) != "" {
		return viewPath, guest
	}
	if len(args) == 2 && args[0] == "desk" && password.MatchString(args[1]) {
		return deskPath, guest
	}
	if len(args) == 0 || args[0] != "pateat" || receipt.Size(args[1:]) == 0 {
		return "", ""
	}
	return pateatPath, installer
}

// Linux reports real, effective, saved and filesystem IDs, and each
// capability mask as a 64-bit hexadecimal value. Require each field once.
func validStatus(raw []byte, id string) bool {
	if (id != guest && id != installer) || len(raw) == 0 || len(raw) > maxStatus ||
		raw[len(raw)-1] != '\n' || bytes.ContainsAny(raw, "\x00\r") {
		return false
	}
	ids := strings.Join([]string{id, id, id, id}, " ")
	const zero = "0000000000000000"
	required := map[string]string{
		"Uid": ids, "Gid": ids, "Groups": "", "NoNewPrivs": "1",
		"CapInh": zero, "CapPrm": zero, "CapEff": zero, "CapBnd": zero, "CapAmb": zero,
	}
	seen := make(map[string]bool)
	for line := range strings.SplitSeq(string(raw[:len(raw)-1]), "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok || key == "" || strings.TrimSpace(key) != key {
			return false
		}
		if want, needed := required[key]; needed {
			if seen[key] || !statusValue.MatchString(value) || strings.Join(strings.Fields(value), " ") != want {
				return false
			}
			seen[key] = true
		}
	}
	return len(seen) == len(required)
}

func admitted(id string) bool {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxStatus+1))
	return f.Close() == nil && err == nil && validStatus(raw, id)
}

func launch(args []string) {
	program, id := command(args)
	if program == "" || !admitted(id) {
		return
	}
	env := []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	switch program {
	case supervisorPath, filesPath:
		_ = syscall.Exec(program, []string{program}, env) //nolint:gosec // G204: one of two fixed programs.
	case viewPath:
		_ = syscall.Exec(viewPath, []string{viewPath, args[1]}, env) //nolint:gosec // G204, G702: a fixed program. command validates the argument.
	case deskPath:
		// The build checks that the supervisor's screen gets this number.
		env = append(env, "DISPLAY=:0", "HOME=/tmp", "XDG_RUNTIME_DIR=/tmp",
			"SELKIES_BASIC_AUTH_USER=lustret", "SELKIES_BASIC_AUTH_PASSWORD="+args[1])
		_ = syscall.Exec(deskPath, desk, env) //nolint:gosec // G204: a fixed program with fixed arguments. command validates the password.
	case browse.Program:
		// The relay belongs to the supervisor. This process only talks to it.
		id := browse.Extension()
		if _, err := os.Stat(browse.State); err != nil || id == "" {
			return
		}
		argv := []string{browse.Program, "mcp", "--tools", "execute"}
		_ = syscall.Exec(browse.Program, argv, browse.Environment(id)) //nolint:gosec // G204: a fixed program. Extension accepts only a store ID.
	case pateatPath:
		argv := []string{pateatPath, args[1], args[2], args[3], args[4], args[5]}
		_ = syscall.Exec(pateatPath, argv, env) //nolint:gosec // G204, G702: command validates each argument for this fixed executable without a shell.
	}
}

func main() {
	if len(os.Args) > 1 {
		launch(os.Args[1:])
	}
	// A successful exec never returns.
	os.Exit(2)
}
