use std::collections::BTreeMap;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::sync::Mutex;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;

use super::*;

const PART: u64 = 3 * PIECE;

/// Stands in for the runtime and its storage.
#[derive(Default)]
struct Storage {
    objects: BTreeMap<String, Vec<u8>>,
    uploads: BTreeMap<String, BTreeMap<u64, Vec<u8>>>,
    /// Every request, in order.
    log: Vec<String>,
    /// How often the next requests that start like this fail, and with what.
    faults: Vec<(String, u16)>,
}

fn digest(data: &[u8]) -> String {
    use std::fmt::Write;
    let sum = Sha256::digest(data);
    sum.iter().fold(String::new(), |mut text, byte| {
        write!(text, "{byte:02x}").unwrap();
        text
    })
}

impl Storage {
    fn answer(&mut self, request: &str, body: Vec<u8>) -> (u16, Vec<u8>, String) {
        self.log.push(request.to_owned());
        let fault = self
            .faults
            .iter()
            .position(|(at, _)| request.starts_with(at));
        if let Some(fault) = fault {
            return (self.faults.remove(fault).1, Vec::new(), String::new());
        }
        let (method, target) = request.split_once(' ').unwrap();
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let etag = |etag: String| {
            (
                200,
                format!("{{\"etag\":\"{etag}\"}}").into(),
                String::new(),
            )
        };
        match (method, query.split_once("&part=")) {
            ("GET", _) => match self.objects.get(path) {
                Some(data) => (200, data.clone(), format!("\"{}\"", digest(data))),
                None => (404, Vec::new(), String::new()),
            },
            ("POST", _) if query.starts_with("uploads=") => {
                self.uploads.insert(path.to_owned(), BTreeMap::new());
                (200, b"{\"upload\":\"a b\"}".into(), String::new())
            }
            ("PUT", Some(("upload=a%20b", part))) => {
                let name = digest(&body);
                let parts = self.uploads.get_mut(path).unwrap();
                parts.insert(part.parse().unwrap(), body);
                etag(name)
            }
            ("POST", None) if query == "upload=a%20b" => {
                let parts = self.uploads.remove(path).unwrap();
                let want: Vec<_> = parts
                    .iter()
                    .map(|(number, data)| {
                        serde_json::json!({ "partNumber": number, "etag": digest(data) })
                    })
                    .collect();
                assert_eq!(
                    serde_json::from_slice::<Vec<serde_json::Value>>(&body).unwrap(),
                    want
                );
                let data = parts.into_values().flatten().collect::<Vec<_>>();
                let name = digest(&data);
                self.objects.insert(path.to_owned(), data);
                etag(name)
            }
            ("DELETE", None) => {
                self.uploads.remove(path);
                (200, Vec::new(), String::new())
            }
            ("PUT", None) => {
                let name = digest(&body);
                self.objects.insert(path.to_owned(), body);
                etag(name)
            }
            _ => panic!("{request}"),
        }
    }
}

struct Trial {
    root: tempfile::TempDir,
    storage: Arc<Mutex<Storage>>,
    runtime: String,
}

impl Trial {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let runtime = format!("http://{}", listener.local_addr().unwrap());
        let storage = Arc::new(Mutex::new(Storage::default()));
        let shared = Arc::clone(&storage);
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let shared = Arc::clone(&shared);
                let service = service_fn(move |request: Request<Incoming>| {
                    let shared = Arc::clone(&shared);
                    async move {
                        let (method, target) = (request.method().clone(), request.uri().clone());
                        let announced = request.headers().get("content-length").cloned();
                        let body = request.into_body().collect().await?.to_bytes();
                        // The storage takes only a body of a known length.
                        if method == Method::PUT {
                            assert_eq!(announced.unwrap(), body.len().to_string().as_str());
                        }
                        let text =
                            format!("{method} {}", target.to_string().trim_start_matches('/'));
                        let (status, body, etag) =
                            shared.lock().unwrap().answer(&text, body.into());
                        let answer = Response::builder().status(status).header(ETAG, etag);
                        Ok::<_, hyper::Error>(answer.body(Full::new(Bytes::from(body))).unwrap())
                    }
                });
                tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
            }
        });
        let root = tempfile::tempdir().unwrap();
        for directory in ["in", "out", "state"] {
            fs::create_dir(root.path().join(directory)).unwrap();
        }
        Self {
            root,
            storage,
            runtime,
        }
    }

    fn files(&self) -> Files {
        let root = self.root.path();
        let files = Files::new(root, &root.join("state"), &self.runtime).unwrap();
        Files {
            part: PART,
            ..files
        }
    }

    fn write(&self, path: &str, data: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root.path().join(path);
        fs::write(&path, data).unwrap();
        path
    }

    fn read(&self, path: &str) -> Option<Vec<u8>> {
        fs::read(self.root.path().join(path)).ok()
    }

    /// What the runtime gets for one order, sorted by path.
    async fn order(&self, order: &serde_json::Value) -> Vec<serde_json::Value> {
        let (mut input, output) = tokio::io::duplex(1 << 16);
        tokio::io::AsyncWriteExt::write_all(&mut input, format!("{order}\n").as_bytes())
            .await
            .unwrap();
        let mut answer = Vec::new();
        serve(self.files(), output, &mut answer).await.unwrap();
        let lines = String::from_utf8(answer).unwrap();
        let mut lines: Vec<serde_json::Value> = lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        lines.sort_by_key(|line| line["path"].as_str().unwrap().to_owned());
        lines
    }

    /// The names of what the runtime has now, and how many files failed.
    async fn store(&self) -> (Vec<String>, usize) {
        let order = serde_json::json!({ "store": {} });
        let lines = self.order(&order).await;
        let with = |state| lines.iter().filter(move |line| line["state"] == state);
        let names = with("stored").map(|line| line["path"].as_str().unwrap()[4..].to_owned());
        (names.collect(), with("failed").count())
    }

    fn log(&self) -> Vec<String> {
        std::mem::take(&mut self.storage.lock().unwrap().log)
    }

    fn fail(&self, request: &str, status: u16) {
        let fault = (request.to_owned(), status);
        self.storage.lock().unwrap().faults.push(fault);
    }

    fn stored(&self, path: &str) -> Option<Vec<u8>> {
        self.storage.lock().unwrap().objects.get(path).cloned()
    }
}

