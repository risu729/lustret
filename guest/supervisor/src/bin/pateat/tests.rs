use std::collections::BTreeMap;
use std::os::unix::fs::symlink;

use super::*;

const BROWSE_ID: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BROWSE_RECORD: &str =
    "{\"external_crx\":\"/opt/lustret/browse.crx\",\"external_version\":\"1.2.3\"}\n";

/// Synthetic bytes stand in for a release already verified by the publisher
/// checks.
#[derive(Clone)]
struct Sample {
    version: String,
    id: String,
    data: Vec<u8>,
}

fn sample(version: &str, letter: &str, data: &[u8]) -> Sample {
    Sample {
        version: version.to_owned(),
        id: letter.repeat(32),
        data: data.to_vec(),
    }
}

fn samples() -> (Sample, Sample) {
    (
        sample("0.1.0", "a", b"first\0release"),
        sample("2.0.0", "p", b"second\xffrelease"),
    )
}

impl Sample {
    fn digest(&self) -> String {
        hex(&Sha256::digest(&self.data))
    }

    fn arguments(&self, operation: &str) -> [String; 5] {
        let size = self.data.len().to_string();
        [
            operation.to_owned(),
            self.version.clone(),
            self.id.clone(),
            self.digest(),
            size,
        ]
    }
}

fn place(path: &Path, data: &[u8]) {
    fs::write(path, data).unwrap();
    allow(path, 0o444);
}

fn allow(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

struct Trial {
    paths: Paths,
    root: tempfile::TempDir,
}

fn trial() -> Trial {
    let root = tempfile::tempdir().unwrap();
    let directory = |name| {
        let path = root.path().join(name);
        fs::create_dir(&path).unwrap();
        allow(&path, 0o755);
        path
    };
    let paths = Paths {
        descriptors: directory("extensions"),
        packages: directory("pateat"),
        browse: directory("browse"),
        uid: rustix::process::getuid().as_raw(),
        gid: rustix::process::getgid().as_raw(),
    };
    place(
        &paths.browse.join(format!("{BROWSE_ID}.json")),
        BROWSE_RECORD.as_bytes(),
    );
    Trial { paths, root }
}

/// Every file with its mode and contents.
type State = BTreeMap<PathBuf, (u32, Vec<u8>)>;

impl Trial {
    fn state(&self) -> State {
        let Paths {
            browse,
            descriptors,
            packages,
            ..
        } = &self.paths;
        let entries = [browse, descriptors, packages]
            .into_iter()
            .flat_map(|directory| {
                fs::read_dir(directory)
                    .unwrap()
                    .map(|entry| entry.unwrap().path())
            });
        entries
            .map(|path| {
                let found = fs::symlink_metadata(&path).unwrap();
                let data = if found.is_file() {
                    fs::read(&path).unwrap()
                } else if found.is_symlink() {
                    fs::read_link(&path)
                        .unwrap()
                        .into_os_string()
                        .into_encoded_bytes()
                } else {
                    Vec::new()
                };
                (path, (found.mode(), data))
            })
            .collect()
    }

    fn check(&self, sample: &Sample, want: u8) {
        let before = self.state();
        let mut input = &b"unused"[..];
        assert_eq!(
            run(&self.paths, &sample.arguments("check"), &mut input),
            want
        );
        assert_eq!(input, b"unused");
        assert!(before == self.state(), "the check changed local files");
    }

    fn install(&self, sample: &Sample, input: &mut dyn Read) {
        assert_eq!(run(&self.paths, &sample.arguments("install"), input), 0);
        let package = self.paths.packages.join(format!("{}.crx", sample.digest()));
        let record = format!(
            "{{\"external_crx\":\"{}\",\"external_version\":\"{}\"}}\n",
            package.display(),
            sample.version
        );
        let file = |data: &[u8]| (0o100_444, data.to_vec());
        let want = State::from([
            (
                self.paths.browse.join(format!("{BROWSE_ID}.json")),
                file(BROWSE_RECORD.as_bytes()),
            ),
            (package, file(&sample.data)),
            (
                self.paths.descriptors.join(format!("{}.json", sample.id)),
                file(record.as_bytes()),
            ),
        ]);
        assert!(
            want == self.state(),
            "unexpected files, contents or permissions"
        );
    }

    fn refuse<T: AsRef<str>>(&self, arguments: &[T], input: &mut dyn Read) {
        let before = self.state();
        assert_eq!(run(&self.paths, arguments, input), FAILED);
        assert!(
            before == self.state(),
            "a failure changed files or left staged ones"
        );
    }
}

/// Returns one byte at a time and then calls the function once.
struct Slow<'a, F>(&'a [u8], Option<F>);

impl<F: FnOnce() -> io::Result<()>> Read for Slow<'_, F> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.0.is_empty() {
            return self.1.take().map_or(Ok(0), |last| last().map(|()| 0));
        }
        self.0.read(&mut buffer[..1])
    }
}

