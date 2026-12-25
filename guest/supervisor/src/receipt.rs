//! The fixed installer protocol, for the launcher and the installer. A valid
//! receipt still needs an authorized publisher.

pub use crate::browse::is_extension as is_id;

pub const LIMIT: u64 = 25 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Check,
    Install,
}

/// One managed release.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    pub id: String,
    pub digest: String,
    pub size: u64,
}

#[must_use]
pub fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Chrome's version numbers with three parts, written in the only usual way.
#[must_use]
pub fn is_version(text: &str) -> bool {
    text != "0.0.0"
        && text.split('.').count() == 3
        && text.split('.').all(|part| {
            part.parse::<u16>()
                .is_ok_and(|number| number.to_string() == part)
        })
}

/// The operation, version, extension ID, digest and size that the sender names.
pub fn parse<T: AsRef<str>>(arguments: &[T]) -> Option<(Operation, Release)> {
    let [operation, version, id, digest, size] = arguments else {
        return None;
    };
    let operation = match operation.as_ref() {
        "check" => Operation::Check,
        "install" => Operation::Install,
        _ => return None,
    };
    let [version, id, digest, size] = [version, id, digest, size].map(AsRef::as_ref);
    let bytes = size.parse::<u64>().ok()?;
    let valid = is_version(version)
        && is_id(id)
        && is_digest(digest)
        && (1..=LIMIT).contains(&bytes)
        && bytes.to_string() == size;
    let [version, id, digest] = [version, id, digest].map(str::to_owned);
    valid.then_some((
        operation,
        Release {
            version,
            id,
            digest,
            size: bytes,
        },
    ))
}