/// Different in every place, so that no part can take the place of another.
fn sample(size: u64) -> Vec<u8> {
    (0..size.div_ceil(32))
        .flat_map(|block| Sha256::digest(block.to_le_bytes()))
        .take(usize::try_from(size).unwrap())
        .collect()
}

#[tokio::test]
async fn stores_only_complete_files() {
    let trial = Trial::new().await;
    trial.write("out/empty.txt", "");
    let locked = trial.write("out/結果 (1).pdf", "synthetic");
    fs::set_permissions(locked, fs::Permissions::from_mode(0o444)).unwrap();
    for name in [
        "Unconfirmed 1.crdownload",
        ".com.google.Chrome.AbC123",
        ".selkies-upload-0123456789abcdef.part",
    ] {
        trial.write(&format!("out/{name}"), "part");
    }
    let out = trial.root.path().join("out");
    fs::create_dir(out.join("directory")).unwrap();
    symlink("/etc/passwd", out.join("link")).unwrap();
    let pipe = std::process::Command::new("mkfifo")
        .arg(out.join("pipe"))
        .status();
    assert!(pipe.unwrap().success());
    let order = serde_json::json!({ "store": {} });
    let want = [("out/empty.txt", ""), ("out/結果 (1).pdf", "synthetic")].map(|(path, data)| {
        let etag = digest(data.as_bytes());
        serde_json::json!({ "path": path, "state": "stored", "bytes": data.len(), "etag": etag })
    });
    assert_eq!(trial.order(&order).await, want);
    let mut log = trial.log();
    log.sort();
    let encoded = "PUT out/%E7%B5%90%E6%9E%9C%20%281%29.pdf";
    assert_eq!(log, [encoded, "PUT out/empty.txt"]);
}

#[tokio::test]
async fn sends_a_file_again_only_after_a_change() {
    let trial = Trial::new().await;
    let path = trial.write("out/a", "first");
    assert_eq!(trial.store().await, (vec!["a".into()], 0));
    assert_eq!(trial.store().await, (vec!["a".into()], 0));
    assert_eq!(trial.log(), ["PUT out/a"]);
    // The same size and time, but other contents.
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    trial.write("out/a", "other");
    File::open(&path).unwrap().set_modified(modified).unwrap();
    assert_eq!(trial.store().await, (vec!["a".into()], 0));
    assert_eq!(trial.log(), ["PUT out/a"]);
    assert_eq!(trial.stored("out/a").unwrap(), b"other");
    // A download gets its name only once it is complete.
    fs::rename(&path, trial.root.path().join("out/b.crdownload")).unwrap();
    assert_eq!(trial.store().await, (vec![], 0));
    fs::rename(
        trial.root.path().join("out/b.crdownload"),
        trial.root.path().join("out/b"),
    )
    .unwrap();
    assert_eq!(trial.store().await, (vec!["b".into()], 0));
    assert_eq!(trial.log(), ["PUT out/b"]);
}

