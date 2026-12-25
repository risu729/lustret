//! How the guest's programs start the browse CLI and relay.

use crate::share;

/// The relay and its client in one file.
pub const PROGRAM: &str = "/opt/lustret/browse";
/// Where the relay listens. Only the guest can reach it.
pub const ADDRESS: &str = "127.0.0.1:19988";
/// Holds the relay's token and pairings for one browser run. The supervisor
/// creates and deletes it. The next relay knows no old pairing.
pub const STATE: &str = "/tmp/lustret-browse";
/// Where browse lets every script write, whatever its file roots say.
pub const TEMPORARY: &str = "/tmp";

const IDENTITY: &str = "/opt/lustret/extension.id";

/// The ID that the image build derived from the extension's signing key.
#[must_use]
pub fn extension() -> Option<String> {
    let raw = std::fs::read_to_string(IDENTITY).ok()?;
    let id = raw.strip_suffix('\n').unwrap_or(&raw);
    is_extension(id).then(|| id.to_owned())
}

/// Chrome names an extension with 32 letters from a to p.
#[must_use]
pub fn is_extension(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| matches!(byte, b'a'..=b'p'))
}

/// Every variable for one browse process.
#[must_use]
pub fn environment(id: &str) -> Vec<(&'static str, String)> {
    [
        ("HOME", STATE),
        ("LANG", "C.UTF-8"),
        ("PATH", "/usr/bin:/bin"),
        ("OPENCODE_BROWSER_HOME", STATE),
        ("OPENCODE_BROWSER_STORE_ID", id),
        // Scripts attach files from here and save screenshots here.
        ("OPENCODE_BROWSER_FILE_ROOTS", share::ROOT),
        ("OPENCODE_BROWSER_AUTO_UPDATE", "off"),
        // A client must not replace a lost relay outside the supervisor.
        ("OPENCODE_BROWSER_AUTOSTART", "0"),
        // With paced input about half of the clicks in the trials never ended.
        ("OPENCODE_BROWSER_HUMAN_INPUT", "off"),
        // The runtime shows the owner the tab in which a script asked. Nobody
        // else looks at this window.
        ("OPENCODE_BROWSER_ALLOW_FOREGROUND", "1"),
    ]
    .map(|(name, value)| (name, value.to_owned()))
    .to_vec()
}
