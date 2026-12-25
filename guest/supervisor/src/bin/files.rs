//! Reports the complete files that the task has produced, once the storage
//! behind the mount has taken their contents.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde::Serialize;
use supervisor::share;

const LIMIT: usize = 100;
/// Chrome writes under this ending and renames the file once it is complete.
const PARTIAL: &str = ".crdownload";
/// Selkies does the same with what the owner sends. A part stays if the owner
/// leaves before the last one.
const SENDING: &str = ".selkies-upload-";

#[derive(Serialize)]
struct File {
    name: String,
    bytes: u64,
}

/// Succeeds only if the storage has confirmed the contents under this name.
fn sync(path: &Path) -> io::Result<u64> {
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()?;
    Ok(file.metadata()?.len())
}

/// Leaves out a file that the storage did not confirm. The next report tries it
/// again.
fn report(directory: &Path, output: &mut impl Write) -> io::Result<()> {
    let mut names = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_file() && !name.ends_with(PARTIAL) && !name.starts_with(SENDING) {
            names.push((name, entry.path()));
        }
    }
    names.sort();
    for (name, path) in names.into_iter().take(LIMIT) {
        if let Ok(bytes) = sync(&path) {
            serde_json::to_writer(&mut *output, &File { name, bytes })?;
            output.write_all(b"\n")?;
        }
    }
    output.flush()
}

fn main() -> ExitCode {
    if rustix::process::geteuid().is_root() || std::env::args_os().len() != 1 {
        return ExitCode::from(2);
    }
    // The runtime calls this right after it has started the mounts. A mount of
    // the uploads that broke later must not hold up the other one.
    let end = Instant::now() + Duration::from_secs(10);
    while !share::mounted(share::OUTPUT, share::ROOT) || share::bare(share::INPUT, share::ROOT) {
        if Instant::now() > end {
            return ExitCode::FAILURE;
        }
        sleep(Duration::from_millis(50));
    }
    match report(Path::new(share::OUTPUT), &mut io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_complete_files() {
        let directory = tempfile::tempdir().unwrap();
        let directory = directory.path();
        for (name, content) in [
            ("empty.txt", ""),
            ("結果 (1).pdf", "synthetic"),
            ("Unconfirmed 1.crdownload", "part"),
            (".selkies-upload-0123456789abcdef.part", "part"),
        ] {
            fs::write(directory.join(name), content).unwrap();
        }
        fs::create_dir(directory.join("directory")).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", directory.join("link")).unwrap();
        let mut output = Vec::new();
        report(directory, &mut output).unwrap();
        let want =
            "{\"name\":\"empty.txt\",\"bytes\":0}\n{\"name\":\"結果 (1).pdf\",\"bytes\":9}\n";
        assert_eq!(String::from_utf8(output).unwrap(), want);
        assert!(report(&directory.join("missing"), &mut Vec::new()).is_err());
    }
}
