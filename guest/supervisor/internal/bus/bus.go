// Package bus fixes where the guest's programs find their D-Bus session bus.
package bus

const (
	// Program is the bus. Its configuration names Address too.
	Program = "/usr/bin/dbus-daemon"
	Config  = "/opt/lustret/bus.conf"
	// Address is a socket of the guest's own user, who alone may connect.
	Address = "unix:path=/tmp/lustret-bus"
	// Variable is how Chrome and Selkies learn the address.
	Variable = "DBUS_SESSION_BUS_ADDRESS=" + Address
)
