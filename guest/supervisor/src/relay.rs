//! browse, which drives Chrome for the controller.

use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use supervisor::browse;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::time::{Instant, sleep, timeout, timeout_at};
use tokio_util::sync::CancellationToken;

use crate::POLL;
use crate::browser::{Browser, Lost};
use crate::process::Process;

/// The program that drives the browser for the controller.
pub trait Companion {
    async fn connect(&mut self, browser: &mut Browser, end: Instant) -> bool;
    /// Waits for its unexpected end.
    async fn gone(&self);
    async fn stop(&self) -> bool;
    /// Removes what the driver's scripts left outside the profile. A program that
    /// can write there may be on its way out then, but no new one may start.
    async fn clean(&self) -> bool;
}

/// How long a program that is ending may still write into what is removed.
const CLEAN_LIMIT: Duration = Duration::from_secs(3);

/// Every start of a browser waits for the server and the extension. browse listens
/// after a few milliseconds.
const START_POLL: Duration = Duration::from_millis(20);

/// Runs browse next to Chrome and pairs its extension for this run only.
pub struct Relay {
    program: PathBuf,
    address: String,
    state: PathBuf,
    scratch: PathBuf,
    id: Option<String>,
    environment: Vec<(&'static str, String)>,
    server: Option<Process>,
    helpers: Vec<Process>,
    interrupt: CancellationToken,
}

impl Relay {
    pub fn new(helpers: Vec<Process>, interrupt: CancellationToken) -> Self {
        let id = browse::extension();
        Self {
            program: browse::PROGRAM.into(),
            address: browse::ADDRESS.to_owned(),
            state: browse::STATE.into(),
            scratch: browse::TEMPORARY.into(),
            environment: id.as_deref().map_or_default(browse::environment),
            id,
            server: None,
            helpers,
            interrupt,
        }
    }

    fn command(&self, arguments: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(arguments).current_dir(&self.state).env_clear();
        command.envs(self.environment.iter().map(|(name, value)| (name, value)));
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    pub async fn stop_helpers(&self) {
        for helper in &self.helpers {
            helper.stop().await;
        }
    }

    fn serve(&self) -> io::Result<Process> {
        // An existing directory belongs to a run that nobody confirmed as closed.
        DirBuilder::new().mode(0o700).create(&self.state)?;
        Process::start(self.command(&["serve"]), &self.interrupt)
    }

    /// Needs the running server.
    async fn paired(&self, browser: &mut Browser, end: Instant) -> Result<(), Lost> {
        let origin = format!("chrome-extension://{}/", self.id.as_ref().ok_or(Lost)?);
        while !matches!(
            timeout(POLL, TcpStream::connect(&self.address)).await,
            Ok(Ok(_))
        ) {
            sleep(START_POLL).await;
        }
        // Chrome installs the packaged extension shortly after the first start.
        while browser.targets(&origin, end).await?.is_empty() {
            sleep(START_POLL).await;
        }
        self.pair(browser, &origin, end).await?;
        browser.close_pages(&origin, end).await?;
        browser.fill(end).await
    }

    /// Resolves only once the extension answers this relay.
    async fn pair(&self, browser: &mut Browser, origin: &str, end: Instant) -> Result<(), Lost> {
        let mut command = self.command(&["pair", "--wait-seconds", "15"]);
        let mut child = command
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| Lost)?;
        let output = child.stdout.take().ok_or(Lost)?;
        let mut line = String::new();
        let mut output = BufReader::new(output).take(4 << 10);
        output.read_line(&mut line).await.map_err(|_| Lost)?;
        let code = code(&line).ok_or(Lost)?;
        browser
            .open_page(&format!("{origin}welcome.html#code={code}"), end)
            .await?;
        let status = child.wait().await.map_err(|_| Lost)?;
        if status.success() { Ok(()) } else { Err(Lost) }
    }
}

/// The code of the line that browse prints for a person, without its hyphens.
fn code(line: &str) -> Option<String> {
    let rest = line.strip_prefix("Pairing code: ")?;
    let code = rest
        .split(|letter: char| !letter.is_ascii_alphanumeric() && letter != '-')
        .next()?;
    let code = code.replace('-', "");
    (!code.is_empty()).then_some(code)
}

/// Removes a file or a whole directory. Another program may be faster.
fn remove(path: &Path) -> io::Result<()> {
    let removed = fs::symlink_metadata(path).and_then(|found| {
        if found.is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        }
    });
    match removed {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        removed => removed,
    }
}

