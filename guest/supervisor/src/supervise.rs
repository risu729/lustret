//! One run of Chrome, from its start to a confirmed end.

use std::path::Path;
use std::time::Duration;

use command_fds::{CommandFdExt, FdMapping};
use tokio::io::{AsyncBufRead, AsyncWrite};
use tokio::process::Command;
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

use crate::browser::Browser;
use crate::process::Process;
use crate::relay::Companion;
use crate::{line, reset, say, unlocked};

pub struct Run<'a> {
    pub command: Command,
    pub profile: &'a Path,
    pub product: &'a str,
    pub limit: Duration,
    pub interrupt: &'a CancellationToken,
}

/// A request of the controller, which names each with a fresh UUID. Only a
/// reply repeating it can confirm that request.
#[derive(Debug, PartialEq, Eq)]
enum Order {
    Close { id: String },
    Clear { id: String, domain: String },
}

fn parsed(line: &str) -> Option<Order> {
    let mut words = line.split(' ');
    let (verb, id, domain) = (words.next()?, words.next()?, words.next());
    let named = id.len() == 36
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-'));
    if !named || words.next().is_some() {
        return None;
    }
    let id = id.to_owned();
    match (verb, domain) {
        ("close", None) => Some(Order::Close { id }),
        ("clear", Some(domain)) => {
            let known = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'z' | b'.' | b'-');
            let valid = (1..=253).contains(&domain.len()) && domain.bytes().all(known);
            valid.then(|| Order::Clear {
                id,
                domain: domain.to_owned(),
            })
        }
        _ => None,
    }
}

