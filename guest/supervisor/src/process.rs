//! Child processes of the supervisor.

use std::io;
use std::process::ExitStatus;
use std::time::Duration;

use rustix::process::{Pid, Signal, kill_process};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

/// How long a program may take to end after SIGTERM.
const PATIENCE: Duration = Duration::from_secs(2);

/// One child. Only the task that reaps it sends it signals, so none can go to
/// another process that has got its ID.
pub struct Process {
    signals: mpsc::UnboundedSender<Signal>,
    status: watch::Receiver<Option<ExitStatus>>,
}

impl Process {
    /// An interruption kills the child.
    pub fn start(mut command: Command, interrupt: &CancellationToken) -> io::Result<Self> {
        let mut child = command.kill_on_drop(true).spawn()?;
        let interrupt = interrupt.clone();
        let (signals, mut received) = mpsc::unbounded_channel();
        let (exited, status) = watch::channel(None);
        tokio::spawn(async move {
            let mut interrupted = false;
            let status = loop {
                let signal = tokio::select! {
                    status = child.wait() => break status,
                    Some(signal) = received.recv() => signal,
                    () = interrupt.cancelled(), if !interrupted => {
                        interrupted = true;
                        Signal::KILL
                    }
                };
                let id = child.id().and_then(|id| Pid::from_raw(id.cast_signed()));
                if let Some(id) = id {
                    let _ = kill_process(id, signal);
                }
            };
            exited.send_replace(status.ok());
        });
        Ok(Self { signals, status })
    }

    /// Waits for the end. There is no status if the system did not give one.
    pub async fn exited(&self) -> Option<ExitStatus> {
        let mut status = self.status.clone();
        let status = status.wait_for(Option::is_some).await.ok()?;
        *status
    }

    /// Lets the program remove its own files.
    pub async fn stop(&self) {
        let _ = self.signals.send(Signal::TERM);
        if timeout(PATIENCE, self.exited()).await.is_err() {
            self.kill().await;
        }
    }

    pub async fn kill(&self) {
        let _ = self.signals.send(Signal::KILL);
        self.exited().await;
    }
}
