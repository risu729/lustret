//! Where the guest's programs find their D-Bus session bus.

/// Its configuration names the address too.
pub const PROGRAM: &str = "/usr/bin/dbus-daemon";
pub const CONFIG: &str = "/opt/lustret/bus.conf";
/// Only the guest's own user can enter it. The supervisor creates it, so that no
/// other user can be there first.
pub const DIRECTORY: &str = "/tmp/lustret-bus";
pub const ADDRESS: &str = "unix:path=/tmp/lustret-bus/socket";
/// Chrome and Selkies learn the address from this variable.
pub const VARIABLE: &str = "DBUS_SESSION_BUS_ADDRESS";
