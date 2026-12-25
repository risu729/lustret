//! Where the guest finds the files of its task.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// Holds the two mounts of the runtime.
pub const ROOT: &str = "/files";
/// Has the files that the owner uploaded.
pub const INPUT: &str = "/files/in";
/// The only place that keeps what the guest writes.
pub const OUTPUT: &str = "/files/out";

/// Whether the path is a directory on another file system than its parent.
#[must_use]
pub fn mounted(path: impl AsRef<Path>, parent: impl AsRef<Path>) -> bool {
    matches!((device(path.as_ref()), device(parent.as_ref())), (Some(inner), Some(outer)) if inner != outer)
}

/// Whether the path is a directory without a mount. The mount of a program that
/// was killed answers with an error, so it is neither.
#[must_use]
pub fn bare(path: impl AsRef<Path>, parent: impl AsRef<Path>) -> bool {
    matches!((device(path.as_ref()), device(parent.as_ref())), (Some(inner), Some(outer)) if inner == outer)
}

fn device(path: &Path) -> Option<u64> {
    let found = fs::symlink_metadata(path).ok()?;
    found.is_dir().then(|| found.dev())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_mount_from_a_directory() {
        let directory = tempfile::tempdir().unwrap();
        let directory = directory.path();
        for (path, parent, is_mounted, is_bare) in [
            (Path::new("/proc"), Path::new("/"), true, false),
            (directory, directory, false, true),
            (&directory.join("missing"), directory, false, false),
        ] {
            assert_eq!(mounted(path, parent), is_mounted, "{}", path.display());
            assert_eq!(bare(path, parent), is_bare, "{}", path.display());
        }
    }
}