/// Returns whether Chrome and its driver ended as the controller asked, so that
/// the profile is worth saving.
pub async fn supervise(
    mut run: Run<'_>,
    driver: &mut impl Companion,
    input: &mut (impl AsyncBufRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> bool {
    if !unlocked(run.profile) {
        return false;
    }
    let Ok((mut browser, ends)) = Browser::open() else {
        return false;
    };
    // Chrome reads fd 3 and writes fd 4.
    let ends = [(ends.commands, 3), (ends.frames, 4)].map(|(parent_fd, child_fd)| FdMapping {
        parent_fd,
        child_fd,
    });
    let mut command = std::mem::replace(&mut run.command, Command::new(""));
    if command.fd_mappings(ends.into()).is_err() {
        return false;
    }
    let Ok(chrome) = Process::start(command, run.interrupt) else {
        return false;
    };
    let closed = attend(&run, &mut browser, &chrome, driver, input, output).await;
    driver.stop().await;
    drop(browser);
    // Failure path only. The guest must be discarded even if cleanup works.
    chrome.kill().await;
    closed
}

async fn attend(
    run: &Run<'_>,
    browser: &mut Browser,
    chrome: &Process,
    driver: &mut impl Companion,
    input: &mut (impl AsyncBufRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> bool {
    let end = || Instant::now() + run.limit;
    if browser.product(end()).await.as_deref() != Ok(run.product)
        || browser.keep_downloads(end()).await.is_err()
        || !driver.connect(browser, end()).await
        || !say(output, "started").await
    {
        return false;
    }
    let id = loop {
        let order = tokio::select! {
            _ = chrome.exited() => return false,
            () = driver.gone() => None,
            line = line(input) => line.as_deref().and_then(parsed),
        };
        match order {
            Some(Order::Clear { id, domain }) => {
                let Ok(gone) = reset::clear(browser, &domain).await else {
                    return false;
                };
                let verdict = if gone { "cleared" } else { "failed" };
                if !say(output, &format!("{verdict} {id}")).await {
                    return false;
                }
            }
            Some(Order::Close { id }) => break Some(id),
            None => break None,
        }
    };
    // Try to close on a lost controller or driver too, without authorizing a
    // save.
    let stopped = driver.stop().await;
    let end = end();
    if browser
        .call::<serde_json::Value>("Browser.close", None, end)
        .await
        .is_err()
    {
        return false;
    }
    let Ok(status) = timeout_at(end, chrome.exited()).await else {
        return false;
    };
    let Some(id) = id else {
        return false;
    };
    stopped
        && status.is_some_and(|status| status.success())
        && unlocked(run.profile)
        // An extra reply can arrive after the acknowledgment.
        && browser.ended(end).await
        && driver.clean().await
        && say(output, &format!("closed {id}")).await
}

#[cfg(test)]
mod tests {
    use std::fs::{self, DirBuilder, File, OpenOptions};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::fs::DirBuilderExt;
    use std::process::Stdio;
    use std::thread::sleep;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::browser::FRAME_LIMIT;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    /// The other tests run this one alone in a child, with the descriptors of
    /// Chrome.
    #[test]
    fn stands_in_for_chrome() {
        let Ok(mode) = std::env::var("LUSTRET_TEST_CHILD") else {
            return;
        };
        let mut input = BufReader::new(File::open("/proc/self/fd/3").unwrap());
        let mut output = OpenOptions::new()
            .write(true)
            .open("/proc/self/fd/4")
            .unwrap();
        let expect = |input: &mut BufReader<File>, want: &str| {
            let mut command = Vec::new();
            input.read_until(0, &mut command).unwrap();
            assert_eq!(command.strip_suffix(&[0]).unwrap(), want.as_bytes());
        };
        let mut reply = |frame: &str| output.write_all(format!("{frame}\0").as_bytes()).unwrap();
        expect(&mut input, r#"{"id":1,"method":"Browser.getVersion"}"#);
        let version = r#"{"id":1,"result":{"product":"Chrome/1"}}"#;
        match mode.as_str() {
            "malformed" => reply("{"),
            "event" => {
                reply(r#"{"method":"Synthetic.event"}"#);
                reply(version);
            }
            "only an event" => reply(r#"{"method":"Synthetic.event"}"#),
            "wrong ID" => reply(&version.replace("\"id\":1", "\"id\":2")),
            "wrong version" => reply(&version.replace("Chrome/1", "Chrome/2")),
            "oversized" => {
                let spaces = usize::try_from(FRAME_LIMIT).unwrap() + (64 << 10);
                reply(&(" ".repeat(spaces) + version));
            }
            "silent" => {
                input.read_to_end(&mut Vec::new()).unwrap();
                return;
            }
            _ => reply(version),
        }
        // The test has no mount.
        let params = r#"{"behavior":"deny"}"#;
        let method = "Browser.setDownloadBehavior";
        expect(
            &mut input,
            &format!(r#"{{"id":2,"method":"{method}","params":{params}}}"#),
        );
        if mode == "download error" {
            reply(r#"{"id":2,"error":{"code":1}}"#);
            return;
        }
        reply(r#"{"id":2,"result":{}}"#);
        if mode == "early exit" {
            return;
        }
        expect(&mut input, r#"{"id":3,"method":"Browser.close"}"#);
        match mode.as_str() {
            "close error" => {
                reply(r#"{"id":3,"error":{"code":1},"result":{}}"#);
                return;
            }
            "missing reply" => return,
            "left lock" => std::os::unix::fs::symlink("missing", "SingletonLock").unwrap(),
            // It inherits the pipe.
            "held pipe" => drop(
                std::process::Command::new("/bin/sleep")
                    .arg("2")
                    .spawn()
                    .unwrap(),
            ),
            _ => {}
        }
        reply(r#"{"id":3,"result":{}}"#);
        match mode.as_str() {
            "nonzero" => std::process::exit(3),
            "late event" => reply(r#"{"method":"Synthetic.event"}"#),
            "late reply" => {
                sleep(Duration::from_millis(40));
                reply(r#"{"id":4,"result":{}}"#);
            }
            "still running" => drop(input.read_to_end(&mut Vec::new())),
            _ => {}
        }
    }

    /// Stands in for browse where only Chrome matters.
    #[derive(Clone, Copy, PartialEq)]
    enum Driver {
        Fine,
        /// A profile is only worth saving after both programs ended as asked.
        Unstoppable,
        /// The next task must not find what a script left.
        Dirty,
        Lost,
    }

    impl Companion for Driver {
        fn connect(&mut self, _: &mut Browser, _: Instant) -> impl Future<Output = bool> {
            std::future::ready(true)
        }
        async fn gone(&self) {
            if *self != Self::Lost {
                std::future::pending::<()>().await;
            }
        }
        fn stop(&self) -> impl Future<Output = bool> {
            std::future::ready(*self != Self::Unstoppable)
        }
        fn clean(&self) -> impl Future<Output = bool> {
            std::future::ready(*self != Self::Dirty)
        }
    }

    struct Trial {
        root: tempfile::TempDir,
        product: &'static str,
        interrupt: CancellationToken,
    }

    impl Trial {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            DirBuilder::new()
                .mode(0o700)
                .create(root.path().join("profile"))
                .unwrap();
            Self {
                root,
                product: "Chrome/1",
                interrupt: CancellationToken::new(),
            }
        }

        fn lock(&self) -> std::path::PathBuf {
            self.root.path().join("profile/SingletonLock")
        }

        async fn run(
            &self,
            mode: &str,
            mut driver: Driver,
            input: &mut (impl AsyncBufRead + Unpin),
            output: &mut (impl AsyncWrite + Unpin),
        ) -> bool {
            let profile = &self.root.path().join("profile");
            let mut command = Command::new(std::env::current_exe().unwrap());
            command.args(["--exact", "supervise::tests::stands_in_for_chrome"]);
            command
                .env_clear()
                .env("LUSTRET_TEST_CHILD", mode)
                .current_dir(profile);
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let Self {
                product, interrupt, ..
            } = self;
            let limit = Duration::from_secs(1);
            let run = Run {
                command,
                profile,
                product,
                limit,
                interrupt,
            };
            supervise(run, &mut driver, input, output).await
        }
    }

    #[tokio::test]
    async fn confirms_only_a_clean_close() {
        let close = &format!("close {ID}\n");
        let closed = &format!("started\nclosed {ID}\n");
        for (mode, input, want) in [
            ("clean", close, closed.as_str()),
            ("download error", close, ""),
            ("malformed", close, ""),
            ("event", close, closed.as_str()),
            ("late event", close, closed.as_str()),
            ("only an event", close, ""),
            ("wrong ID", close, ""),
            ("wrong version", close, ""),
            ("oversized", close, ""),
            ("silent", close, ""),
            ("close error", close, "started\n"),
            ("missing reply", close, "started\n"),
            ("nonzero", close, "started\n"),
            ("late reply", close, "started\n"),
            ("held pipe", close, "started\n"),
            ("still running", close, "started\n"),
            ("left lock", close, "started\n"),
            ("lost input", &String::new(), "started\n"),
            ("truncated input", &close.trim_end().to_owned(), "started\n"),
            ("unnamed input", &"close\n".to_owned(), "started\n"),
            (
                "unknown input",
                &close.replace("close", "other"),
                "started\n",
            ),
            ("unterminated input", &close.replace('\n', "0"), "started\n"),
            ("unsafe input", &close.replacen('-', "\n", 1), "started\n"),
        ] {
            println!("{mode}");
            let trial = Trial::new();
            let mut output = Vec::new();
            let mut input = input.as_bytes();
            let done = trial.run(mode, Driver::Fine, &mut input, &mut output).await;
            assert_eq!(done, want == closed);
            assert_eq!(String::from_utf8(output).unwrap(), want);
            // It stays where it was.
            assert_eq!(
                fs::symlink_metadata(trial.lock()).is_ok(),
                mode == "left lock"
            );
        }
    }

    #[tokio::test]
    async fn does_not_start_on_a_locked_profile() {
        let trial = Trial::new();
        fs::write(trial.lock(), "").unwrap();
        let input = format!("close {ID}\n");
        let mut output = Vec::new();
        assert!(
            !trial
                .run("clean", Driver::Fine, &mut input.as_bytes(), &mut output)
                .await
        );
        assert_eq!(output, b"");
    }

    /// The controller stays, so the end of Chrome must wake the supervisor.
    #[tokio::test]
    async fn notices_the_end_of_chrome() {
        for mode in ["early exit", "interrupted"] {
            println!("{mode}");
            let trial = Trial::new();
            let (input, _controller) = tokio::io::duplex(64);
            let mut input = tokio::io::BufReader::new(input);
            let (mut output, mut report) = tokio::io::duplex(64);
            let run = async {
                let closed = trial.run(mode, Driver::Fine, &mut input, &mut output).await;
                output.shutdown().await.unwrap();
                closed
            };
            let watch = async {
                let mut started = [0; 8];
                report.read_exact(&mut started).await.unwrap();
                assert_eq!(&started, b"started\n");
                if mode == "interrupted" {
                    trial.interrupt.cancel();
                }
                let mut rest = Vec::new();
                report.read_to_end(&mut rest).await.unwrap();
                assert_eq!(rest, b"");
            };
            let both = async { tokio::join!(run, watch).0 };
            assert!(
                !tokio::time::timeout(Duration::from_secs(5), both)
                    .await
                    .unwrap()
            );
        }
    }

    #[tokio::test]
    async fn does_not_confirm_a_lost_driver() {
        for driver in [Driver::Unstoppable, Driver::Dirty, Driver::Lost] {
            let trial = Trial::new();
            let (input, mut controller) = tokio::io::duplex(64);
            if driver != Driver::Lost {
                controller
                    .write_all(format!("close {ID}\n").as_bytes())
                    .await
                    .unwrap();
            }
            let mut input = tokio::io::BufReader::new(input);
            let mut output = Vec::new();
            assert!(!trial.run("clean", driver, &mut input, &mut output).await);
            assert_eq!(output, b"started\n");
        }
    }

    #[tokio::test]
    async fn stops_at_the_first_input_that_is_no_order() {
        let clear = || Order::Clear {
            id: ID.to_owned(),
            domain: "a-b.example.test".to_owned(),
        };
        let close = Order::Close { id: ID.to_owned() };
        let long = "a".repeat(600);
        for (input, want) in [
            (
                format!("clear {ID} a-b.example.test\nclose {ID}\n"),
                vec![clear(), close],
            ),
            (format!("clear {ID}\n"), vec![]),
            (format!("clear {ID} \n"), vec![]),
            (format!("clear {ID} a.test b.test\n"), vec![]),
            (format!("clear {ID} A.test\n"), vec![]),
            (format!("clear {ID} a.test'\n"), vec![]),
            (format!("close {ID} a.test\n"), vec![]),
            (format!("close {ID}\r\n"), vec![]),
            (format!("clear {ID} {long}\n"), vec![]),
            (
                format!("clear {ID} a-b.example.test\nother\n"),
                vec![clear()],
            ),
        ] {
            let mut text = input.as_bytes();
            let mut got = Vec::new();
            while let Some(order) = line(&mut text).await.as_deref().and_then(parsed) {
                got.push(order);
            }
            assert_eq!(got, want, "{input:?}");
        }
    }
}
