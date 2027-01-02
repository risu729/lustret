//! The HTTP proxy between Chrome and the runtime. The runtime decides which
//! destinations it accepts and by which route it connects.

use std::convert::Infallible;
use std::error::Error;
use std::fmt;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, ready};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{Either, Empty};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::header::{CONNECTION, HeaderName, HeaderValue, UPGRADE};
use hyper::http::Extensions;
use hyper::service::service_fn;
use hyper::upgrade::{OnUpgrade, Upgraded};
use hyper::{HeaderMap, Method, Request, Response, StatusCode, Uri, Version};
use hyper_util::client;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf, copy_buf};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Sleep, sleep, timeout};
use tokio_tungstenite::client_async_with_config;
use tokio_tungstenite::tungstenite;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tower_service::Service;

use crate::tunnel::{PIECE, Tunnel, Used, WINDOW};

/// Chrome sends every site connection here. Only the guest can reach it.
pub const ADDRESS: &str = "127.0.0.1:19989";
/// The runtime hands requests for this name to the Network entrypoint. No packet
/// with it leaves the machine.
const RUNTIME: &str = "network.lustret.internal";
/// Managed Pateat asks here for the owner's vault and for its own service. The
/// runtime checks who asks. Without a managed release nothing answers.
const VAULT: &str = "pateat.invalid";
/// How long Chrome may keep sending after the site has ended.
const LINGER: Duration = Duration::from_secs(10);
/// Longer than the runtime waits for a site, which it reports itself.
const PATIENCE: Duration = Duration::from_secs(20);
/// Other programs of the web accept more headers than hyper does by default.
const HEADERS: usize = 1000;
const HEADER_BYTES: usize = 1024 * 1024;

type Answer = Response<Either<Incoming, Empty<Bytes>>>;

/// The runtime refuses this destination.
#[derive(Debug)]
struct Refused;

impl fmt::Display for Refused {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("refused")
    }
}

impl Error for Refused {}

type Failure = Box<dyn Error + Send + Sync>;

/// How the guest reaches the runtime.
#[derive(Clone, Copy)]
struct Runtime {
    /// Tests have the runtime here, whatever the name.
    address: Option<SocketAddr>,
    /// How long it may take to open a connection.
    patience: Duration,
}

impl Runtime {
    async fn connect(self, name: &str) -> io::Result<TcpStream> {
        let connecting = async {
            match self.address {
                Some(address) => TcpStream::connect(address).await,
                None => TcpStream::connect((name, 80)).await,
            }
        };
        let stream = timeout(self.patience, connecting).await??;
        stream.set_nodelay(true)?;
        Ok(stream)
    }

    /// Opens a connection to a site, named with its port.
    async fn dial(self, to: &str) -> Result<Tunnel, Failure> {
        let stream = self.connect(RUNTIME).await?;
        let limits = WebSocketConfig::default()
            .max_message_size(Some(WINDOW))
            .max_frame_size(Some(WINDOW));
        let address = format!("ws://{RUNTIME}/?to={}", escaped(to));
        let opening = client_async_with_config(address, stream, Some(limits));
        match timeout(self.patience, opening).await? {
            Ok((socket, _)) => Ok(Tunnel::new(socket)),
            Err(tungstenite::Error::Http(answer)) if answer.status() == StatusCode::FORBIDDEN => {
                Err(Refused.into())
            }
            Err(error) => Err(error.into()),
        }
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

type Dialing<T> = Pin<Box<dyn Future<Output = Result<TokioIo<T>, Failure>> + Send>>;

/// Connections for plain HTTP requests to sites.
#[derive(Clone, Copy)]
struct Sites(Runtime);

impl Service<Uri> for Sites {
    type Response = TokioIo<Tunnel>;
    type Error = Failure;
    type Future = Dialing<Tunnel>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Failure>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, to: Uri) -> Self::Future {
        let Self(runtime) = *self;
        Box::pin(async move {
            let host = to.host().ok_or(Refused)?;
            let port = to.port_u16().unwrap_or(80);
            runtime
                .dial(&format!("{host}:{port}"))
                .await
                .map(TokioIo::new)
        })
    }
}

/// Connections for the requests of managed Pateat.
#[derive(Clone, Copy)]
struct Vault(Runtime);

impl Service<Uri> for Vault {
    type Response = TokioIo<TcpStream>;
    type Error = Failure;
    type Future = Dialing<TcpStream>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Failure>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, _: Uri) -> Self::Future {
        let Self(runtime) = *self;
        Box::pin(async move { Ok(TokioIo::new(runtime.connect(VAULT).await?)) })
    }
}

