// A stand-in for a virtual network. It answers every connection as one small
// site. A page and a WebSocket return the name of the network and the address that
// was asked for. An upload comes back as it was. login.example.com has a sign-in page,
// and the page after it shows what it was sent.
const lines = (...text) => `${text.join("\r\n")}\r\n\r\n`;
const bytes = (text) => new TextEncoder().encode(text);
const form = `<!doctype html><title>Sign in</title><form method="post">
<input id="account" name="account" autocomplete="username">
<input id="password" name="password" type="password">
<button id="login">Sign in</button></form>`;

function page(head, body, address) {
  if (!/^host: login\.example\.com\r?$/imu.test(head)) return body || `<h1>${address}</h1>`;
  if (!body) return form;
  return `<!doctype html><title>Signed in</title><p id="signed-in">${body.replaceAll("&", " ")}</p>`;
}

async function reply(head, body, address) {
  const key = /^sec-websocket-key: (\S+)/imu.exec(head)?.[1];
  if (!key) {
    const content = page(head, body, address);
    const shared = "Access-Control-Allow-Origin: *";
    return bytes(lines("HTTP/1.1 200 OK", shared, `Content-Length: ${content.length}`) + content);
  }
  const accept = await crypto.subtle.digest(
    "SHA-1",
    bytes(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`),
  );
  const upgrade = lines(
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${new Uint8Array(accept).toBase64()}`,
  );
  // One text frame.
  return new Uint8Array([...bytes(upgrade), 0x81, address.length, ...bytes(address)]);
}

export default {
  async connect(socket, { NAME: name }) {
    const { localAddress } = await socket.opened;
    const place = `${name} ${localAddress}`;
    const writer = socket.writable.getWriter();
    let received = "";
    for await (const text of socket.readable.pipeThrough(new TextDecoderStream())) {
      received += text;
      const [head] = received.split("\r\n\r\n", 1);
      const body = received.slice(head.length + 4);
      const length = Number(/^content-length: (\d+)/imu.exec(head)?.[1] ?? 0);
      if (received.length < head.length + 4 + length) continue;
      await writer.write(await reply(head, body, place));
      received = "";
    }
  },
};
