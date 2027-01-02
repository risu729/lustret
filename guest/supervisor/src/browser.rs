//! Chrome's private debugging pipe.

use std::io;
use std::os::fd::OwnedFd;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use supervisor::share;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::pipe;
use tokio::time::{Instant, timeout_at};

/// A list of tabs can contain long addresses.
pub const FRAME_LIMIT: u64 = 16 << 20;

/// Nothing is known about the browser any more. The run fails.
#[derive(Debug, PartialEq, Eq)]
pub struct Lost;

pub struct Browser {
    commands: pipe::Sender,
    frames: BufReader<pipe::Receiver>,
    last: u64,
    /// The page that commands go to.
    session: Option<String>,
}

/// The ends for Chrome, which reads commands and writes frames.
pub struct Ends {
    pub commands: OwnedFd,
    pub frames: OwnedFd,
}

#[derive(Serialize)]
struct Request<'a> {
    id: u64,
    method: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<Value>,
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    session: Option<&'a str>,
}

#[derive(Deserialize)]
struct Frame {
    #[serde(default)]
    id: u64,
    method: Option<String>,
    error: Option<Value>,
    result: Option<Value>,
}

impl Frame {
    fn is_event(&self) -> bool {
        self.id == 0 && self.method.is_some()
    }
}

#[derive(Deserialize)]
pub struct Target {
    #[serde(rename = "targetId")]
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Targets {
    target_infos: Vec<Target>,
}

impl Browser {
    pub fn open() -> io::Result<(Self, Ends)> {
        let (commands, input) = pipe::pipe()?;
        let (output, frames) = pipe::pipe()?;
        let browser = Self {
            commands,
            frames: BufReader::with_capacity(64 << 10, frames),
            last: 0,
            session: None,
        };
        let ends = Ends {
            commands: input.into_blocking_fd()?,
            frames: output.into_blocking_fd()?,
        };
        Ok((browser, ends))
    }

    /// Reads one bounded frame, which ends with NUL.
    async fn receive(&mut self) -> Result<Frame, Lost> {
        let mut frame = Vec::new();
        let read = (&mut self.frames)
            .take(FRAME_LIMIT)
            .read_until(0, &mut frame)
            .await;
        let frame = frame
            .strip_suffix(&[0])
            .filter(|_| read.is_ok())
            .ok_or(Lost)?;
        serde_json::from_slice(frame).map_err(|_| Lost)
    }

    async fn ask(&mut self, method: &str, params: Option<Value>) -> Result<Option<Value>, Lost> {
        self.last += 1;
        let session = self.session.as_deref();
        let request = Request {
            id: self.last,
            method,
            params,
            session,
        };
        let mut command = serde_json::to_vec(&request).map_err(|_| Lost)?;
        command.push(0);
        self.commands.write_all(&command).await.map_err(|_| Lost)?;
        let mut frame = self.receive().await?;
        while frame.is_event() {
            frame = self.receive().await?;
        }
        if frame.id == self.last && frame.error.is_some() != frame.result.is_some() {
            Ok(frame.result)
        } else {
            Err(Lost)
        }
    }

    /// Expects exactly one reply to each fixed command. An end or another reply
    /// fails the run. Events are no answers: the owner can close a page that
    /// commands go to, and Chrome tells so at any moment. There is no result if
    /// Chrome refused the command.
    pub async fn exchange(
        &mut self,
        method: &str,
        params: Option<Value>,
        end: Instant,
    ) -> Result<Option<Value>, Lost> {
        timeout_at(end, self.ask(method, params))
            .await
            .unwrap_or(Err(Lost))
    }

    /// Fails the run if Chrome refuses the command, too.
    pub async fn call<T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: Option<Value>,
        end: Instant,
    ) -> Result<T, Lost> {
        let result = self.exchange(method, params, end).await?.ok_or(Lost)?;
        serde_json::from_value(result).map_err(|_| Lost)
    }

    async fn order(&mut self, method: &str, params: Value, end: Instant) -> Result<(), Lost> {
        self.call(method, Some(params), end)
            .await
            .map(|_: Value| ())
    }

    /// Whether Chrome has closed its end without another reply. A child that
    /// keeps the pipe open must also prevent a successful close.
    pub async fn ended(&mut self, end: Instant) -> bool {
        let rest = async {
            while !matches!(self.frames.fill_buf().await, Ok([])) {
                if !self.receive().await?.is_event() {
                    return Err(Lost);
                }
            }
            Ok(())
        };
        matches!(timeout_at(end, rest).await, Ok(Ok(())))
    }

    pub async fn product(&mut self, end: Instant) -> Result<String, Lost> {
        #[derive(Deserialize)]
        struct Version {
            product: String,
        }
        self.call("Browser.getVersion", None, end)
            .await
            .map(|Version { product }| product)
    }

