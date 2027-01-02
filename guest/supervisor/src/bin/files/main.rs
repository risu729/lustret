//! Carries the files of the task between its folders here and the runtime, which
//! keeps them. One order comes as a line of JSON on the standard input. The
//! program also ends once that input does, so nobody has to find and kill it.

use std::error::Error;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::pin::{Pin, pin};
use std::process::ExitCode;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::header::{CONTENT_LENGTH, ETAG};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use rustix::fs::OFlags;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use supervisor::share;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio::time::{Instant, timeout, timeout_at};

/// The runtime answers on this name for the task of this Container. No packet
/// with it leaves the machine.
const RUNTIME: &str = "http://files.lustret.internal";
/// What this program knows and what has not arrived completely. No script can
/// write here, and it is on the same file system as the folders.
const STATE: &str = "/var/lib/lustret/files";
/// How many files a task lists.
const LIMIT: usize = 100;
/// A longer file goes in parts of this size. One that fails is then sent again
/// alone, and several go at once.
const PART: u64 = 32 << 20;
const REQUESTS: usize = 6;
const PIECE: u64 = 256 << 10;
/// How long a request may stand still. One that never ends would hold up every
/// later order.
const PATIENCE: Duration = Duration::from_secs(60);
/// Far more than any order or answer has.
const TEXT: usize = 4 << 20;
/// Chrome writes under the first ending and renames the file once it is complete.
/// Before it has chosen a name it uses the first beginning. Selkies does the same
/// with what the owner sends, and a part stays if the owner leaves too early.
const ENDINGS: [&str; 1] = [".crdownload"];
const BEGINNINGS: [&str; 2] = [".com.google.Chrome.", ".selkies-upload-"];

type Failure = Box<dyn Error + Send + Sync>;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum Order {
    /// Get these files, such as `in/<folder>/<name>`, unless they are here.
    Fetch(Vec<String>),
    /// Give the runtime every complete file that it does not have yet. It has
    /// an older file under each name in hold, which has not arrived here yet.
    Store { hold: Vec<String> },
    /// Delete everything, so that no copy of the disk contains it.
    Clear {},
}

/// What has become of one file. Each is a line of the output as soon as it is
/// known, because another file can take much longer.
#[derive(Debug, Serialize)]
struct Line {
    path: String,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase", tag = "state")]
enum Outcome {
    /// It is here now.
    Here,
    /// The runtime has this version.
    Stored { bytes: u64, etag: String },
    /// Nobody has it, or it changes at the moment.
    Missing,
    /// A later order should try again.
    Failed,
}

/// Changes with every change of the file.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Version {
    inode: u64,
    bytes: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Version {
    fn of(found: &Metadata) -> Self {
        Self {
            inode: found.ino(),
            bytes: found.size(),
            modified: (found.mtime(), found.mtime_nsec()),
            changed: (found.ctime(), found.ctime_nsec()),
        }
    }
}

/// A file as the runtime has it.
#[derive(Serialize, Deserialize)]
struct Known {
    version: Version,
    etag: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    part_number: u64,
    etag: String,
}

#[derive(Deserialize)]
struct Taken {
    etag: String,
}

#[derive(Deserialize)]
struct Begun {
    upload: String,
}

/// When a request has last taken a piece of its body.
#[derive(Clone)]
struct Moved(Arc<Mutex<Instant>>);

impl Moved {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(Instant::now())))
    }

    fn at(&self) -> Instant {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn now(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
    }
}

/// A range of a file as the body of a request. The memory it needs does not
/// depend on its length. The disk is local, so a read does not wait long.
struct Range {
    file: Arc<File>,
    at: u64,
    left: u64,
    moved: Moved,
}

type Sent = Either<Full<Bytes>, Range>;

impl Body for Range {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        if self.left == 0 {
            return Poll::Ready(None);
        }
        self.moved.now();
        let size = usize::try_from(self.left.min(PIECE)).expect("a piece fits");
        let mut piece = vec![0; size];
        // A file that became shorter breaks the request, so nobody keeps a part.
        let read = self.file.read_exact_at(&mut piece, self.at);
        self.at += size as u64;
        self.left -= size as u64;
        Poll::Ready(Some(read.map(|()| Frame::data(piece.into()))))
    }

    fn is_end_stream(&self) -> bool {
        self.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

fn escaped(text: &str) -> String {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte);
    let escape = |byte| {
        if plain(byte) {
            char::from(byte).into()
        } else {
            format!("%{byte:02X}")
        }
    };
    text.bytes().map(escape).collect()
}

