// Package browse fixes how the guest's programs start the browse CLI and relay.
package browse

import (
	"os"
	"regexp"
	"strings"

	"github.com/risu729/lustret/guest/supervisor/internal/share"
)

const (
	// Program is the relay and its client in one file.
	Program = "/opt/lustret/browse"
	// Address is where the relay listens. Only the guest can reach it.
	Address = "127.0.0.1:19988"
	// State holds the relay's token and pairings for one browser run. The
	// supervisor creates and deletes it. The next relay knows no old pairing.
	State = "/tmp/lustret-browse"
	// Temporary is where browse lets every script write, whatever its file
	// roots say.
	Temporary = "/tmp"

	identity = "/opt/lustret/extension.id"
)

var extension = regexp.MustCompile("^[a-p]{32}$")

// Extension returns the ID that the image build derived from its signing key.
func Extension() string {
	raw, err := os.ReadFile(identity)
	id := strings.TrimSuffix(string(raw), "\n")
	if err != nil || !extension.MatchString(id) {
		return ""
	}
	return id
}

// Environment returns every variable for one browse process.
func Environment(id string) []string {
	return []string{
		"HOME=" + State, "LANG=C.UTF-8", "PATH=/usr/bin:/bin",
		"OPENCODE_BROWSER_HOME=" + State,
		"OPENCODE_BROWSER_STORE_ID=" + id,
		// Scripts attach files from here and save screenshots here.
		"OPENCODE_BROWSER_FILE_ROOTS=" + share.Root,
		"OPENCODE_BROWSER_AUTO_UPDATE=off",
		// A client must not replace a lost relay outside the supervisor.
		"OPENCODE_BROWSER_AUTOSTART=0",
		// With paced input about half of the clicks in the trials never ended.
		"OPENCODE_BROWSER_HUMAN_INPUT=off",
		// The runtime shows the owner the tab in which a script asked. Nobody else
		// looks at this window.
		"OPENCODE_BROWSER_ALLOW_FOREGROUND=1",
	}
}
