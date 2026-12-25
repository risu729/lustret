//! Where the guest's programs find their D-Bus session bus.

/// Its configuration names the address too.
pub const PROGRAM: &str = "/usr/bin/dbus-daemon";
pub const CONFIG: &str = "/opt/lustret/bus.conf";
/// A socket of the guest's own user, who alone may connect.
pub const ADDRESS: &str = "unix:path=/tmp/lustret-bus";
/// Chrome and Selkies learn the address from this variable.
pub const VARIABLE: &str = "DBUS_SESSION_BUS_ADDRESS";
