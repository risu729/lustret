//! Owns one Chrome process, its private debugging pipe and the browse relay
//! paired with it. It accepts only requests to delete one site's data and to
//! close the browser. No browser protocol message or child output crosses the
//! outer control channel.

use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::Path;
use std::process::{ExitCode, Stdio};
use std::time::Duration;

use supervisor::{bus, screen};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;

use crate::network::Network;
use crate::relay::Relay;
use crate::supervise::{Run, supervise};

mod browser;
mod helper;
mod network;
mod process;
mod relay;
mod reset;
mod supervise;
mod tunnel;

const HOME: &str = "/home/guest";
const PROFILE: &str = "/home/guest/profile";
const CHROME: &str = "/opt/google/chrome/chrome";
/// The package that the image installs.
const PACKAGE: &str = include_str!("../../chrome.lock");
const POLL: Duration = Duration::from_millis(100);

/// A program with no standard stream or variable of the supervisor.
fn program(path: &str) -> Command {
    let mut command = Command::new(path);
    command.current_dir(HOME).env_clear();
    command
        .env("HOME", HOME)
        .env("LANG", "C.UTF-8")
        .env("PATH", "/usr/bin:/bin");
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// A script cannot answer a prompt outside the page. This denies permissions,
/// the image's policies switch off printing and the translation, and Selkies
/// answers the file dialogs. Models that Chrome downloads for itself would arrive
/// among the files of the task. For its back button Chrome would keep pages
/// that a tab has left in memory for up to ten minutes. The debugging pipe would
/// set `navigator.webdriver`, by which a site can refuse the browser. Almost every
/// desktop has a camera, a microphone and a speaker. Chrome lists fake ones here,
/// and a page cannot use them, because that needs a permission.
fn chrome() -> Command {
    let mut command = program(CHROME);
    command.args([
        "--no-first-run",
        "--no-default-browser-check",
        "--accept-lang=en-US,en,ja",
        "--deny-permission-prompts",
        "--silent-debugger-extension-api",
        "--disable-optimization-guide-model-downloads-for-benchmarking",
        "--disable-back-forward-cache",
        "--disable-blink-features=AutomationControlled",
        "--use-fake-device-for-media-stream",
        "--remote-debugging-pipe",
    ]);
    command.arg(format!("--user-data-dir={PROFILE}"));
    command.arg(format!("--proxy-server=http://{}", network::ADDRESS));
    command.arg("about:blank");
    command
        .env("DISPLAY", screen::DISPLAY)
        .env("TZ", "Asia/Tokyo");
    command.env(bus::VARIABLE, bus::ADDRESS);
    command
}

/// What Chrome calls itself on the debugging pipe.
fn product() -> Option<String> {
    let (version, _) = PACKAGE
        .trim()
        .strip_prefix("google-chrome-stable ")?
        .rsplit_once('-')?;
    Some(format!("Chrome/{version}"))
}

/// Whether a directory belongs to this user alone.
fn private(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| {
        found.is_dir()
            && found.mode() & 0o077 == 0
            && found.uid() == rustix::process::geteuid().as_raw()
    })
}

/// Creates it if it is missing.
fn prepared(path: &Path) -> bool {
    match DirBuilder::new().mode(0o700).create(path) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => false,
        _ => private(path),
    }
}

/// Rejects ambiguous ownership. Never removes a stale lock of Chrome.
fn unlocked(profile: &Path) -> bool {
    let locks = [
        "SingletonCookie",
        "SingletonLock",
        "SingletonSocket",
        "DevToolsActivePort",
    ];
    private(profile)
        && locks.iter().all(|name| {
            fs::symlink_metadata(profile.join(name))
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        })
}

/// One line of the controller. A longer or unfinished one ends the input.
async fn line(input: &mut (impl AsyncBufRead + Unpin)) -> Option<String> {
    let mut text = Vec::new();
    input.take(512).read_until(b'\n', &mut text).await.ok()?;
    String::from_utf8(text)
        .ok()?
        .strip_suffix('\n')
        .map(str::to_owned)
}

async fn say(output: &mut (impl AsyncWrite + Unpin), line: &str) -> bool {
    output
        .write_all(format!("{line}\n").as_bytes())
        .await
        .is_ok()
        && output.flush().await.is_ok()
}

/// Chrome looks only once, at its start, for a program that takes over its file
/// dialogs. So the controller starts Selkies first, which needs the screen.
async fn attended(
    interrupt: &CancellationToken,
    input: &mut (impl AsyncBufRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> bool {
    if !say(output, "screen").await {
        return false;
    }
    tokio::select! {
        () = interrupt.cancelled() => false,
        line = line(input) => line.as_deref() == Some("open"),
    }
}

async fn run(interrupt: &CancellationToken) -> Option<bool> {
    // Another run may use this profile. Its bus has the same address.
    let profile = Path::new(PROFILE);
    if !unlocked(profile) {
        return None;
    }
    let product = product()?;
    let limit = Duration::from_secs(15);
    let screen = helper::open(helper::xvfb(), interrupt, limit, helper::is_screen).await?;
    helper::reserve(limit).await;
    let bus = helper::open(helper::session_bus(), interrupt, limit, helper::is_bus).await;
    let Some(bus) = bus else {
        screen.stop().await;
        return None;
    };
    let mut relay = Relay::new(vec![bus, screen], interrupt.clone());
    let mut input = BufReader::with_capacity(512, tokio::io::stdin());
    let mut output = tokio::io::stdout();
    let closed = attended(interrupt, &mut input, &mut output).await && {
        let run = Run {
            command: chrome(),
            profile,
            product: &product,
            limit,
            interrupt,
        };
        supervise(run, &mut relay, &mut input, &mut output).await
    };
    relay.stop_helpers().await;
    Some(closed)
}

async fn serve() -> io::Result<bool> {
    let interrupt = CancellationToken::new();
    let (mut terminate, mut leave) = (
        signal(SignalKind::terminate())?,
        signal(SignalKind::interrupt())?,
    );
    let interrupted = interrupt.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = leave.recv() => {}
        }
        interrupted.cancel();
    });
    // It must listen before Chrome starts. Without a proxy no site opens.
    let listener = TcpListener::bind(network::ADDRESS).await?;
    tokio::spawn(Network::new(None).serve(listener));
    Ok(run(&interrupt).await == Some(true) && !interrupt.is_cancelled())
}