#[tokio::test]
async fn sends_a_large_file_in_parts() {
    let trial = Trial::new().await;
    let data = sample(2 * PART + 5);
    trial.write("out/large", &data);
    // One part that fails is sent again alone.
    trial.fail("PUT out/large?upload=a%20b&part=2", 503);
    assert_eq!(trial.store().await, (vec!["large".into()], 0));
    assert_eq!(digest(&trial.stored("out/large").unwrap()), digest(&data));
    assert_eq!(trial.log().len(), 6);

    // A refused part ends the upload, and the next order tries it again.
    trial.write("out/large", &data[1..]);
    trial.fail("PUT out/large?upload=a%20b&part=1", 403);
    assert_eq!(trial.store().await, (vec![], 1));
    assert_eq!(trial.log().last().unwrap(), "DELETE out/large?upload=a%20b");
    assert_eq!(trial.store().await, (vec!["large".into()], 0));
    assert_eq!(trial.stored("out/large").unwrap(), data[1..]);

    // The last file of exactly one part needs none.
    trial.log();
    trial.write("out/large", &data[..usize::try_from(PART).unwrap()]);
    assert_eq!(trial.store().await, (vec!["large".into()], 0));
    assert_eq!(trial.log(), ["PUT out/large"]);
}

#[tokio::test]
async fn one_failure_hides_no_other_file() {
    let trial = Trial::new().await;
    for name in ["a", "b", "c"] {
        trial.write(&format!("out/{name}"), name);
    }
    trial.fail("PUT out/a", 500);
    for _ in 0..2 {
        trial.fail("PUT out/b", 500);
    }
    assert_eq!(trial.store().await, (vec!["a".into(), "c".into()], 1));
    assert_eq!(
        trial.store().await,
        (vec!["a".into(), "b".into(), "c".into()], 0)
    );
}

#[tokio::test]
async fn a_file_that_changes_meanwhile_is_not_listed() {
    let trial = Trial::new().await;
    let path = trial.write("out/a", sample(8 * PIECE));
    let files = Arc::new(trial.files());
    // It blocks the only request until the file has changed.
    let turns = files
        .requests
        .acquire_many(REQUESTS.try_into().unwrap())
        .await
        .unwrap();
    let sender = Arc::clone(&files);
    let storing = tokio::spawn(async move { sender.store("a").await });
    tokio::task::yield_now().await;
    std::thread::sleep(std::time::Duration::from_millis(20));
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"more")
        .unwrap();
    drop(turns);
    assert_eq!(storing.await.unwrap().unwrap(), Outcome::Missing);
    // One that became shorter breaks its request.
    let range = Range {
        file: Arc::new(File::open(&path).unwrap()),
        at: 8 * PIECE,
        left: 5,
        moved: Moved::new(),
    };
    assert!(range.collect().await.is_err());
}