fn slow(data: &[u8]) -> Slow<'_, fn() -> io::Result<()>> {
    Slow(data, None)
}

fn broken(data: &[u8]) -> Slow<'_, fn() -> io::Result<()>> {
    Slow(data, Some(|| Err(io::ErrorKind::UnexpectedEof.into())))
}

#[test]
fn installs_updates_and_rolls_back() {
    let trial = trial();
    let (first, next) = samples();
    for sample in [&first, &next, &first] {
        trial.check(sample, MISSING);
        trial.install(sample, &mut slow(&sample.data));
        trial.check(sample, 0);
        trial.install(sample, &mut &sample.data[..]);
    }
}

#[test]
fn accepts_the_smallest_and_the_largest_release() {
    let largest = vec![b'x'; 25 << 20];
    for sample in [
        sample("0.0.1", "a", b"\0"),
        sample("65535.65535.65535", "p", &largest),
    ] {
        let trial = trial();
        trial.install(&sample, &mut &sample.data[..]);
        trial.check(&sample, 0);
    }
}

#[test]
fn a_failed_transfer_keeps_the_release() {
    let (first, next) = samples();
    let longer = [&next.data[..], b"x"].concat();
    let wrong = vec![b'x'; next.data.len()];
    let cases: [(&str, &Sample, &mut dyn Read); 7] = [
        ("empty", &next, &mut io::empty()),
        ("truncated", &next, &mut &next.data[..next.data.len() - 1]),
        ("extra byte", &next, &mut &longer[..]),
        ("wrong hash", &next, &mut &wrong[..]),
        ("interrupted", &next, &mut broken(&next.data[..3])),
        ("error after the last byte", &next, &mut broken(&next.data)),
        ("installed already", &first, &mut &longer[..]),
    ];
    for (name, target, input) in cases {
        println!("{name}");
        let trial = trial();
        trial.install(&first, &mut &first.data[..]);
        trial.refuse(&target.arguments("install"), input);
        trial.check(&first, 0);
    }
}

#[test]
fn refuses_invalid_arguments() {
    let (first, next) = samples();
    let (id, digest) = (&next.id, next.digest());
    let (bad_id, upper_id) = (format!("q{}", &id[1..]), id.to_uppercase());
    let (bad_digest, upper_digest) = (format!("x{}", &digest[1..]), digest.to_uppercase());
    let padded = format!("0{}", next.data.len());
    let trial = trial();
    for (index, bad) in [
        (
            1,
            &[
                "",
                "1.2",
                "0.0.0",
                "1.00.0",
                "1.2.65536",
                "+1.2.3",
                "v1.2.3",
            ][..],
        ),
        (2, &[&id[1..], &bad_id, &upper_id, BROWSE_ID]),
        (3, &[&digest[1..], &bad_digest, &upper_digest]),
        (4, &["0", "26214401", "18446744073709551616", &padded, "+1"]),
    ] {
        for text in bad {
            for operation in ["check", "install"] {
                println!("{operation} {text}");
                let mut arguments = next.arguments(operation);
                (*text).clone_into(&mut arguments[index]);
                trial.refuse(&arguments, &mut &next.data[..]);
            }
        }
    }
    let [install, check] = ["install", "check"].map(|operation| first.arguments(operation));
    for bad in [
        &[][..],
        &install[..4],
        &[&check[..], &["extra".to_owned()]].concat(),
        &first.arguments("remove"),
    ] {
        trial.refuse(bad, &mut &first.data[..]);
    }
}

#[test]
fn refuses_a_release_that_shares_a_name() {
    let (first, next) = samples();
    let other = vec![b'x'; first.data.len()];
    let mix = |version: &Sample, id: &Sample, data: &[u8]| Sample {
        version: version.version.clone(),
        id: id.id.clone(),
        data: data.to_vec(),
    };
    for (name, target) in [
        ("same version", mix(&first, &next, &next.data)),
        ("same ID", mix(&next, &first, &next.data)),
        ("same digest", mix(&next, &next, &first.data)),
        ("only another ID", mix(&first, &next, &first.data)),
        ("only another digest", mix(&first, &first, &other)),
    ] {
        println!("{name}");
        let trial = trial();
        trial.install(&first, &mut &first.data[..]);
        for operation in ["check", "install"] {
            trial.refuse(&target.arguments(operation), &mut &target.data[..]);
            let mut other_size = first.arguments(operation);
            other_size[4] = (first.data.len() - 1).to_string();
            trial.refuse(&other_size, &mut &first.data[..]);
        }
    }
}

