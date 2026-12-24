// Package view fixes where the supervisor lets the runtime watch and control a
// tab for the owner.
package view

import (
	"net"
	"regexp"
)

var id = regexp.MustCompile(`^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// Directory holds the socket of one view. The supervisor creates it for the
// guest's own user and deletes it afterwards. It is empty for an invalid ID.
func Directory(name string) string {
	if !id.MatchString(name) {
		return ""
	}
	return "/tmp/lustret-view-" + name
}

// Address is where the supervisor listens for that view.
func Address(directory string) *net.UnixAddr {
	return &net.UnixAddr{Name: directory + "/socket", Net: "unix"}
}
