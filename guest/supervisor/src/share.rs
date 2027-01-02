//! Where the guest finds the files of its task.

/// Scripts attach files from here and save screenshots here.
pub const ROOT: &str = "/files";
/// The runtime keeps what the guest writes here.
pub const OUTPUT: &str = "/files/out";
