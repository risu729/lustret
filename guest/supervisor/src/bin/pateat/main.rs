//! Installs one CI-verified managed release before Chrome starts. The trusted
//! controller supplies the release identity. No argument selects a path.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use rustix::fs::{Dir, OFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use supervisor::receipt::{self, Operation, Release};
use tempfile::NamedTempFile;

const FAILED: u8 = 1;
const MISSING: u8 = 3;

struct Paths {
    descriptors: PathBuf,
    packages: PathBuf,
    browse: PathBuf,
    uid: u32,
    gid: u32,
}

/// What Chrome reads about a packaged extension.
#[derive(Serialize, Deserialize)]
struct Descriptor {
    #[serde(rename = "external_crx")]
    package: String,
    #[serde(rename = "external_version")]
    version: String,
}

impl Descriptor {
    fn encode(&self) -> Option<Vec<u8>> {
        let mut raw = serde_json::to_vec(self).ok()?;
        raw.push(b'\n');
        Some(raw)
    }
}

/// What the image holds.
enum Found {
    Nothing,
    Wanted,
    Other(Release),
}

/// Copies the package and tells whether it is the one of the release.
fn verified(release: &Release, input: &mut dyn Read, output: &mut dyn Write) -> bool {
    struct Hashing<'a>(Sha256, &'a mut dyn Write);
    impl Write for Hashing<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.update(bytes);
            self.1.write_all(bytes).map(|()| bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            self.1.flush()
        }
    }
    let mut output = Hashing(Sha256::new(), output);
    let copied = io::copy(&mut input.take(release.size + 1), &mut output);
    copied.is_ok_and(|bytes| bytes == release.size) && hex(&output.0.finalize()) == release.digest
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let digits = bytes.iter().flat_map(|byte| [byte >> 4, byte & 15]);
    digits
        .map(|digit| char::from(DIGITS[usize::from(digit)]))
        .collect()
}

fn open(path: &Path, flags: OFlags) -> io::Result<File> {
    let flags = (flags | OFlags::NOFOLLOW).bits().cast_signed();
    OpenOptions::new().read(true).custom_flags(flags).open(path)
}

/// The image owns the parent directories. Neither Chrome nor its profile owns
/// these leaves. Bound directory reads even when rejecting extra files.
fn single(directory: &Path, uid: u32, gid: u32) -> io::Result<Option<String>> {
    let unexpected = || io::Error::from(io::ErrorKind::InvalidData);
    let file = open(directory, OFlags::DIRECTORY)?;
    let found = file.metadata()?;
    if (found.mode() & 0o7777, found.uid(), found.gid()) != (0o755, uid, gid) {
        return Err(unexpected());
    }
    let mut name = None;
    for entry in Dir::read_from(&file)? {
        let entry = entry?;
        let entry = entry.file_name().to_str().map_err(|_| unexpected())?;
        if entry != "." && entry != ".." && name.replace(entry.to_owned()).is_some() {
            return Err(unexpected());
        }
    }
    Ok(name)
}

fn regular(path: &Path, uid: u32, gid: u32, limit: u64) -> Option<(File, u64)> {
    let file = open(path, OFlags::NONBLOCK).ok()?;
    let found = file.metadata().ok()?;
    let size = found.len();
    let expected = found.is_file()
        && found.mode() & 0o7777 == 0o444
        && (1..=limit).contains(&size)
        && (found.nlink(), found.uid(), found.gid()) == (1, uid, gid);
    expected.then_some((file, size))
}

/// The version that a descriptor of this package names.
fn version(path: &Path, package: &str, uid: u32, gid: u32) -> Option<String> {
    const LIMIT: u64 = 1024;
    let (file, _) = regular(path, uid, gid, LIMIT)?;
    let mut raw = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut raw).ok()?;
    let descriptor: Descriptor = serde_json::from_slice(&raw).ok()?;
    let expected = descriptor.package == package
        && receipt::is_version(&descriptor.version)
        && descriptor.encode()? == raw;
    expected.then_some(descriptor.version)
}

/// Stage on the destination filesystem. The previous pair stays intact until
/// both files are complete and the new descriptor has been published.
fn stage(path: &Path, write: impl FnOnce(&mut File) -> bool) -> Option<NamedTempFile> {
    let mut staged = tempfile::Builder::new()
        .prefix(".pending-")
        .tempfile_in(path.parent()?)
        .ok()?;
    let file = staged.as_file_mut();
    let complete = write(file)
        && file
            .set_permissions(fs::Permissions::from_mode(0o444))
            .is_ok()
        && file.sync_all().is_ok();
    complete.then_some(staged)
}

/// Linking within the destination directory makes the absence check and
/// publication one operation. A leftover second link fails the next probe.
fn publish(staged: NamedTempFile, path: &Path) -> bool {
    fs::hard_link(staged.path(), path).is_ok() && staged.close().is_ok()
}

impl Paths {
    fn package(&self, digest: &str) -> PathBuf {
        self.packages.join(format!("{digest}.crx"))
    }

