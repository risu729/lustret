use std::sync::Mutex;
use std::task::Waker;
use std::time::Instant;

use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::client::conn::http1::{SendRequest, handshake};
use tokio::net::TcpSocket;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request as Opening};

use super::*;

type Asked = Arc<Mutex<Vec<String>>>;

/// A listener on loopback that hands each connection to the function.
async fn listen<F>(mut handle: impl FnMut(TcpStream) -> F + Send + 'static) -> SocketAddr
where
    F: Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(handle(stream));
        }
    });
    address
}

/// A runtime that reaches one site under any accepted name. A site that resets
/// its connection breaks the tunnel.
async fn runtime(site: SocketAddr) -> (SocketAddr, Asked) {
    let asked = Asked::default();
    let names = asked.clone();
    let address = listen(move |stream| {
        let names = names.clone();
        async move {
            let check = |opening: &Opening, answer| {
                let to = opening.uri().query().unwrap().strip_prefix("to=").unwrap();
                names.lock().unwrap().push(to.to_owned());
                let status = match to.split('.').next().unwrap() {
                    "own" => StatusCode::FORBIDDEN,
                    "gone" => StatusCode::BAD_GATEWAY,
                    _ => return Ok(answer),
                };
                let mut refusal = ErrorResponse::new(None);
                *refusal.status_mut() = status;
                Err(refusal)
            };
            let Ok(socket) = accept_hdr_async(stream, check).await else {
                return;
            };
            let site = TcpStream::connect(site).await.unwrap();
            let (mut read, mut write) = site.into_split();
            let (mut guest_read, mut guest_write) = tokio::io::split(Tunnel::new(socket));
            let up = async {
                if tokio::io::copy(&mut guest_read, &mut write).await.is_err() {
                    // The site's last answer may still be on its way.
                    std::future::pending::<()>().await;
                }
            };
            let down = async {
                if tokio::io::copy(&mut read, &mut guest_write).await.is_ok() {
                    let _ = guest_write.shutdown().await;
                    // The guest answers this end.
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! { () = up => {}, () = down => {} }
        }
    })
    .await;
    (address, asked)
}

/// Starts the proxy in front of a site.
async fn proxied(site: SocketAddr) -> (SocketAddr, Asked) {
    let (runtime, asked) = runtime(site).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(Network::new(Some(runtime)).serve(listener));
    (address, asked)
}

/// A site that answers requests with the function.
async fn site<F, B>(
    answer: impl Fn(Request<Incoming>) -> F + Clone + Send + Sync + 'static,
) -> SocketAddr
where
    F: Future<Output = Response<B>> + Send,
    B: Body<Data = Bytes, Error: Error + Send + Sync> + Send + 'static,
{
    listen(move |stream| {
        let answer = answer.clone();
        async move {
            let answer = |request| {
                let answer = answer.clone();
                async move { Ok::<_, Infallible>(answer(request).await) }
            };
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service_fn(answer))
                .with_upgrades()
                .await;
        }
    })
    .await
}

async fn open(proxy: SocketAddr, host: &str) -> (String, TcpStream) {
    let mut stream = TcpStream::connect(proxy).await.unwrap();
    let request = format!("CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    while !answer.ends_with(b"\r\n\r\n") {
        answer.push(stream.read_u8().await.unwrap());
    }
    (String::from_utf8(answer).unwrap(), stream)
}

/// Chrome tunnels one scheme and asks the proxy for the other.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Tunnel,
    Forward,
}

const WAYS: [Way; 2] = [Way::Tunnel, Way::Forward];

/// A client that uses the proxy the way Chrome does.
async fn chrome<B>(proxy: SocketAddr, way: Way) -> SendRequest<B>
where
    B: Body<Data = Bytes, Error: Error + Send + Sync> + Send + 'static,
{
    let stream = match way {
        Way::Tunnel => {
            let (answer, stream) = open(proxy, "shop.example.com").await;
            assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
            stream
        }
        Way::Forward => TcpStream::connect(proxy).await.unwrap(),
    };
    let (client, connection) = handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(connection.with_upgrades());
    client
}

fn post<B>(way: Way, host: &str, path: &str, body: B) -> Request<B> {
    let uri = if way == Way::Tunnel {
        path.to_owned()
    } else {
        format!("http://{host}{path}")
    };
    Request::post(uri).header("Host", host).body(body).unwrap()
}