#[tokio::test]
async fn gets_what_the_runtime_has() {
    let trial = Trial::new().await;
    let data = sample(PIECE + 1);
    {
        let mut storage = trial.storage.lock().unwrap();
        for path in ["in/one/%E8%AB%8B%E6%B1%82.txt", "out/a", "out/b.tar"] {
            storage.objects.insert(path.into(), data.clone());
        }
    }
    let paths = ["in/one/請求.txt", "in/two/later.txt", "out/a", "out/b.tar"];
    let order = serde_json::json!({ "fetch": paths });
    let line = |path, state| serde_json::json!({ "path": path, "state": state });
    let want = [
        line(paths[0], "here"),
        line(paths[1], "missing"),
        line(paths[2], "waiting"),
        line(paths[2], "here"),
        line(paths[3], "waiting"),
        line(paths[3], "here"),
    ];
    assert_eq!(trial.order(&order).await, want);
    for path in [paths[0], paths[2], paths[3]] {
        assert!(trial.read(path).unwrap() == data);
        let mode = fs::metadata(trial.root.path().join(path)).unwrap().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert_eq!(trial.read(paths[1]), None);
    // The runtime has them already, also after an order that was cut.
    trial.log();
    let again = trial
        .order(&serde_json::json!({ "fetch": ["out/a"] }))
        .await;
    assert_eq!(again.last().unwrap(), &line("out/a", "here"));
    let names = ["a", "b.tar"].map(String::from).to_vec();
    assert_eq!(trial.store().await, (names, 0));
    assert_eq!(trial.log(), Vec::<String>::new());
}

#[tokio::test]
async fn a_file_on_its_way_keeps_its_name() {
    let trial = Trial::new().await;
    let insert = |path: &str| {
        let mut storage = trial.storage.lock().unwrap();
        storage.objects.insert(path.into(), b"older".into());
    };
    for path in ["out/a", "out/b", "out/c"] {
        insert(path);
    }
    for path in ["out/a", "out/b", "out/c"] {
        for _ in 0..2 {
            trial.fail(&format!("GET {path}"), 500);
        }
    }
    let paths = ["out/a", "out/b", "out/c", "out/lost"];
    let order = serde_json::json!({ "fetch": paths });
    let lines = trial.order(&order).await;
    let states: Vec<_> = lines.iter().map(|line| &line["state"]).collect();
    let failed = ["waiting", "failed"];
    let want = [failed, failed, failed, ["waiting", "missing"]].concat();
    assert_eq!(states, want);
    // Chrome sees that the name is taken, and no script can take it for the file.
    let path = |name: &str| trial.root.path().join("out").join(name);
    let taken = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path("a"));
    assert_eq!(taken.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(fs::metadata(path("a")).unwrap().mode() & 0o777, 0);
    assert!(!path("lost").exists());
    // Nothing replaces the older file by accident. What a script does is on purpose.
    trial.write("other", "newer");
    fs::rename(trial.root.path().join("other"), path("b")).unwrap();
    fs::remove_file(path("c")).unwrap();
    trial.log();
    let lines = trial.order(&serde_json::json!({ "store": {} })).await;
    assert_eq!(
        lines[0],
        serde_json::json!({ "path": "out/a", "state": "waiting" })
    );
    assert_eq!(lines[1]["state"], "stored");
    assert_eq!((lines.len(), trial.log()), (2, vec!["PUT out/b".into()]));
    trial
        .order(&serde_json::json!({ "fetch": ["out/a", "out/b"] }))
        .await;
    assert_eq!(trial.read("out/a").unwrap(), b"older");
    assert_eq!(trial.read("out/b").unwrap(), b"newer");
}

#[tokio::test]
async fn a_request_that_stands_still_ends() {
    // It takes every connection and never answers.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let runtime = format!("http://{}", listener.local_addr().unwrap());
    let trial = Trial {
        runtime,
        ..Trial::new().await
    };
    trial.write("out/a", "synthetic");
    let patience = Duration::from_millis(100);
    let files = Arc::new(Files {
        patience,
        ..trial.files()
    });
    let before = Instant::now();
    assert!(files.store("a").await.is_err());
    assert!(files.fetch("in/b/b").await.is_err());
    assert!(before.elapsed() >= 4 * patience);
    // One that goes on may take longer in total.
    let moved = Moved::new();
    let slow = async {
        for _ in 0..4 {
            tokio::time::sleep(patience / 2).await;
            moved.now();
        }
    };
    assert!(files.moving(&moved, slow).await.is_ok());
}

#[tokio::test]
async fn writes_nowhere_else() {
    let trial = Trial::new().await;
    for path in [
        "in/a",
        "in/../out/a",
        "in/one/..",
        "in//a",
        "in/one/two/a",
        "out/",
        "out/..",
        "out/one/a",
        "/etc/a",
        "state/a",
        "",
    ] {
        let lines = trial.order(&serde_json::json!({ "fetch": [path] })).await;
        let failed = serde_json::json!({ "path": path, "state": "failed" });
        assert_eq!(lines, [failed]);
    }
    assert_eq!(trial.log(), Vec::<String>::new());
}

#[tokio::test]
async fn leaves_nothing_for_a_copy_of_the_disk() {
    let trial = Trial::new().await;
    let input = trial.root.path().join("in/one");
    fs::create_dir(&input).unwrap();
    let locked = trial.write("in/one/a", "synthetic");
    fs::set_permissions(locked, fs::Permissions::from_mode(0o444)).unwrap();
    trial.write("out/b.crdownload", "synthetic");
    trial.write("out/c", "synthetic");
    symlink(trial.root.path(), trial.root.path().join("out/link")).unwrap();
    trial.store().await;
    trial.order(&serde_json::json!({ "clear": {} })).await;
    for directory in ["in", "out", "state"] {
        let mut left = fs::read_dir(trial.root.path().join(directory)).unwrap();
        assert!(left.next().is_none(), "{directory}");
    }
}

#[tokio::test]
async fn ends_with_its_input() {
    let trial = Trial::new().await;
    trial.write("out/a", "synthetic");
    let files = trial.files();
    // No request ever gets its turn.
    files.requests.close();
    let files = Files {
        requests: Semaphore::new(0),
        ..files
    };
    let input = &b"{\"store\":{}}\n"[..];
    let mut output = Vec::new();
    assert!(serve(files, input, &mut output).await.is_err());
    assert_eq!(output, b"");
    for order in ["", "{}", "{\"other\":{}}", "{\"store\":{}", "[]"] {
        let input = tokio::io::join(order.as_bytes(), tokio::io::sink());
        assert!(
            serve(trial.files(), input, &mut output).await.is_err(),
            "{order}"
        );
    }
    assert_eq!(trial.log(), Vec::<String>::new());
}