/// Whether a path of the runtime names a file in one of the two folders.
fn named(path: &str) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    let plain = parts
        .iter()
        .all(|part| !matches!(*part, "" | "." | "..") && !part.contains('\0'));
    plain && matches!(parts[..], ["in", _, _] | ["out", _])
}

fn complete(name: &str) -> bool {
    !ENDINGS.iter().any(|end| name.ends_with(end))
        && !BEGINNINGS.iter().any(|start| name.starts_with(start))
}

/// Opens only a regular file. Whatever else has the name by now is not followed
/// and cannot make this wait.
fn open(path: &Path) -> io::Result<Option<File>> {
    let flags = (OFlags::NOFOLLOW | OFlags::NONBLOCK).bits().cast_signed();
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(flags)
        .open(path)?;
    Ok(file.metadata()?.is_file().then_some(file))
}

struct Files {
    /// Has `in` and `out`.
    root: PathBuf,
    state: PathBuf,
    runtime: String,
    client: Client<HttpConnector, Sent>,
    requests: Semaphore,
    part: u64,
    patience: Duration,
}

impl Files {
    fn new(root: &Path, state: &Path, runtime: &str) -> io::Result<Self> {
        let files = Self {
            root: root.into(),
            state: state.into(),
            runtime: runtime.into(),
            client: Client::builder(TokioExecutor::new()).build(HttpConnector::new()),
            requests: Semaphore::new(REQUESTS),
            part: PART,
            patience: PATIENCE,
        };
        for directory in [files.known(), files.partial()] {
            private(&directory)?;
        }
        Ok(files)
    }

    /// One note for each file that the runtime has, under the name of the file.
    fn known(&self) -> PathBuf {
        self.state.join("known")
    }

    fn partial(&self) -> PathBuf {
        self.state.join("partial")
    }

    /// The answer, or none if the runtime does not have or take it. A connection
    /// can break and the storage can fail for a moment, so try twice.
    async fn ask(
        &self,
        method: Method,
        path: &str,
        body: impl Fn(&Moved) -> Sent,
    ) -> Result<Option<Response<Incoming>>, Failure> {
        let mut last = None;
        for _ in 0..2 {
            let moved = Moved::new();
            let body = body(&moved);
            let mut request = Request::builder()
                .method(method.clone())
                .uri(format!("{}/{path}", self.runtime));
            // Also for an empty file, where the client leaves it out.
            if let Some(length) = body.size_hint().exact().filter(|_| method == Method::PUT) {
                request = request.header(CONTENT_LENGTH, length);
            }
            let request = request.body(body)?;
            let answer = self.moving(&moved, self.client.request(request)).await;
            match answer.and_then(|answer| Ok(answer?)) {
                Ok(answer) if answer.status().is_server_error() => {
                    last = Some(answer.status().as_str().into());
                }
                Ok(answer) => {
                    return Ok(Some(answer).filter(|answer| answer.status() == StatusCode::OK));
                }
                Err(error) => last = Some(error),
            }
        }
        Err(last.unwrap_or_else(|| "unanswered".into()))
    }

    /// Gives up on a request that stands still.
    async fn moving<T>(
        &self,
        moved: &Moved,
        request: impl Future<Output = T>,
    ) -> Result<T, Failure> {
        let mut request = pin!(request);
        loop {
            let end = moved.at() + self.patience;
            match timeout_at(end, &mut request).await {
                Ok(answer) => return Ok(answer),
                Err(late) if moved.at() + self.patience <= Instant::now() => {
                    return Err(late.into());
                }
                Err(_) => {}
            }
        }
    }