/// The proxy sends an answer while the request is still on its way.
#[tokio::test]
async fn passes_on_an_answer_before_the_request_ends() {
    let echo = site(|request| async { Response::new(request.into_body()) }).await;
    let (proxy, _) = proxied(echo).await;
    let mut client = chrome(proxy, Way::Forward).await;
    let (sender, receiver) = mpsc::unbounded_channel::<Result<Frame<Bytes>, Infallible>>();
    let frames = futures_util::stream::unfold(receiver, |mut receiver| async {
        receiver.recv().await.map(|frame| (frame, receiver))
    });
    sender
        .send(Ok(Frame::data(Bytes::from("synthetic"))))
        .unwrap();
    let body = StreamBody::new(Box::pin(frames));
    let answer = client.send_request(post(Way::Forward, "shop.example.com", "/", body));
    let limit = Duration::from_secs(5);
    let mut answer = timeout(limit, answer).await.unwrap().unwrap().into_body();
    let first = timeout(limit, answer.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(first.into_data().unwrap(), "synthetic");
    drop(sender);
    assert!(timeout(limit, answer.frame()).await.unwrap().is_none());
}

#[tokio::test]
async fn carries_more_than_one_window_both_ways() {
    let body = Bytes::from("synthetic ".repeat(WINDOW / 2));
    for way in WAYS {
        println!("{way:?}");
        let echo = site(|request: Request<Incoming>| async move {
            for name in ["via", "forwarded", "x-forwarded-for", "proxy-connection"] {
                assert!(!request.headers().contains_key(name), "the site got {name}");
            }
            assert_eq!(request.headers()["host"], "shop.example.com");
            assert_eq!(request.uri().to_string(), "/");
            let received = request.into_body().collect().await.unwrap().to_bytes();
            Response::new(Full::new(received))
        })
        .await;
        let (proxy, asked) = proxied(echo).await;
        let mut client = chrome(proxy, way).await;
        for _ in 0..2 {
            let mut request = post(way, "shop.example.com", "/", Full::new(body.clone()));
            if way == Way::Forward {
                let kept = HeaderValue::from_static("keep-alive");
                request.headers_mut().insert("proxy-connection", kept);
            }
            client.ready().await.unwrap();
            let answer = client.send_request(request).await.unwrap();
            assert_eq!(answer.status(), StatusCode::OK);
            assert!(answer.into_body().collect().await.unwrap().to_bytes() == body);
        }
        let port = if way == Way::Tunnel { 443 } else { 80 };
        assert_eq!(
            *asked.lock().unwrap(),
            [format!("shop.example.com%3A{port}")]
        );
    }
}

async fn read_head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await.unwrap());
    }
    String::from_utf8(head).unwrap()
}

/// The site answers without reading the upload and closes the connection.
#[tokio::test]
async fn delivers_an_answer_that_comes_before_the_upload_ends() {
    let answer = Bytes::from("too large ".repeat(30_000));
    let sent = answer.clone();
    let site = listen(move |mut stream| {
        let sent = sent.clone();
        async move {
            read_head(&mut stream).await;
            let head = format!(
                "HTTP/1.1 413 Too Large\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                sent.len()
            );
            stream.write_all(head.as_bytes()).await.unwrap();
            stream.write_all(&sent).await.unwrap();
            stream.shutdown().await.unwrap();
            sleep(Duration::from_millis(500)).await;
        }
    })
    .await;
    let upload = Bytes::from(vec![0; 8 << 20]);
    for way in WAYS {
        let (proxy, _) = proxied(site).await;
        for _ in 0..5 {
            let mut client = chrome(proxy, way).await;
            let request = post(way, "shop.example.com", "/", Full::new(upload.clone()));
            let got = client.send_request(request).await.unwrap();
            assert_eq!(got.status(), StatusCode::PAYLOAD_TOO_LARGE, "{way:?}");
            // The proxy closes the connection after this answer.
            assert_eq!(got.headers()["connection"], "close", "{way:?}");
            assert!(
                got.into_body().collect().await.unwrap().to_bytes() == answer,
                "{way:?}"
            );
        }
    }
}

/// The server closes the connection after either answer. A request that follows
/// without this notice is lost.
#[tokio::test]
async fn announces_that_an_unread_upload_closes_the_connection() {
    // This site keeps its side open.
    let refusing = listen(|mut stream| async move {
        read_head(&mut stream).await;
        let answer = b"HTTP/1.1 413 Too Large\r\nContent-Length: 0\r\n\r\n";
        stream.write_all(answer).await.unwrap();
        std::future::pending::<()>().await;
        drop(stream);
    })
    .await;
    let (proxy, _) = proxied(refusing).await;
    for (host, want) in [("shop.example.com", 413), ("gone.example.com", 502)] {
        let mut client = chrome(proxy, Way::Forward).await;
        let upload = Full::new(Bytes::from(vec![0; 8 << 20]));
        let answer = client
            .send_request(post(Way::Forward, host, "/", upload))
            .await
            .unwrap();
        assert_eq!(answer.status(), want);
        assert_eq!(answer.headers()["connection"], "close");
    }
}