/// Leaves files of other users alone: the runtime keeps its own there.
fn remove_own(directory: &Path) -> io::Result<()> {
    let own = rustix::process::getuid().as_raw();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        match entry.metadata() {
            Ok(found) if found.uid() == own => remove(&entry.path())?,
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

impl Companion for Relay {
    async fn connect(&mut self, browser: &mut Browser, end: Instant) -> bool {
        let Ok(server) = self.serve() else {
            return false;
        };
        self.server = Some(server);
        // Without the server or Chrome the rest would only wait for its end.
        tokio::select! {
            () = self.interrupt.cancelled() => false,
            () = self.gone() => false,
            paired = timeout_at(end, self.paired(browser, end)) => matches!(paired, Ok(Ok(()))),
        }
    }

    async fn gone(&self) {
        match &self.server {
            Some(server) => drop(server.exited().await),
            None => std::future::pending().await,
        }
    }

    /// Also removes the relay's token. Without that the profile is not saved.
    async fn stop(&self) -> bool {
        if let Some(server) = &self.server {
            server.stop().await;
        }
        remove(&self.state).is_ok()
    }

    async fn clean(&self) -> bool {
        self.stop_helpers().await;
        // Selkies can outlive the controller's wait for it, and writes here until
        // it notices that its screen has gone.
        let end = Instant::now() + CLEAN_LIMIT;
        while remove_own(&self.scratch).is_err() {
            if Instant::now() > end {
                return false;
            }
            sleep(POLL).await;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use std::any::Any;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use serde_json::json;
    use tokio::net::TcpSocket;

    use super::*;
    use crate::browser::answered;

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    /// The browse program of these tests. The page that Chrome opens lets pair
    /// end.
    const SCRIPT: &str = r#"#!/bin/sh
test "$HOME" = "$STATE" && test "$(pwd)" = "$STATE" || exit 9
case "$1:$MODE" in
serve:dies) exit 0 ;;
serve:ends) until test -e end; do sleep 0.05; done ;;
serve:*) exec sleep 30 ;;
pair:silent) exit 0 ;;
pair:refused) echo "Pairing code: AB-12"; exit 3 ;;
pair:waits | pair:dies) echo "Pairing code: AB-12"; exec sleep 30 ;;
pair:*) echo "Pairing code: AB-12" ;;
esac
"#;

    /// Answers like Chrome's private pipe, without any browser.
    fn chrome(closed: bool) -> (Browser, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let commands = seen.clone();
        let browser = answered(move |command| {
            let result = match command["method"].as_str().unwrap() {
                "Target.getTargets" => json!({ "targetInfos": [
                    { "targetId": "W", "type": "service_worker", "url": format!("chrome-extension://{ID}/background.js") },
                    { "targetId": "P", "type": "page", "url": format!("chrome-extension://{ID}/welcome.html") },
                    { "targetId": "B", "type": "page", "url": "about:blank" },
                ] }),
                "Browser.getWindowForTarget" => json!({ "windowId": 7, "bounds": {} }),
                _ => json!({}),
            };
            commands
                .lock()
                .unwrap()
                .push(format!("{} {}", command["method"], command["params"]));
            if closed && command["method"] == "Target.closeTarget" {
                let error = json!({ "code": -32602, "message": "No target with given id found" });
                return vec![json!({ "id": command["id"], "error": error }).to_string()];
            }
            vec![json!({ "id": command["id"], "result": result }).to_string()]
        });
        (browser, seen)
    }

    /// An address and what holds it. Without a listener it refuses every
    /// connection, and no other test can get it.
    fn port(listens: bool) -> (String, Box<dyn Any>) {
        let socket = TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let address = socket.local_addr().unwrap().to_string();
        let held: Box<dyn Any> = if listens {
            Box::new(socket.listen(8).unwrap())
        } else {
            Box::new(socket)
        };
        (address, held)
    }

    /// A relay on a synthetic browse, with everything it writes in the directory.
    fn relay(directory: &Path, address: String, mode: &str) -> Relay {
        let program = directory.join("browse");
        fs::write(&program, SCRIPT).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
        // A child that another test has just started can still hold the file open
        // for writing. Linux does not run it then.
        let busy = |error: io::Error| error.kind() == io::ErrorKind::ExecutableFileBusy;
        while std::process::Command::new(&program)
            .env_clear()
            .status()
            .is_err_and(busy)
        {
            std::thread::yield_now();
        }
        let state = directory.join("state");
        let own = state.to_str().unwrap().to_owned();
        Relay {
            program,
            address,
            state,
            scratch: directory.join("scratch"),
            id: (mode != "unknown").then(|| ID.to_owned()),
            environment: vec![
                ("PATH", "/usr/bin:/bin".to_owned()),
                ("HOME", own.clone()),
                ("STATE", own),
                ("MODE", mode.to_owned()),
            ],
            server: None,
            helpers: Vec::new(),
            interrupt: CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn pairs_the_extension() {
        for (mode, want) in [
            ("pairs", true),
            // The page of the extension closed itself before the command.
            ("closed", true),
            ("silent", false),
            ("refused", false),
            // The server ends after the start.
            ("ends", true),
            ("deaf", false),
            ("stale", false),
            ("unknown", false),
        ] {
            println!("{mode}");
            let directory = tempfile::tempdir().unwrap();
            let (address, held) = port(mode != "deaf");
            let mut relay = relay(directory.path(), address, mode);
            let state = relay.state.clone();
            if mode == "stale" {
                fs::create_dir(&state).unwrap();
            }
            let (mut browser, seen) = chrome(mode == "closed");
            // A busy machine may need long for what succeeds.
            let end = Instant::now() + Duration::from_secs(if want { 20 } else { 1 });
            assert_eq!(relay.connect(&mut browser, end).await, want);
            if mode == "ends" {
                fs::write(state.join("end"), "").unwrap();
                timeout(Duration::from_secs(1), relay.gone()).await.unwrap();
            }
            if mode == "pairs" {
                let page = format!("chrome-extension://{ID}/welcome.html#code=AB12");
                let bounds = json!({ "height": 1080, "left": 0, "top": 0, "width": 1920 });
                let want = [
                    ("Target.getTargets", json!(null)),
                    ("Target.createTarget", json!({ "url": page })),
                    ("Target.getTargets", json!(null)),
                    ("Target.closeTarget", json!({ "targetId": "P" })),
                    (
                        "Target.getTargets",
                        json!({ "filter": [{ "type": "page" }] }),
                    ),
                    ("Browser.getWindowForTarget", json!({ "targetId": "B" })),
                    (
                        "Browser.setWindowBounds",
                        json!({ "bounds": bounds, "windowId": 7 }),
                    ),
                ];
                let want = want.map(|(method, params)| format!("\"{method}\" {params}"));
                assert_eq!(*seen.lock().unwrap(), want);
            }
            for _ in 0..2 {
                assert!(relay.stop().await);
            }
            assert!(!state.exists());
            if let Some(server) = &relay.server {
                assert!(server.exited().await.is_some());
            }
            drop(held);
        }
    }

    /// Nothing may wait for the whole limit once the run has failed.
    #[tokio::test]
    async fn gives_up_without_its_server_or_its_run() {
        for (mode, interrupted, listens) in [
            ("dies", false, true),
            ("dies", false, false),
            ("deaf", true, false),
            ("waits", true, true),
        ] {
            println!("{mode} {interrupted} {listens}");
            let directory = tempfile::tempdir().unwrap();
            let (address, held) = port(listens);
            let mut relay = relay(directory.path(), address, mode);
            let interrupt = relay.interrupt.clone();
            let (mut browser, _) = chrome(false);
            let end = Instant::now() + Duration::from_secs(60);
            let connect = relay.connect(&mut browser, end);
            let interruption = async {
                sleep(Duration::from_millis(300)).await;
                if interrupted {
                    interrupt.cancel();
                }
            };
            let both = async { tokio::join!(connect, interruption).0 };
            assert!(!timeout(Duration::from_secs(5), both).await.unwrap());
            assert!(relay.stop().await);
            drop(held);
        }
    }

    /// A program that still writes can make the first deletion fail. A directory
    /// that comes late stands for it, because that race has no fixed outcome.
    #[tokio::test]
    async fn cleans_again_after_a_failure() {
        for comes in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let relay = relay(directory.path(), String::new(), "unused");
            let late = async {
                sleep(3 * POLL).await;
                if comes {
                    fs::create_dir(&relay.scratch).unwrap();
                    fs::write(relay.scratch.join("left"), "").unwrap();
                }
            };
            let both = async { tokio::join!(relay.clean(), late).0 };
            assert_eq!(timeout(2 * CLEAN_LIMIT, both).await.unwrap(), comes);
            if comes {
                assert_eq!(fs::read_dir(&relay.scratch).unwrap().count(), 0);
            }
        }
    }

    #[test]
    fn reads_the_code_of_browse() {
        assert_eq!(
            code("Pairing code: AB-12 (one minute)\n").as_deref(),
            Some("AB12")
        );
        for line in ["", "Pairing code: \n", "Another code: AB-12\n"] {
            assert_eq!(code(line), None);
        }
    }

    #[test]
    fn removes_what_the_scripts_left() {
        let kept = tempfile::tempdir().unwrap();
        let outside = kept.path().join("kept");
        let scratch = tempfile::tempdir().unwrap();
        let scratch = scratch.path();
        fs::write(&outside, "").unwrap();
        fs::create_dir_all(scratch.join("left/deep")).unwrap();
        fs::write(scratch.join("left/deep/file"), "").unwrap();
        fs::write(scratch.join(".hidden"), "").unwrap();
        symlink(&outside, scratch.join("link")).unwrap();
        symlink(kept.path(), scratch.join("folder")).unwrap();
        remove_own(scratch).unwrap();
        assert_eq!(fs::read_dir(scratch).unwrap().count(), 0);
        assert!(outside.exists());
        assert!(remove_own(&scratch.join("missing")).is_err());
    }
}