    /// Asks for a change. A refusal is a failure here.
    async fn change<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: impl Fn(&Moved) -> Sent,
    ) -> Result<T, Failure> {
        let _turn = self.requests.acquire().await?;
        let answer = self.ask(method, path, body).await?.ok_or("refused")?;
        let text = Limited::new(answer.into_body(), TEXT).collect();
        let text = timeout(self.patience, text).await??;
        Ok(serde_json::from_slice(&text.to_bytes())?)
    }

    /// Gets one file. None if the runtime does not have it, which is so while
    /// its upload has not ended.
    async fn fetch(&self, path: &str) -> Result<Outcome, Failure> {
        if !named(path) {
            return Err("unknown folder".into());
        }
        let target = self.root.join(path);
        // An order that was cut has got it already.
        let found = fs::symlink_metadata(&target).map(|found| Version::of(&found));
        let noted = path
            .strip_prefix("out/")
            .and_then(|name| self.recall(name))
            .map(|known| known.version);
        if noted.is_some() && noted == found.ok() {
            return Ok(Outcome::Here);
        }
        let _turn = self.requests.acquire().await?;
        let address: Vec<_> = path.split('/').map(escaped).collect();
        let none = |_: &Moved| Either::Left(Full::default());
        let Some(answer) = self.ask(Method::GET, &address.join("/"), none).await? else {
            return Ok(Outcome::Missing);
        };
        let etag = answer.headers().get(ETAG).ok_or("no version")?;
        let etag = etag.to_str()?.trim_matches('"').to_owned();
        let mut partial = tempfile::NamedTempFile::new_in(self.partial())?;
        let mut body = answer.into_body();
        // The body ends with an error if it is shorter than announced.
        while let Some(frame) = timeout(self.patience, body.frame()).await? {
            if let Ok(data) = frame?.into_data() {
                partial.write_all(&data)?;
            }
        }
        if let Some(name) = path.strip_prefix("out/") {
            let (file, given) = placed(partial, &self.root.join("out"), name)?;
            if given == name {
                let version = Version::of(&file.metadata()?);
                self.remember(name, &Known { version, etag })?;
            }
        } else {
            private(target.parent().ok_or("no folder")?)?;
            partial.persist(&target)?;
        }
        Ok(Outcome::Here)
    }

    fn fetch_all(self: &Arc<Self>, paths: Vec<String>) -> JoinSet<Line> {
        let mut works = JoinSet::new();
        for path in paths {
            let files = Arc::clone(self);
            works.spawn(async move {
                let outcome = files.fetch(&path).await.unwrap_or(Outcome::Failed);
                Line { path, outcome }
            });
        }
        works
    }

    fn remember(&self, name: &str, known: &Known) -> Result<(), Failure> {
        let mut note = tempfile::NamedTempFile::new_in(self.partial())?;
        serde_json::to_writer(&mut note, known)?;
        note.persist(self.known().join(name))?;
        Ok(())
    }

    fn recall(&self, name: &str) -> Option<Known> {
        serde_json::from_slice(&fs::read(self.known().join(name)).ok()?).ok()
    }

    /// Sends a file unless the runtime has this version.
    async fn store(self: &Arc<Self>, name: &str) -> Result<Outcome, Failure> {
        let path = self.root.join("out").join(name);
        let file = match open(&path) {
            Ok(Some(file)) => file,
            Ok(None) => return Ok(Outcome::Missing),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Outcome::Missing);
            }
            Err(error) => return Err(error.into()),
        };
        let version = Version::of(&file.metadata()?);
        let bytes = version.bytes;
        if let Some(known) = self.recall(name).filter(|known| known.version == version) {
            let etag = known.etag;
            return Ok(Outcome::Stored { bytes, etag });
        }
        let etag = self.send(name, Arc::new(file), bytes).await?;
        // Also if the name belongs to another file by now.
        let now = fs::symlink_metadata(&path).map(|found| Version::of(&found));
        if now.ok() != Some(version) {
            return Ok(Outcome::Missing);
        }
        let known = Known { version, etag };
        self.remember(name, &known)?;
        let etag = known.etag;
        Ok(Outcome::Stored { bytes, etag })
    }

    async fn send(
        self: &Arc<Self>,
        name: &str,
        file: Arc<File>,
        bytes: u64,
    ) -> Result<String, Failure> {
        let path = format!("out/{}", escaped(name));
        let range = |at: u64| {
            let (file, left) = (Arc::clone(&file), (bytes - at).min(self.part));
            move |moved: &Moved| {
                let (file, moved) = (Arc::clone(&file), moved.clone());
                Either::Right(Range {
                    file,
                    at,
                    left,
                    moved,
                })
            }
        };
        if bytes <= self.part {
            let Taken { etag } = self.change(Method::PUT, &path, range(0)).await?;
            return Ok(etag);
        }
        let none = |_: &Moved| Either::Left(Full::default());
        // With the whole size, so that one that is too long is refused at once.
        let begin = format!("{path}?uploads={bytes}");
        let Begun { upload } = self.change(Method::POST, &begin, none).await?;
        let whole = format!("{path}?upload={}", escaped(&upload));
        let sent = async {
            let mut works = JoinSet::new();
            for index in 0..bytes.div_ceil(self.part) {
                let (files, body, part_number) =
                    (Arc::clone(self), range(index * self.part), index + 1);
                let part = format!("{whole}&part={part_number}");
                works.spawn(async move {
                    let Taken { etag } = files.change(Method::PUT, &part, body).await?;
                    Ok::<_, Failure>(Part { part_number, etag })
                });
            }
            let mut parts = Vec::new();
            // The first failure also ends the others.
            while let Some(part) = works.join_next().await {
                parts.push(part??);
            }
            parts.sort_by_key(|part| part.part_number);
            let parts = Bytes::from(serde_json::to_vec(&parts)?);
            let list = |_: &Moved| Either::Left(Full::new(parts.clone()));
            let Taken { etag } = self.change(Method::POST, &whole, list).await?;
            Ok(etag)
        };
        let sent = sent.await;
        if sent.is_err() {
            // The storage deletes the parts after some days if this fails too.
            let _ = self.ask(Method::DELETE, &whole, none).await;
        }
        sent
    }

    fn store_all(self: &Arc<Self>, hold: &[String]) -> io::Result<JoinSet<Line>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(self.root.join("out"))? {
            let entry = entry?;
            // The runtime could not name any other one.
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if complete(&name) && entry.file_type().is_ok_and(|kind| kind.is_file()) {
                names.push(name);
            }
        }
        names.sort();
        let mut works = JoinSet::new();
        for name in names.into_iter().take(LIMIT) {
            let files = Arc::clone(self);
            // Sending it would replace the older file, which is nowhere else.
            let waits = hold.contains(&name);
            works.spawn(async move {
                let outcome = if waits {
                    Outcome::Failed
                } else {
                    files.store(&name).await.unwrap_or(Outcome::Failed)
                };
                let path = format!("out/{name}");
                Line { path, outcome }
            });
        }
        Ok(works)
    }

    /// The folders themselves stay.
    fn clear(&self) -> io::Result<()> {
        for directory in [
            self.root.join("in"),
            self.root.join("out"),
            self.state.clone(),
        ] {
            for entry in fs::read_dir(directory)? {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    fs::remove_dir_all(entry.path())?;
                } else {
                    fs::remove_file(entry.path())?;
                }
            }
        }
        Ok(())
    }
}

