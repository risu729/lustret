//! Where the guest's programs find their X server.

/// Chrome draws here, and Selkies shows it. Both start without hearing from
/// Xvfb, so the number is fixed.
pub const DISPLAY: &str = ":0";

/// A common desktop size.
pub const WIDTH: u32 = 1920;
pub const HEIGHT: u32 = 1080;

/// What a taskbar at the bottom would leave for windows. On a desktop a maximized
/// window ends there, and a page can read both sizes.
pub const FREE_HEIGHT: u32 = HEIGHT - 40;