#[tokio::test]
async fn does_not_complete_a_broken_answer() {
    let site = listen(|mut stream| async move {
        read_head(&mut stream).await;
        let start = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhalf a page";
        stream.write_all(start).await.unwrap();
        sleep(Duration::from_millis(50)).await;
        stream.set_zero_linger().unwrap();
    })
    .await;
    for way in WAYS {
        let (proxy, _) = proxied(site).await;
        let mut client = chrome(proxy, way).await;
        let request = post(way, "shop.example.com", "/", Empty::<Bytes>::new());
        let answer = client.send_request(request).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        assert!(
            answer.into_body().collect().await.is_err(),
            "{way:?} looks complete"
        );
    }
}

#[tokio::test]
async fn completes_an_answer_that_ends_with_the_connection() {
    let site = listen(|mut stream| async move {
        read_head(&mut stream).await;
        stream
            .write_all(b"HTTP/1.0 200 OK\r\n\r\na page")
            .await
            .unwrap();
    })
    .await;
    for way in WAYS {
        let (proxy, _) = proxied(site).await;
        let mut client = chrome(proxy, way).await;
        let request = post(way, "shop.example.com", "/", Empty::<Bytes>::new());
        let answer = client.send_request(request).await.unwrap().into_body();
        assert_eq!(
            answer.collect().await.unwrap().to_bytes(),
            "a page",
            "{way:?}"
        );
    }
}

/// The site sees what Chrome has sent, except for what concerns the proxy.
#[tokio::test]
async fn keeps_the_request() {
    let (heads, mut seen) = mpsc::unbounded_channel();
    let site = listen(move |mut stream| {
        let heads = heads.clone();
        async move {
            heads.send(read_head(&mut stream).await).unwrap();
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nX-Own: 1\r\n\r\n")
                .await
                .unwrap();
        }
    })
    .await;
    let (proxy, _) = proxied(site).await;
    let mut chrome = TcpStream::connect(proxy).await.unwrap();
    let request = "GET http://shop.example.com/s/%zz|?z=100%&a=1;b=2&q=x&c=3 HTTP/1.1\r\n\
                   Host: shop.example.com\r\nProxy-Connection: keep-alive\r\n\
                   X-Forwarded-For: page\r\nsec-ch-ua: \"Synthetic\"\r\nUser-Agent: own\r\n\r\n";
    chrome.write_all(request.as_bytes()).await.unwrap();
    let want = "GET /s/%zz|?z=100%&a=1;b=2&q=x&c=3 HTTP/1.1\r\nHost: shop.example.com\r\n\
                X-Forwarded-For: page\r\nsec-ch-ua: \"Synthetic\"\r\nUser-Agent: own\r\n\r\n";
    assert_eq!(seen.recv().await.unwrap(), want);
    let answer = read_head(&mut chrome).await;
    assert_eq!(answer, "HTTP/1.1 204 No Content\r\nX-Own: 1\r\n\r\n");
}

#[tokio::test]
async fn reports_refusals_and_failures() {
    let unused = site(|_| async { Response::new(Empty::<Bytes>::new()) }).await;
    let (proxy, asked) = proxied(unused).await;
    for (host, want) in [("own.example.com", 403), ("gone.example.com", 502)] {
        let (answer, _) = open(proxy, host).await;
        assert!(answer.starts_with(&format!("HTTP/1.1 {want} ")), "{answer}");
        let mut client = chrome(proxy, Way::Forward).await;
        let request = post(Way::Forward, host, "/", Empty::<Bytes>::new());
        assert_eq!(client.send_request(request).await.unwrap().status(), want);
    }
    assert_eq!(asked.lock().unwrap().len(), 4);
    let mut direct = chrome(proxy, Way::Forward).await;
    let request = post(Way::Tunnel, "shop.example.com", "/", Empty::<Bytes>::new());
    assert_eq!(direct.send_request(request).await.unwrap().status(), 400);
}

