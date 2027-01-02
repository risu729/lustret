//! Where the guest's programs find their X server.

/// Chrome draws here, and Selkies shows it. Both start without hearing from
/// Xvfb, so the number is fixed.
pub const DISPLAY: &str = ":0";