/// A request's body that tells whether it has been read to its end.
struct Upload {
    body: Option<Incoming>,
    ended: Arc<AtomicBool>,
}

impl Body for Upload {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let Some(body) = &mut self.body else {
            return Poll::Ready(None);
        };
        let frame = ready!(Pin::new(&mut *body).poll_frame(context));
        if frame.is_none() || body.is_end_stream() {
            self.ended.store(true, Ordering::Relaxed);
        }
        Poll::Ready(frame)
    }

    fn is_end_stream(&self) -> bool {
        self.body.as_ref().is_none_or(Body::is_end_stream)
    }

    fn size_hint(&self) -> SizeHint {
        self.body
            .as_ref()
            .map_or_else(|| SizeHint::with_exact(0), Body::size_hint)
    }
}

/// Removes what only concerns one connection. The others keep their order, by
/// which a site can tell browsers apart.
fn strip(headers: &mut HeaderMap) {
    const KNOWN: [&str; 9] = [
        "connection",
        "proxy-connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ];
    let listed: Vec<HeaderName> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|names| names.split(','))
        .filter_map(|name| name.trim().parse().ok())
        .collect();
    let mut name = None;
    for (next, value) in std::mem::take(headers) {
        // Only the first value of a header comes with its name.
        name = next.or(name);
        if let Some(name) = &name
            && !KNOWN.contains(&name.as_str())
            && !listed.contains(name)
        {
            headers.append(name, value);
        }
    }
}

#[derive(Clone)]
pub struct Network {
    runtime: Runtime,
    sites: Client<Sites, Upload>,
    vault: Client<Vault, Upload>,
}

