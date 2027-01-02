//! The bytes of one TCP connection over one WebSocket. A binary message holds
//! data. A text message holds the number of bytes that its sender has passed on.

use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, Waker, ready};

use bytes::{Buf, Bytes};
use futures_util::{SinkExt, StreamExt};
use hyper_util::client::legacy::connect::{Connected, Connection};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// Neither side sends more than this before the other has passed it on. Keep it
/// equal to the window in runtime/network.mjs.
pub const WINDOW: usize = 256 << 10;
pub const PIECE: usize = 32 << 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    /// The site has ended the connection.
    Clean,
    Broken,
}

/// Only one task may use it.
pub struct Tunnel {
    socket: WebSocketStream<TcpStream>,
    received: VecDeque<Bytes>,
    waiting: usize,
    /// Bytes that the other side does not know as passed on yet.
    passed: usize,
    credit: usize,
    closing: bool,
    end: Option<End>,
    // Either direction takes the messages for both.
    reader: Option<Waker>,
    writer: Option<Waker>,
}

impl Tunnel {
    pub fn new(socket: WebSocketStream<TcpStream>) -> Self {
        Self {
            socket,
            received: VecDeque::new(),
            waiting: 0,
            passed: 0,
            credit: WINDOW,
            closing: false,
            end: None,
            reader: None,
            writer: None,
        }
    }

    /// Takes one message, or returns how the connection ended.
    fn take(&mut self, message: Message) -> Result<(), End> {
        match message {
            Message::Text(count) => {
                let count: usize = count.parse().map_err(|_| End::Broken)?;
                self.credit = self.credit.saturating_add(count);
            }
            Message::Binary(data) => {
                self.waiting += data.len();
                if self.waiting > WINDOW {
                    return Err(End::Broken);
                }
                self.received.push_back(data);
            }
            Message::Close(Some(frame)) if frame.code == CloseCode::Normal => {
                return Err(End::Clean);
            }
            Message::Close(_) => return Err(End::Broken),
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
        }
        Ok(())
    }

    fn receive(&mut self, context: &mut Context<'_>) {
        while self.end.is_none()
            && let Poll::Ready(next) = self.socket.poll_next_unpin(context)
        {
            let taken = match next {
                Some(Ok(message)) => self.take(message),
                _ => Err(End::Broken),
            };
            self.end = taken.err();
            for waker in [self.reader.take(), self.writer.take()]
                .into_iter()
                .flatten()
            {
                waker.wake();
            }
        }
    }

    /// Tells the other side what has been passed on. Receiving finds out why a
    /// message could not leave.
    fn send(&mut self, context: &mut Context<'_>) {
        if self.passed > 0
            && self.end.is_none()
            && !self.closing
            && let Poll::Ready(Ok(())) = self.socket.poll_ready_unpin(context)
        {
            let count = Message::Text(self.passed.to_string().into());
            let _ = self.socket.start_send_unpin(count);
            self.passed = 0;
        }
        let _ = self.socket.poll_flush_unpin(context);
    }
}

fn broken() -> io::Error {
    io::ErrorKind::ConnectionReset.into()
}

impl AsyncRead for Tunnel {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.receive(context);
        let before = buffer.remaining();
        while buffer.remaining() > 0
            && let Some(data) = self.received.front_mut()
        {
            let size = data.len().min(buffer.remaining());
            buffer.put_slice(&data[..size]);
            data.advance(size);
            if data.is_empty() {
                self.received.pop_front();
            }
        }
        let size = before - buffer.remaining();
        self.waiting -= size;
        self.passed += size;
        self.send(context);
        match self.end {
            _ if size > 0 => Poll::Ready(Ok(())),
            Some(End::Clean) => Poll::Ready(Ok(())),
            Some(End::Broken) => Poll::Ready(Err(broken())),
            None => {
                self.reader = Some(context.waker().clone());
                Poll::Pending
            }
        }
    }
}

impl AsyncWrite for Tunnel {
    /// Drops what comes after the site has ended. The caller can still read the
    /// site's last answer, which an error here would cut off.
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.receive(context);
        self.send(context);
        match self.end {
            Some(End::Clean) => return Poll::Ready(Ok(data.len())),
            Some(End::Broken) => return Poll::Ready(Err(broken())),
            None if self.closing => return Poll::Ready(Err(broken())),
            None => {}
        }
        if data.is_empty() {
            // The runtime takes an empty message for an error.
            return Poll::Ready(Ok(0));
        }
        let size = data.len().min(self.credit).min(PIECE);
        if size == 0 {
            self.writer = Some(context.waker().clone());
            return Poll::Pending;
        }
        let sent = ready!(self.socket.poll_ready_unpin(context)).and_then(|()| {
            let message = Message::Binary(Bytes::copy_from_slice(&data[..size]));
            self.socket.start_send_unpin(message)
        });
        if sent.is_err() {
            // The site may have ended first.
            self.receive(context);
            self.end.get_or_insert(End::Broken);
            return self.poll_write(context, data);
        }
        self.credit -= size;
        self.send(context);
        Poll::Ready(Ok(size))
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.send(context);
        if self.end.is_none() && ready!(self.socket.poll_flush_unpin(context)).is_err() {
            // The next read or write tells how the connection has ended. An error
            // here could cut off the site's last answer.
            self.receive(context);
            self.end.get_or_insert(End::Broken);
        }
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        if !self.closing && self.end.is_none() {
            if ready!(self.socket.poll_ready_unpin(context)).is_err() {
                return Poll::Ready(Err(broken()));
            }
            let frame = CloseFrame {
                code: CloseCode::Normal,
                reason: "".into(),
            };
            let _ = self.socket.start_send_unpin(Message::Close(Some(frame)));
            self.closing = true;
        }
        self.socket.poll_flush_unpin(context).map(|_| Ok(()))
    }
}

/// Whether a tunnel has carried an answer to an HTTP request.
#[derive(Clone, Default)]
pub struct Used(Arc<AtomicBool>);

impl Used {
    pub fn now(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    pub fn is(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// The HTTP client asks for this once and adds it to its answers and errors.
impl Connection for Tunnel {
    fn connected(&self) -> Connected {
        Connected::new().extra(Used::default())
    }
}
