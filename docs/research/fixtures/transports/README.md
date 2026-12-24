# Connections that leave without the proxy

[The probe](probe.mjs) starts Chrome with different flags, preferences and
managed policies. [The server](server.py) plays the sites, the HTTP proxy, the
DNS and a STUN server, and records which way each connection came. The proxy has
its own source address. No connection leaves the network namespace.

Use an unprivileged user on Linux amd64 with nested user namespaces, bubblewrap,
iproute2, OpenSSL, Python at `/usr/bin/python3.13`, the repository's Node
version and Chrome's shared libraries. Unpack Chrome as in the
[input setup](../delivery/README.md#prepare-the-inputs) and install aioquic into
its own directory.

```sh
/usr/bin/python3.13 -m pip install --only-binary=:all: --target "$aioquic" aioquic==1.10.0
bash docs/research/fixtures/transports/run.sh "$chrome" "$aioquic"
```

The run takes about 30 seconds. It prints one line per setup and `PASS` if every
[observation](../../network.md#what-chrome-sends-around-its-proxy) is the same.
