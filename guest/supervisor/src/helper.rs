//! The servers that Chrome needs beside it.

use std::time::Duration;

use command_fds::{CommandFdExt, FdMapping};
use supervisor::bus;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::unix::pipe;
use tokio::process::Command;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::process::Process;
use crate::program;

/// The X server for Chrome's window, in a common desktop size. A headless
/// Chrome calls itself `HeadlessChrome` to every site.
pub fn xvfb() -> Command {
    let mut command = program("/usr/bin/Xvfb");
    command.args(["-displayfd", "3", "-screen", "0", "1920x1080x24"]);
    command.args(["-nolisten", "tcp", "-noreset"]);
    command
}

/// The number that Xvfb takes for its screen.
pub fn is_screen(line: &str) -> bool {
    (1..=3).contains(&line.len()) && line.bytes().all(|byte| byte.is_ascii_digit())
}

/// The bus where Selkies takes over Chrome's file dialogs.
pub fn session_bus() -> Command {
    let mut command = program(bus::PROGRAM);
    command.arg(format!("--config-file={}", bus::CONFIG));
    command.args(["--print-address=3", "--nofork", "--nopidfile"]);
    command
}

pub fn is_bus(line: &str) -> bool {
    let guid = line
        .strip_prefix(bus::ADDRESS)
        .and_then(|rest| rest.strip_prefix(",guid="));
    guid.is_some_and(|guid| guid.len() == 32 && guid.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// Also returns the line that the server writes to fd 3 once it takes clients.
pub async fn open(
    mut command: Command,
    interrupt: &CancellationToken,
    limit: Duration,
    ready: fn(&str) -> bool,
) -> Option<(Process, String)> {
    let (write, read) = pipe::pipe().ok()?;
    let write = write.into_blocking_fd().ok()?;
    command
        .fd_mappings(vec![FdMapping {
            parent_fd: write,
            child_fd: 3,
        }])
        .ok()?;
    let server = Process::start(command, interrupt).ok()?;
    let mut line = String::new();
    let mut read = BufReader::new(read).take(256);
    let read = timeout(limit, read.read_line(&mut line)).await;
    let line = line.strip_suffix('\n').filter(|line| ready(line));
    if let (Some(line), Ok(Ok(_))) = (line, read) {
        return Some((server, line.to_owned()));
    }
    server.stop().await;
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(command: &Command) -> String {
        let command = command.as_std();
        assert_eq!(command.get_current_dir().unwrap(), "/home/guest");
        let words = std::iter::once(command.get_program()).chain(command.get_args());
        words
            .map(|word| word.to_str().unwrap())
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn starts_fixed_servers() {
        assert_eq!(
            line(&xvfb()),
            "/usr/bin/Xvfb -displayfd 3 -screen 0 1920x1080x24 -nolisten tcp -noreset"
        );
        assert_eq!(
            line(&session_bus()),
            "/usr/bin/dbus-daemon --config-file=/opt/lustret/bus.conf --print-address=3 \
             --nofork --nopidfile"
        );
    }

    #[test]
    fn expects_one_bus_address() {
        let guid = "guid=0123456789abcdef0123456789abcdef";
        assert!(is_bus(&format!("unix:path=/tmp/lustret-bus/socket,{guid}")));
        assert!(!is_bus(&format!("unix:path=/tmp/other,{guid}")));
        assert!(!is_bus("unix:path=/tmp/lustret-bus/socket,guid=0"));
    }

    #[tokio::test]
    async fn waits_for_a_server() {
        for (script, want) in [
            ("echo 7 >&3; exec sleep 60", Some("7")),
            ("echo ../7 >&3; exec sleep 60", None),
            ("exec sleep 60", None),
            ("exit 1", None),
            (
                "trap '' TERM; echo 7 >&3; while :; do sleep 1; done",
                Some("7"),
            ),
        ] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            let limit = Duration::from_secs(1);
            let opened = open(command, &CancellationToken::new(), limit, is_screen).await;
            assert_eq!(
                opened.as_ref().map(|(_, line)| line.as_str()),
                want,
                "{script}"
            );
            if let Some((server, _)) = opened {
                server.stop().await;
                server.stop().await;
                assert!(server.exited().await.is_some());
            }
        }
    }
}
