"""Synthetic sites, HTTP proxy, DNS and STUN in one network namespace.

Prints one JSON object per event. The proxy connects from its own address, so
the site can tell which requests came through it.
"""

import asyncio
import base64
import hashlib
import json
import socket
import ssl
import struct
import sys

sys.path.insert(0, "/aioquic")
from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import HeadersReceived
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import ProtocolNegotiated

SITE = "10.77.0.1"
PROXY = "10.77.0.9"
NAMES = {"site.test", "other.test"}
PAGE = b"<!doctype html><title>Synthetic</title>"
LOST = (asyncio.IncompleteReadError, OSError)


def log(kind, **values):
    print(json.dumps({"kind": kind, **values}), flush=True)


class Http3(QuicConnectionProtocol):
    http = None

    def quic_event_received(self, event):
        if isinstance(event, ProtocolNegotiated) and event.alpn_protocol in H3_ALPN:
            self.http = H3Connection(self._quic, enable_webtransport=True)
        if self.http is None:
            return
        for part in self.http.handle_event(event):
            if not isinstance(part, HeadersReceived):
                continue
            headers = [(b":status", b"200")]
            if dict(part.headers)[b":method"] == b"CONNECT":
                log("webtransport")
                headers.append((b"sec-webtransport-http3-draft", b"draft02"))
                self.http.send_headers(part.stream_id, headers)
            else:
                log("http3")
                headers.append((b"content-type", b"text/html"))
                self.http.send_headers(part.stream_id, headers)
                self.http.send_data(part.stream_id, PAGE, True)
        self.transmit()


def accept(key):
    magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    return base64.b64encode(hashlib.sha1((key + magic).encode()).digest()).decode()


async def https(reader, writer):
    via = "proxy" if writer.get_extra_info("peername")[0] == PROXY else "direct"
    try:
        while head := (await reader.readuntil(b"\r\n\r\n")).decode():
            key = next(
                (
                    line.split(": ")[1]
                    for line in head.split("\r\n")
                    if line.lower().startswith("sec-websocket-key: ")
                ),
                None,
            )
            log("websocket" if key else "https", via=via)
            if key:
                writer.write(
                    b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                    b"Connection: Upgrade\r\n"
                    + f"Sec-WebSocket-Accept: {accept(key)}\r\n\r\n".encode()
                )
                await reader.read()
                break
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                b"Content-Length: %d\r\n\r\n" % len(PAGE) + PAGE
            )
    except LOST:
        pass
    writer.close()


async def pump(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except LOST:
        pass
    writer.close()


async def proxy(reader, writer):
    try:
        head = await reader.readuntil(b"\r\n\r\n")
        method, target, _ = head.decode().split("\r\n")[0].split()
        log("proxy", target=target)
        host, port = target.rsplit(":", 1)
        if method != "CONNECT" or host not in NAMES:
            writer.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            writer.close()
            return
        site = await asyncio.open_connection(SITE, int(port), local_addr=(PROXY, 0))
        writer.write(b"HTTP/1.1 200 OK\r\n\r\n")
        await asyncio.gather(pump(reader, site[1]), pump(site[0], writer))
    except LOST:
        writer.close()


class Dns(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, peer):
        labels, at = [], 12
        while data[at]:
            labels.append(data[at + 1 : at + 1 + data[at]].decode().lower())
            at += data[at] + 1
        name = ".".join(labels)
        log("dns", name=name)
        known, address = name in NAMES, data[at + 1 : at + 3] == b"\0\1"
        answer = b""
        if known and address:
            answer = b"\xc0\x0c" + struct.pack(">HHIH", 1, 1, 5, 4)
            answer += socket.inet_aton(SITE)
        flags = 0x8180 if known else 0x8183
        counts = struct.pack(">HHHHH", flags, 1, int(bool(answer)), 0, 0)
        self.transport.sendto(
            data[:2] + counts + data[12 : at + 5] + answer,
            peer,
        )


class Stun(asyncio.DatagramProtocol):
    def datagram_received(self, data, _peer):
        if data[:2] == b"\0\1" and data[4:8] == b"\x21\x12\xa4\x42":
            log("stun")


async def main():
    files = ("/work/cert.pem", "/work/key.pem")
    tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    tls.load_cert_chain(*files)
    quic = QuicConfiguration(
        alpn_protocols=H3_ALPN, is_client=False, max_datagram_frame_size=65536
    )
    quic.load_cert_chain(*files)
    loop = asyncio.get_running_loop()
    await asyncio.start_server(https, SITE, 443, ssl=tls)
    await serve(SITE, 443, configuration=quic, create_protocol=Http3)
    await loop.create_datagram_endpoint(Stun, (SITE, 3478))
    await loop.create_datagram_endpoint(Dns, (SITE, 53))
    relay = await asyncio.start_server(proxy, "127.0.0.1", 3128)
    log("ready")
    lines = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(lines), sys.stdin)
    await lines.readline()
    relay.close()
    relay.close_clients()
    log("stopped")
    await lines.read()


asyncio.run(main())