impl Network {
    /// Tests have the runtime at an address of their own.
    pub fn new(address: Option<SocketAddr>) -> Self {
        let runtime = Runtime {
            address,
            patience: PATIENCE,
        };
        let mut client = Client::builder(TokioExecutor::new());
        client
            .timer(TokioTimer::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(2)
            .http1_max_headers(HEADERS)
            .http1_max_buf_size(HEADER_BYTES)
            .http1_preserve_header_case(true)
            .http1_allow_obsolete_multiline_headers_in_responses(true)
            .http1_allow_spaces_after_header_name_in_responses(true);
        let sites = client.build(Sites(runtime));
        // The runtime may close an idle connection just before the next request.
        // Those of Pateat change something, so none can be sent twice. A new
        // connection does not leave the machine and costs little.
        client.pool_max_idle_per_host(0);
        let vault = client.build(Vault(runtime));
        Self {
            runtime,
            sites,
            vault,
        }
    }

    pub async fn serve(self, listener: TcpListener) {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                // Too many open files, which other connections release.
                sleep(Duration::from_millis(50)).await;
                continue;
            };
            let _ = stream.set_nodelay(true);
            tokio::spawn(self.clone().converse(stream));
        }
    }

    async fn converse(self, stream: TcpStream) {
        let answer = service_fn(|request| {
            let network = self.clone();
            async move { Ok::<_, Infallible>(network.answer(request).await) }
        });
        let caller = TokioIo::new(Caller {
            stream,
            leaving: None,
        });
        // An error only concerns this connection and can name the site.
        let _ = hyper::server::conn::http1::Builder::new()
            // It would also end connections that Chrome keeps for its next request.
            .header_read_timeout(None)
            .max_headers(HEADERS)
            .max_buf_size(HEADER_BYTES)
            .preserve_header_case(true)
            .auto_date_header(false)
            .serve_connection(caller, answer)
            .with_upgrades()
            .await;
    }

    async fn answer(self, mut request: Request<Incoming>) -> Answer {
        let caller = hyper::upgrade::on(&mut request);
        if request.method() == Method::CONNECT {
            return self.tunnel(request.uri(), caller).await;
        }
        if request.uri().scheme_str() != Some("http") {
            return empty(StatusCode::BAD_REQUEST);
        }
        let (parts, body) = request.into_parts();
        let bare = body.is_end_stream();
        let ended = Arc::new(AtomicBool::new(bare));
        let upload = |body| Upload {
            body,
            ended: ended.clone(),
        };
        // A site may close an idle connection just before the request arrives.
        // Repeat only what changes nothing, as the site may have read it.
        let again = (bare && parts.method.is_safe()).then(|| parts.clone());
        let request = Request::from_parts(parts, upload((!bare).then_some(body)));
        let mut answer = self.pass_on(request, caller.clone()).await;
        while let (Err(error), Some(parts)) = (&answer, &again)
            && met_a_closed_connection(error)
        {
            let request = Request::from_parts(parts.clone(), upload(None));
            answer = self.pass_on(request, caller.clone()).await;
        }
        let mut answer = answer.unwrap_or_else(|error| {
            let refused = causes(&*error).any(<dyn Error>::is::<Refused>);
            empty(if refused {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_GATEWAY
            })
        });
        // Tell Chrome that the server will close the connection. It does so
        // without notice when an answer leaves an upload unread, and a request
        // sent at that moment is lost.
        if !ended.load(Ordering::Relaxed) && answer.status() != StatusCode::SWITCHING_PROTOCOLS {
            answer
                .headers_mut()
                .insert(CONNECTION, HeaderValue::from_static("close"));
        }
        answer
    }

    async fn pass_on(
        &self,
        mut request: Request<Upload>,
        caller: OnUpgrade,
    ) -> Result<Answer, Failure> {
        let upgrade = request.headers().get(UPGRADE).cloned();
        strip(request.headers_mut());
        if let Some(protocol) = upgrade {
            request
                .headers_mut()
                .insert(CONNECTION, HeaderValue::from_static("Upgrade"));
            request.headers_mut().insert(UPGRADE, protocol);
        }
        *request.version_mut() = Version::HTTP_11;
        let to = request.uri();
        let vault = to.host() == Some(VAULT) && to.port_u16().is_none_or(|port| port == 80);
        let mut answer = if vault {
            self.vault.request(request).await?
        } else {
            self.sites.request(request).await?
        };
        if let Some(used) = answer.extensions().get::<Used>() {
            used.now();
        }
        if answer.status() == StatusCode::SWITCHING_PROTOCOLS {
            let site = hyper::upgrade::on(&mut answer);
            tokio::spawn(async move {
                if let Ok((caller, site)) = tokio::try_join!(caller, site) {
                    splice(caller, Side::of(site)).await;
                }
            });
        } else {
            strip(answer.headers_mut());
        }
        *answer.version_mut() = Version::HTTP_11;
        Ok(answer.map(Either::Left))
    }

    async fn tunnel(&self, to: &Uri, caller: OnUpgrade) -> Answer {
        let Some(to) = to.authority() else {
            return empty(StatusCode::BAD_REQUEST);
        };
        match self.runtime.dial(to.as_str()).await {
            Ok(site) => {
                tokio::spawn(async move {
                    if let Ok(caller) = caller.await {
                        splice(
                            caller,
                            Side {
                                stream: site,
                                early: Bytes::new(),
                            },
                        )
                        .await;
                    }
                });
                empty(StatusCode::OK)
            }
            Err(error) if error.is::<Refused>() => empty(StatusCode::FORBIDDEN),
            Err(_) => empty(StatusCode::BAD_GATEWAY),
        }
    }
}