fn main() -> ExitCode {
    if rustix::process::geteuid().is_root() || std::env::args_os().len() != 1 {
        return ExitCode::from(2);
    }
    if ![PROFILE, bus::DIRECTORY]
        .map(Path::new)
        .into_iter()
        .all(prepared)
    {
        return ExitCode::FAILURE;
    }
    let Ok(runtime) = tokio::runtime::Runtime::new() else {
        return ExitCode::FAILURE;
    };
    let closed = runtime.block_on(serve());
    // A read of the controller's next line may still wait.
    runtime.shutdown_background();
    if matches!(closed, Ok(true)) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;
    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::*;

    #[test]
    fn starts_chrome_with_fixed_arguments() {
        // Inspect only. Never start the installed browser in a test.
        let command = chrome();
        let command = command.as_std();
        assert_eq!(command.get_program(), "/opt/google/chrome/chrome");
        let want = [
            "--no-first-run",
            "--no-default-browser-check",
            "--accept-lang=en-US,en,ja",
            "--deny-permission-prompts",
            "--silent-debugger-extension-api",
            "--disable-optimization-guide-model-downloads-for-benchmarking",
            "--disable-back-forward-cache",
            "--disable-blink-features=AutomationControlled",
            "--use-fake-device-for-media-stream",
            "--remote-debugging-pipe",
            "--user-data-dir=/home/guest/profile",
            "--proxy-server=http://127.0.0.1:19989",
            "about:blank",
        ];
        assert!(command.get_args().eq(want));
        assert_eq!(command.get_current_dir(), Some(Path::new("/home/guest")));
        let want = [
            (
                "DBUS_SESSION_BUS_ADDRESS",
                "unix:path=/tmp/lustret-bus/socket",
            ),
            ("DISPLAY", ":0"),
            ("HOME", "/home/guest"),
            ("LANG", "C.UTF-8"),
            ("PATH", "/usr/bin:/bin"),
            ("TZ", "Asia/Tokyo"),
        ];
        let want = want.map(|(name, value)| (OsStr::new(name), Some(OsStr::new(value))));
        assert!(command.get_envs().eq(want));
    }

    #[test]
    fn expects_the_packaged_chrome() {
        let product = product().unwrap();
        let version = product.strip_prefix("Chrome/").unwrap();
        assert_eq!(
            version
                .split('.')
                .filter(|part| part.parse::<u32>().is_ok())
                .count(),
            4
        );
    }

    #[tokio::test]
    async fn waits_until_the_controller_opens_chrome() {
        for (text, want) in [
            ("open\nrest", true),
            ("open", false),
            ("", false),
            ("close\n", false),
        ] {
            let mut output = Vec::new();
            let mut input = text.as_bytes();
            let interrupt = CancellationToken::new();
            assert_eq!(
                attended(&interrupt, &mut input, &mut output).await,
                want,
                "{text:?}"
            );
            assert_eq!(output, b"screen\n");
        }
        let interrupt = CancellationToken::new();
        interrupt.cancel();
        let (input, _controller) = tokio::io::duplex(64);
        let mut input = BufReader::new(input);
        assert!(!attended(&interrupt, &mut input, &mut tokio::io::sink()).await);
    }

    #[test]
    fn prepares_only_a_private_directory() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("bus");
        // The second time it is there already.
        assert!(prepared(&path));
        assert!(prepared(&path));
        let link = root.path().join("link");
        symlink(&path, &link).unwrap();
        assert!(!prepared(&link));
        fs::set_permissions(&path, fs::Permissions::from_mode(0o701)).unwrap();
        assert!(!prepared(&path));
        assert!(!prepared(&root.path().join("missing/bus")));
    }

    #[test]
    fn accepts_only_a_private_unlocked_profile() {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        DirBuilder::new().mode(0o700).create(&profile).unwrap();
        let link = root.path().join("link");
        symlink(&profile, &link).unwrap();
        assert!(unlocked(&profile));
        assert!(!unlocked(&link));
        assert!(!unlocked(&profile.join("missing")));
        for name in [
            "SingletonLock",
            "SingletonCookie",
            "SingletonSocket",
            "DevToolsActivePort",
        ] {
            let lock = profile.join(name);
            symlink("missing", &lock).unwrap();
            assert!(!unlocked(&profile), "{name}");
            fs::remove_file(&lock).unwrap();
        }
        fs::set_permissions(&profile, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(!unlocked(&profile));
    }
}