    /// Without the mount a download would stay in a Container that nobody
    /// keeps.
    pub async fn keep_downloads(&mut self, end: Instant) -> Result<(), Lost> {
        let params = if share::mounted(share::OUTPUT, share::ROOT) {
            json!({ "behavior": "allow", "downloadPath": share::OUTPUT })
        } else {
            json!({ "behavior": "deny" })
        };
        self.order("Browser.setDownloadBehavior", params, end).await
    }

    /// Everything open whose address starts like this.
    pub async fn targets(&mut self, origin: &str, end: Instant) -> Result<Vec<Target>, Lost> {
        let mut found: Targets = self.call("Target.getTargets", None, end).await?;
        found
            .target_infos
            .retain(|target| target.url.starts_with(origin));
        Ok(found.target_infos)
    }

    /// Every open tab. The relay controls them at the same time.
    pub async fn pages(&mut self, end: Instant) -> Result<Vec<Target>, Lost> {
        let filter = json!({ "filter": [{ "type": "page" }] });
        let found: Targets = self.call("Target.getTargets", Some(filter), end).await?;
        Ok(found.target_infos)
    }

    pub async fn open_page(&mut self, address: &str, end: Instant) -> Result<(), Lost> {
        self.order("Target.createTarget", json!({ "url": address }), end)
            .await
    }

    /// The extension opens a page of its own on installation too. Its page for
    /// the pairing closes itself after that, so it can be gone before the
    /// command: Chrome then refuses to close it, which is no failure.
    pub async fn close_pages(&mut self, origin: &str, end: Instant) -> Result<(), Lost> {
        for target in self.targets(origin, end).await? {
            if target.kind == "page" {
                let params = json!({ "targetId": target.id });
                self.exchange("Target.closeTarget", Some(params), end)
                    .await?;
            }
        }
        Ok(())
    }

    /// The owner can have closed it before.
    pub async fn close_page(&mut self, id: &str, end: Instant) -> Result<(), Lost> {
        let params = json!({ "targetId": id });
        self.exchange("Target.closeTarget", Some(params), end)
            .await
            .map(drop)
    }

    /// Gives Chrome's window the whole screen. The flag for it would also apply
    /// to every small window that a site opens.
    pub async fn fill(&mut self, end: Instant) -> Result<(), Lost> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Window {
            window_id: i64,
        }
        // The extension's own pages may still be closing.
        let pages = self.targets("about:blank", end).await?;
        let first = json!({ "targetId": pages.first().ok_or(Lost)?.id });
        let window: Window = self
            .call("Browser.getWindowForTarget", Some(first), end)
            .await?;
        let bounds = json!({ "left": 0, "top": 0, "width": 1920, "height": 1080 });
        let params = json!({ "windowId": window.window_id, "bounds": bounds });
        self.order("Browser.setWindowBounds", params, end).await
    }

    /// Sends the next commands to this page.
    pub async fn attach(&mut self, page: &str, end: Instant) -> Result<String, Lost> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Attached {
            session_id: String,
        }
        let params = json!({ "targetId": page, "flatten": true });
        let attached: Attached = self
            .call("Target.attachToTarget", Some(params), end)
            .await?;
        self.session = Some(attached.session_id.clone());
        Ok(attached.session_id)
    }

    /// The session ends by itself with its page.
    pub async fn detach(&mut self, session: &str, end: Instant) -> Result<(), Lost> {
        self.session = None;
        let params = json!({ "sessionId": session });
        self.exchange("Target.detachFromTarget", Some(params), end)
            .await
            .map(drop)
    }

    /// Whether an expression resolved to true in the page.
    pub async fn evaluate(&mut self, expression: &str, end: Instant) -> Result<bool, Lost> {
        let params =
            json!({ "expression": expression, "awaitPromise": true, "returnByValue": true });
        let result = self.exchange("Runtime.evaluate", Some(params), end).await?;
        Ok(result.is_some_and(|result| result["result"]["value"] == true))
    }
}

/// Stands in for Chrome behind the pipe. The function gets each command and
/// returns the frames that answer it.
#[cfg(test)]
pub fn answered(mut answer: impl FnMut(Value) -> Vec<String> + Send + 'static) -> Browser {
    use std::io::{BufRead, Write};
    let (browser, ends) = Browser::open().unwrap();
    std::thread::spawn(move || {
        let commands = std::io::BufReader::new(std::fs::File::from(ends.commands));
        let mut frames = std::fs::File::from(ends.frames);
        for command in commands.split(0) {
            let reply = answer(serde_json::from_slice(&command.unwrap()).unwrap());
            let reply: String = reply.into_iter().map(|frame| frame + "\0").collect();
            if frames.write_all(reply.as_bytes()).is_err() {
                return;
            }
        }
    });
    browser
}