fn empty(status: StatusCode) -> Answer {
    let mut answer = Response::new(Either::Right(Empty::new()));
    *answer.status_mut() = status;
    answer
}

fn causes<'a>(error: &'a (dyn Error + 'static)) -> impl Iterator<Item = &'a (dyn Error + 'static)> {
    std::iter::successors(Some(error), |&error| error.source())
}

/// Whether a connection that has carried an answer before ended without
/// another one.
fn met_a_closed_connection(error: &Failure) -> bool {
    let mut known = Extensions::new();
    if let Some(error) = error.downcast_ref::<client::legacy::Error>()
        && let Some(connection) = error.connect_info()
    {
        connection.get_extras(&mut known);
    }
    known.get().is_some_and(Used::is)
}

/// The connection of Chrome. If it closed while an upload is on its way, the
/// kernel would drop an answer that Chrome has not read yet.
struct Caller {
    stream: TcpStream,
    leaving: Option<Pin<Box<Sleep>>>,
}

impl AsyncRead for Caller {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(context, buffer)
    }
}

impl AsyncWrite for Caller {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(context, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(context)
    }

    /// Reads on until Chrome has closed its side too.
    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.leaving.is_none() {
            ready!(Pin::new(&mut self.stream).poll_shutdown(context))?;
        }
        let Self { stream, leaving } = &mut *self;
        let leaving = leaving.get_or_insert_with(|| Box::pin(sleep(LINGER)));
        let mut scrap = [0; 8 << 10];
        while leaving.as_mut().poll(context).is_pending() {
            let mut scrap = ReadBuf::new(&mut scrap);
            let read = ready!(Pin::new(&mut *stream).poll_read(context, &mut scrap));
            if read.is_err() || scrap.filled().is_empty() {
                break;
            }
        }
        Poll::Ready(Ok(()))
    }
}

/// The connection to a site, with what has already been read from it.
struct Side {
    stream: Tunnel,
    early: Bytes,
}

impl Side {
    fn of(site: Upgraded) -> Option<Self> {
        let parts = site.downcast::<TokioIo<Tunnel>>().ok()?;
        Some(Self {
            stream: parts.io.into_inner(),
            early: parts.read_buf,
        })
    }
}

/// Returns once both directions have ended. Chrome sees a site's clean end only
/// after its last byte, and a broken connection as broken.
async fn splice(caller: Upgraded, site: impl Into<Option<Side>>) {
    let Ok(caller) = caller.downcast::<TokioIo<Caller>>() else {
        return;
    };
    let Some(site) = site.into() else {
        return;
    };
    let (read, mut write) = caller.io.into_inner().stream.into_split();
    let (site_read, mut site_write) = tokio::io::split(site.stream);
    let mut up_from = BufReader::with_capacity(PIECE, caller.read_buf.as_ref().chain(read));
    let mut down_from = BufReader::with_capacity(PIECE, site.early.as_ref().chain(site_read));
    let ended = {
        let up = async {
            let _ = copy_buf(&mut up_from, &mut site_write).await;
            let _ = site_write.shutdown().await;
        };
        let down = async {
            copy_buf(&mut down_from, &mut write).await?;
            write.shutdown().await
        };
        tokio::pin!(up, down);
        tokio::select! {
            ended = &mut down => {
                if ended.is_ok() {
                    let _ = timeout(LINGER, up).await;
                }
                ended.is_ok()
            }
            () = &mut up => matches!(timeout(LINGER, &mut down).await, Ok(Ok(()))),
        }
    };
    if !ended {
        let _ = write.as_ref().set_zero_linger();
        // Otherwise the clean end would still go out first.
        write.forget();
    }
}

#[cfg(test)]
mod tests;