/// Makes a directory that only the guest can enter.
fn private(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}

/// Gives a complete file of an earlier browser its name, and returns that. Chrome
/// can have used the name already. Then it gets another one in Chrome's way,
/// because a script may look for the newer file where Chrome has put it.
fn placed(
    mut partial: tempfile::NamedTempFile,
    folder: &Path,
    name: &str,
) -> io::Result<(File, String)> {
    let (stem, ending) = match name.rfind('.') {
        Some(at) if at > 0 => name.split_at(at),
        _ => (name, ""),
    };
    let mut given = name.to_owned();
    for number in 1..=LIMIT {
        match partial.persist_noclobber(folder.join(&given)) {
            Ok(file) => return Ok((file, given)),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                partial = error.file;
            }
            Err(error) => return Err(error.error),
        }
        given = format!("{stem} ({number}){ending}");
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

/// Prints each line once it is known.
async fn tell(mut works: JoinSet<Line>, output: &mut impl Write) -> Result<(), Failure> {
    while let Some(line) = works.join_next().await {
        let mut line = serde_json::to_vec(&line?)?;
        line.push(b'\n');
        output.write_all(&line)?;
        output.flush()?;
    }
    Ok(())
}

async fn serve(
    files: Files,
    input: impl tokio::io::AsyncRead + Unpin,
    output: &mut impl Write,
) -> Result<(), Failure> {
    let mut input = BufReader::new(input);
    let mut line = Vec::new();
    (&mut input)
        .take(TEXT as u64)
        .read_until(b'\n', &mut line)
        .await?;
    let work = async {
        let files = Arc::new(files);
        match serde_json::from_slice(&line)? {
            Order::Fetch(paths) => tell(files.fetch_all(paths), output).await,
            Order::Store { hold } => tell(files.store_all(&hold)?, output).await,
            Order::Clear {} => Ok(files.clear()?),
        }
    };
    let mut rest = [0];
    tokio::select! {
        // What needs no answer of the runtime ends first.
        biased;
        done = work => done,
        _ = input.read(&mut rest) => Err("the runtime has gone".into()),
    }
}

fn main() -> ExitCode {
    if rustix::process::geteuid().is_root() || std::env::args_os().len() != 1 {
        return ExitCode::from(2);
    }
    let files = Files::new(Path::new(share::ROOT), Path::new(STATE), RUNTIME);
    let (Ok(files), Ok(runtime)) = (files, tokio::runtime::Runtime::new()) else {
        return ExitCode::FAILURE;
    };
    let done = runtime.block_on(serve(files, tokio::io::stdin(), &mut io::stdout()));
    // A read of the input may still wait.
    runtime.shutdown_background();
    if done.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests;