#[tokio::test]
async fn stops_at_the_window() {
    // This peer reads messages but never says that it has passed them on.
    let (sizes, mut received) = mpsc::unbounded_channel();
    let (leave, left) = oneshot::channel::<()>();
    let mut left = Some(left);
    let runtime = listen(move |stream| {
        let (sizes, left) = (sizes.clone(), left.take().unwrap());
        async move {
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let read = async {
                while let Some(Ok(message)) = socket.next().await {
                    sizes.send(message.len()).unwrap();
                }
            };
            tokio::select! { () = read => {}, _ = left => {} }
        }
    })
    .await;
    let runtime = Runtime {
        address: Some(runtime),
        patience: PATIENCE,
    };
    let mut tunnel = runtime.dial("shop.example.com:443").await.unwrap();
    let write = tokio::spawn(async move { tunnel.write_all(&vec![0; 2 * WINDOW]).await });
    let mut total = 0;
    while total < WINDOW {
        total += received.recv().await.unwrap();
    }
    assert_eq!(total, WINDOW);
    assert!(
        timeout(Duration::from_millis(200), received.recv())
            .await
            .is_err()
    );
    assert!(!write.is_finished());
    leave.send(()).unwrap();
    assert!(
        write.await.unwrap().is_err(),
        "a lost tunnel accepted the rest"
    );
}

/// A site that sends more than the window allows cannot fill the memory.
#[tokio::test]
async fn refuses_more_than_the_window() {
    use futures_util::SinkExt;
    let runtime = listen(|stream| async move {
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        for _ in 0..3 {
            let message = tungstenite::Message::Binary(Bytes::from(vec![0; WINDOW / 2]));
            let _ = socket.send(message).await;
        }
        std::future::pending::<()>().await;
    })
    .await;
    let mut tunnel = Runtime {
        address: Some(runtime),
        patience: PATIENCE,
    }
    .dial("shop.example.com:443")
    .await
    .unwrap();
    // Writing takes the messages of the site, too.
    let mut context = Context::from_waker(Waker::noop());
    let end = Instant::now() + Duration::from_secs(5);
    while !matches!(
        Pin::new(&mut tunnel).poll_write(&mut context, b"x"),
        Poll::Ready(Err(_))
    ) {
        assert!(Instant::now() < end, "took more than the window");
        sleep(Duration::from_millis(5)).await;
    }
}

/// Chrome's WebSocket over plain HTTP.
#[tokio::test]
async fn carries_a_plain_web_socket() {
    let site = listen(|mut stream| async move {
        let head = read_head(&mut stream).await.to_lowercase();
        assert!(head.contains("\r\nconnection: upgrade\r\n"), "{head}");
        assert!(head.contains("\r\nupgrade: websocket\r\n"), "{head}");
        let start = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\
                      Upgrade: websocket\r\nSec-WebSocket-Accept: synthetic\r\n\r\nfirst";
        stream.write_all(start).await.unwrap();
        let mut bytes = [0; 4];
        stream.read_exact(&mut bytes).await.unwrap();
        stream.write_all(&bytes).await.unwrap();
    })
    .await;
    let (proxy, _) = proxied(site).await;
    let mut chrome = TcpStream::connect(proxy).await.unwrap();
    let request = b"GET http://shop.example.com/ws HTTP/1.1\r\nHost: shop.example.com\r\n\
                    Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
    chrome.write_all(request).await.unwrap();
    let head = read_head(&mut chrome).await;
    assert!(
        head.starts_with("HTTP/1.1 101 ") && head.contains("synthetic"),
        "{head}"
    );
    chrome.write_all(b"ping").await.unwrap();
    let mut rest = String::new();
    chrome.read_to_string(&mut rest).await.unwrap();
    assert_eq!(rest, "firstping");
}

/// Chrome may send the first bytes for the site at once.
#[tokio::test]
async fn passes_on_what_follows_the_connect_request() {
    let site = listen(|mut stream| async move {
        let mut bytes = [0; 5];
        stream.read_exact(&mut bytes).await.unwrap();
        stream.write_all(&bytes).await.unwrap();
    })
    .await;
    let (proxy, _) = proxied(site).await;
    let mut chrome = TcpStream::connect(proxy).await.unwrap();
    let request = b"CONNECT shop.example.com:443 HTTP/1.1\r\n\r\nhello";
    chrome.write_all(request).await.unwrap();
    assert!(read_head(&mut chrome).await.starts_with("HTTP/1.1 200 "));
    let mut rest = String::new();
    chrome.read_to_string(&mut rest).await.unwrap();
    assert_eq!(rest, "hello");
}