#[test]
fn refuses_inconsistent_local_files() {
    let (first, next) = samples();
    let cases = [
        "missing package",
        "missing descriptor",
        "changed package",
        "malformed descriptor",
        "wrong path",
        "writable package",
        "writable descriptor",
        "extra package",
        "extra extension",
        "extra browse",
        "missing browse",
        "symlink",
        "hard link",
        "wrong owner",
        "wrong group",
        "ID of browse",
        "unknown key",
        "directory mode",
        "busy",
    ];
    for case in cases {
        println!("{case}");
        let mut trial = trial();
        trial.install(&first, &mut &first.data[..]);
        let Paths {
            descriptors,
            packages,
            browse,
            uid,
            gid,
        } = &mut trial.paths;
        let descriptor = descriptors.join(format!("{}.json", first.id));
        let package = packages.join(format!("{}.crx", first.digest()));
        let descriptor_of_browse = browse.join(format!("{BROWSE_ID}.json"));
        let other = trial.root.path().join("other.crx");
        let replace = |path: &Path, data: &[u8]| {
            fs::remove_file(path).unwrap();
            place(path, data);
        };
        let mut lock = None;
        match case {
            "missing package" => fs::remove_file(&package).unwrap(),
            "missing descriptor" => fs::remove_file(&descriptor).unwrap(),
            "changed package" => replace(&package, &vec![b'x'; first.data.len()]),
            "malformed descriptor" => replace(&descriptor, b"{"),
            "wrong path" => replace(&descriptor, BROWSE_RECORD.as_bytes()),
            "writable package" => allow(&package, 0o600),
            "writable descriptor" => allow(&descriptor, 0o600),
            "extra package" => place(&packages.join(format!("{}.crx", next.digest())), &next.data),
            "extra extension" => {
                place(
                    &descriptors.join(format!("{}.json", next.id)),
                    BROWSE_RECORD.as_bytes(),
                );
            }
            "extra browse" => {
                place(
                    &browse.join(format!("{}.json", next.id)),
                    BROWSE_RECORD.as_bytes(),
                );
            }
            "missing browse" => fs::remove_file(&descriptor_of_browse).unwrap(),
            "symlink" => {
                fs::remove_file(&package).unwrap();
                place(&other, &first.data);
                symlink(&other, &package).unwrap();
            }
            "hard link" => fs::hard_link(&package, &other).unwrap(),
            "wrong owner" => *uid += 1,
            "wrong group" => *gid += 1,
            "ID of browse" => {
                fs::rename(&descriptor, descriptors.join(format!("{BROWSE_ID}.json"))).unwrap();
            }
            "unknown key" => {
                let record = fs::read_to_string(&descriptor).unwrap();
                replace(
                    &descriptor,
                    record.replace('}', ",\"extra\":true}").as_bytes(),
                );
            }
            "directory mode" => allow(packages, 0o700),
            "busy" => {
                let file = File::open(descriptors).unwrap();
                file.try_lock().unwrap();
                lock = Some(file);
            }
            _ => unreachable!(),
        }
        for sample in [&first, &next] {
            for operation in ["check", "install"] {
                trial.refuse(&sample.arguments(operation), &mut &sample.data[..]);
            }
        }
        drop(lock);
    }
}

/// Another program takes the destination between the check and the publication.
#[test]
fn a_conflict_keeps_the_old_release() {
    let (first, next) = samples();
    for case in ["package", "descriptor", "descriptor directory"] {
        println!("{case}");
        let trial = trial();
        trial.install(&first, &mut &first.data[..]);
        let path = match case {
            "package" => trial.paths.packages.join(format!("{}.crx", next.digest())),
            _ => trial.paths.descriptors.join(format!("{}.json", next.id)),
        };
        let mut want = trial.state();
        let occupy = || {
            if case == "descriptor directory" {
                fs::create_dir(&path).unwrap();
                allow(&path, 0o700);
            } else {
                place(&path, b"reserved");
            }
            Ok(())
        };
        let mut input = Slow(&next.data, Some(occupy));
        assert_eq!(
            run(&trial.paths, &next.arguments("install"), &mut input),
            FAILED
        );
        let taken = match case {
            "descriptor directory" => (0o40_700, Vec::new()),
            _ => (0o100_444, b"reserved".to_vec()),
        };
        want.insert(path.clone(), taken);
        assert!(
            want == trial.state(),
            "replaced a file or left a partial release"
        );
        if case == "descriptor directory" {
            fs::remove_dir(&path).unwrap();
        } else {
            fs::remove_file(&path).unwrap();
        }
        trial.check(&first, 0);
    }
}

/// `run` checks the caller first. Exercise the owners of files and directories
/// independently by varying the expected IDs against the same local files.
#[test]
fn requires_the_owner_of_stored_files() {
    let trial = trial();
    let Paths {
        browse, uid, gid, ..
    } = &trial.paths;
    let name = format!("{BROWSE_ID}.json");
    for (uid, gid, want) in [
        (*uid, *gid, true),
        (*uid + 1, *gid, false),
        (*uid, *gid + 1, false),
    ] {
        assert_eq!(
            single(browse, uid, gid).ok(),
            want.then(|| Some(name.clone()))
        );
        let size = regular(&browse.join(&name), uid, gid, 1024).map(|(_, size)| size);
        assert_eq!(size, want.then_some(BROWSE_RECORD.len() as u64));
    }
}