    fn descriptor(&self, id: &str) -> PathBuf {
        self.descriptors.join(format!("{id}.json"))
    }

    fn browse_id(&self) -> Option<String> {
        let parent = fs::symlink_metadata(self.browse.parent()?).ok()?;
        if !parent.is_dir() {
            return None;
        }
        let (uid, gid) = (parent.uid(), parent.gid());
        let name = single(&self.browse, uid, gid).ok()??;
        let id = name.strip_suffix(".json").filter(|id| receipt::is_id(id))?;
        version(
            &self.browse.join(&name),
            "/opt/lustret/browse.crx",
            uid,
            gid,
        )?;
        Some(id.to_owned())
    }

    /// Treat only a completely empty pair or a consistent previous release as
    /// replaceable. Each release has its own signing key. The controller
    /// authorizes upgrades and rollbacks independently of version ordering.
    fn inspect(&self, want: &Release) -> Option<Found> {
        let browse = self.browse_id().filter(|id| *id != want.id)?;
        let descriptor = single(&self.descriptors, self.uid, self.gid).ok()?;
        let package = single(&self.packages, self.uid, self.gid).ok()?;
        if descriptor.is_none() && package.is_none() {
            return Some(Found::Nothing);
        }
        let (descriptor, package) = (descriptor?, package?);
        let id = descriptor
            .strip_suffix(".json")
            .filter(|id| receipt::is_id(id) && *id != browse)?;
        let digest = package
            .strip_suffix(".crx")
            .filter(|digest| receipt::is_digest(digest))?;
        let path = self.packages.join(&package);
        let version = version(
            &self.descriptors.join(&descriptor),
            path.to_str()?,
            self.uid,
            self.gid,
        )?;
        let (mut file, size) = regular(&path, self.uid, self.gid, receipt::LIMIT)?;
        let old = Release {
            version,
            id: id.to_owned(),
            digest: digest.to_owned(),
            size,
        };
        if !verified(&old, &mut file, &mut io::sink()) {
            return None;
        }
        if old == *want {
            return Some(Found::Wanted);
        }
        let shares = old.version == want.version || old.id == want.id || old.digest == want.digest;
        (!shares).then_some(Found::Other(old))
    }

    fn install(&self, found: &Found, want: &Release, input: &mut dyn Read) -> bool {
        if matches!(found, Found::Wanted) {
            return verified(want, input, &mut io::sink());
        }
        let package = self.package(&want.digest);
        let descriptor = self.descriptor(&want.id);
        let Some(staged) = stage(&package, |file| verified(want, input, file)) else {
            return false;
        };
        let raw = package.to_str().and_then(|path| {
            Descriptor {
                package: path.to_owned(),
                version: want.version.clone(),
            }
            .encode()
        });
        let metadata = raw.and_then(|raw| stage(&descriptor, |file| file.write_all(&raw).is_ok()));
        let Some(metadata) = metadata else {
            return false;
        };
        if !publish(staged, &package) {
            return false;
        }
        if !publish(metadata, &descriptor) {
            let _ = fs::remove_file(&package);
            return false;
        }
        match found {
            Found::Other(old) => {
                fs::remove_file(self.descriptor(&old.id)).is_ok()
                    && fs::remove_file(self.package(&old.digest)).is_ok()
            }
            _ => true,
        }
    }
}

fn run<T: AsRef<str>>(paths: &Paths, arguments: &[T], input: &mut dyn Read) -> u8 {
    use rustix::process::{getegid, geteuid, getgid, getuid};
    let Some((operation, want)) = receipt::parse(arguments) else {
        return FAILED;
    };
    let users = [getuid(), geteuid()].map(rustix::process::Uid::as_raw);
    let groups = [getgid(), getegid()].map(rustix::process::Gid::as_raw);
    if users != [paths.uid; 2] || groups != [paths.gid; 2] {
        return FAILED;
    }
    // Held until the end.
    let Ok(lock) = open(&paths.descriptors, OFlags::DIRECTORY) else {
        return FAILED;
    };
    if lock.try_lock().is_err() {
        return FAILED;
    }
    let Some(found) = paths.inspect(&want) else {
        return FAILED;
    };
    if operation == Operation::Check {
        return if matches!(found, Found::Wanted) {
            0
        } else {
            MISSING
        };
    }
    let done =
        paths.install(&found, &want, input) && matches!(paths.inspect(&want), Some(Found::Wanted));
    if done { 0 } else { FAILED }
}

fn main() -> ExitCode {
    let paths = Paths {
        descriptors: "/usr/share/google-chrome/extensions".into(),
        packages: "/var/lib/lustret/pateat".into(),
        browse: "/opt/google/chrome/extensions".into(),
        uid: 10002,
        gid: 10002,
    };
    let arguments: Result<Vec<_>, _> = std::env::args_os()
        .skip(1)
        .map(std::ffi::OsString::into_string)
        .collect();
    ExitCode::from(match arguments {
        Ok(arguments) => run(&paths, &arguments, &mut io::stdin().lock()),
        Err(_) => FAILED,
    })
}

#[cfg(test)]
mod tests;
