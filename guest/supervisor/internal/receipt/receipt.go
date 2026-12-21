// Package receipt checks the fixed installer protocol in the launcher
// and the installer. A valid receipt still needs an authorized publisher.
package receipt

import (
	"regexp"
	"strconv"
	"strings"
)

const Limit = 25 << 20

var (
	idPattern     = regexp.MustCompile("^[a-p]{32}$")
	digestPattern = regexp.MustCompile("^[0-9a-f]{64}$")
)

func ID(s string) bool     { return idPattern.MatchString(s) }
func Digest(s string) bool { return digestPattern.MatchString(s) }

func Version(s string) bool {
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

// Size returns the byte count expected from the sender.
// Zero indicates invalid arguments, including an unknown operation.
func Size(args []string) int64 {
	if len(args) != 5 || (args[0] != "check" && args[0] != "install") ||
		!Version(args[1]) || !ID(args[2]) || !Digest(args[3]) {
		return 0
	}
	n, err := strconv.ParseInt(args[4], 10, 64)
	if err != nil || n < 1 || n > Limit || strconv.FormatInt(n, 10) != args[4] {
		return 0
	}
	return n
}