/// The site closes an idle connection when the next request arrives.
#[tokio::test]
async fn repeats_a_request_that_met_a_closed_connection() {
    let site = listen(|mut stream| async move {
        read_head(&mut stream).await;
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .await
            .unwrap();
        let _ = stream.read_u8().await;
    })
    .await;
    let (proxy, asked) = proxied(site).await;
    let mut client = chrome(proxy, Way::Forward).await;
    for _ in 0..3 {
        client.ready().await.unwrap();
        let request = Request::get("http://shop.example.com/").header("Host", "shop.example.com");
        let request = request.body(Empty::<Bytes>::new()).unwrap();
        let answer = client.send_request(request).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        assert_eq!(answer.into_body().collect().await.unwrap().to_bytes(), "ok");
    }
    // The site may have done what this one asks for.
    client.ready().await.unwrap();
    let request = Request::post("http://shop.example.com/").header("Host", "shop.example.com");
    let request = request.body(Empty::<Bytes>::new()).unwrap();
    let answer = client.send_request(request).await.unwrap();
    assert_eq!(answer.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(asked.lock().unwrap().len(), 3);
}

/// Pateat's requests change something, so none of them could be repeated.
#[tokio::test]
async fn never_sends_a_request_of_pateat_on_an_old_connection() {
    let runtime = listen(|mut stream| async move {
        read_head(&mut stream).await;
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .await
            .unwrap();
        let _ = stream.read_u8().await;
    })
    .await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(Network::new(Some(runtime)).serve(listener));
    let mut client = chrome(proxy, Way::Forward).await;
    for _ in 0..3 {
        client.ready().await.unwrap();
        let request = post(Way::Forward, VAULT, "/vault", Empty::<Bytes>::new());
        let answer = client.send_request(request).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        assert_eq!(answer.into_body().collect().await.unwrap().to_bytes(), "ok");
    }
}

/// The runtime accepts the connection and then says nothing.
#[tokio::test]
async fn gives_up_on_a_silent_runtime() {
    let silent = listen(|stream| async move {
        std::future::pending::<()>().await;
        drop(stream);
    })
    .await;
    let runtime = Runtime {
        address: Some(silent),
        patience: Duration::from_millis(100),
    };
    let dialed = runtime.dial("shop.example.com:443");
    let dialed = timeout(Duration::from_secs(5), dialed).await.unwrap();
    assert!(!dialed.err().unwrap().is::<Refused>());
}

/// What the kernel has not taken yet must not count as sent.
#[tokio::test]
async fn flushes_only_once_everything_has_left() {
    let size = 64 << 10;
    let socket = TcpSocket::new_v4().unwrap();
    // The system then takes only a part of it.
    socket.set_recv_buffer_size(4 << 10).unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = socket.listen(1).unwrap();
    let address = listener.local_addr().unwrap();
    let (read, reading) = oneshot::channel::<()>();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        reading.await.unwrap();
        let mut total = 0;
        while total < size {
            total += socket.next().await.unwrap().unwrap().len();
        }
        (total, socket)
    });
    let socket = TcpSocket::new_v4().unwrap();
    socket.set_send_buffer_size(4 << 10).unwrap();
    let stream = socket.connect(address).await.unwrap();
    let (socket, _) = tokio_tungstenite::client_async("ws://network.test/", stream)
        .await
        .unwrap();
    let mut tunnel = Tunnel::new(socket);
    assert_eq!(tunnel.write(b"").await.unwrap(), 0);
    tunnel.write_all(&vec![0; size]).await.unwrap();
    let early = timeout(Duration::from_millis(100), tunnel.flush()).await;
    assert!(early.is_err(), "flushed before the other side took it");
    read.send(()).unwrap();
    timeout(Duration::from_secs(5), tunnel.flush())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(peer.await.unwrap().0, size);
}

#[tokio::test]
async fn hands_requests_of_pateat_to_the_runtime() {
    let runtime = site(|request: Request<Incoming>| async move {
        let line = format!(
            "{} {} {} {}",
            request.method(),
            request.uri(),
            request.headers()["host"].to_str().unwrap(),
            request.headers()["origin"].to_str().unwrap()
        );
        let body = request.into_body().collect().await.unwrap().to_bytes();
        let mut answer = Response::new(Full::new(Bytes::from(format!("{line} {body:?}"))));
        *answer.status_mut() = StatusCode::FORBIDDEN;
        answer
    })
    .await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(Network::new(Some(runtime)).serve(listener));
    let mut client = chrome(proxy, Way::Forward).await;
    let mut request = post(Way::Forward, VAULT, "/vault", Full::new(Bytes::from("{}")));
    let origin = HeaderValue::from_static("chrome-extension://synthetic");
    request.headers_mut().insert("origin", origin);
    let answer = client.send_request(request).await.unwrap();
    assert_eq!(answer.status(), StatusCode::FORBIDDEN);
    let answer = answer.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        answer,
        "POST /vault pateat.invalid chrome-extension://synthetic b\"{}\""
    );
}
