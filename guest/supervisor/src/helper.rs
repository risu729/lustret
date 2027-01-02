//! The servers that Chrome needs beside it.

use std::error::Error;
use std::time::Duration;

use command_fds::{CommandFdExt, FdMapping};
use supervisor::{bus, screen};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::unix::pipe;
use tokio::process::Command;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, PropMode};
use x11rb::wrapper::ConnectionExt as _;

use crate::process::Process;
use crate::program;

/// The X server for Chrome's window. A headless Chrome calls itself
/// `HeadlessChrome` to every site. Selkies looks for it under the fixed number, so
/// it must not take another one.
pub fn xvfb() -> Command {
    let mut command = program("/usr/bin/Xvfb");
    command.args([screen::DISPLAY, "-displayfd", "3"]);
    let size = format!("{}x{}x24", screen::WIDTH, screen::HEIGHT);
    command.args(["-screen", "0", &size]);
    command.args(["-nolisten", "tcp", "-noreset"]);
    command
}

/// Xvfb names its number once it takes clients.
pub fn is_screen(line: &str) -> bool {
    screen::DISPLAY.strip_prefix(':') == Some(line)
}

/// Tells Chrome which part of the screen a taskbar leaves free, as a window manager
/// does. Chrome reads it when it starts. Only what a page can read depends on this,
/// so a failure is none of the start.
pub async fn reserve(limit: Duration) {
    // A server that stops answering ends this thread when it is stopped.
    let set = tokio::task::spawn_blocking(|| set_free_area(screen::DISPLAY));
    drop(timeout(limit, set).await);
}

/// The server keeps the properties after this connection, because it runs with
/// `-noreset`.
fn set_free_area(display: &str) -> Result<(), Box<dyn Error + Send + Sync>> {
    let (server, number) = x11rb::connect(Some(display))?;
    let root = server.setup().roots.get(number).ok_or("no screen")?.root;
    for (name, value) in [
        (
            "_NET_WORKAREA",
            &[0, 0, screen::WIDTH, screen::FREE_HEIGHT][..],
        ),
        // Chrome takes the area of this desktop.
        ("_NET_CURRENT_DESKTOP", &[0]),
    ] {
        let name = server.intern_atom(false, name.as_bytes())?.reply()?.atom;
        server
            .change_property32(PropMode::REPLACE, root, name, AtomEnum::CARDINAL, value)?
            .check()?;
    }
    Ok(())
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

/// Resolves once the server writes the expected line to fd 3, when it takes
/// clients.
pub async fn open(
    mut command: Command,
    interrupt: &CancellationToken,
    limit: Duration,
    ready: fn(&str) -> bool,
) -> Option<Process> {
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
    if matches!(read, Ok(Ok(_))) && line.strip_suffix('\n').is_some_and(ready) {
        return Some(server);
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
            "/usr/bin/Xvfb :0 -displayfd 3 -screen 0 1920x1080x24 -nolisten tcp -noreset"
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
            ("echo 0 >&3; exec sleep 60", true),
            // Selkies would look at another screen than Chrome's.
            ("echo 1 >&3; exec sleep 60", false),
            ("echo ../0 >&3; exec sleep 60", false),
            ("exec sleep 60", false),
            ("exit 1", false),
            ("trap '' TERM; echo 0 >&3; while :; do sleep 1; done", true),
        ] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            let limit = Duration::from_secs(1);
            let opened = open(command, &CancellationToken::new(), limit, is_screen).await;
            assert_eq!(opened.is_some(), want, "{script}");
            if let Some(server) = opened {
                server.stop().await;
                server.stop().await;
                assert!(server.exited().await.is_some());
            }
        }
    }
}
