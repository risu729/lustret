package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	// Chrome sends every site connection here. Only the guest can reach it.
	proxyAddress = "127.0.0.1:19989"
	// The runtime hands requests for this name to the Network entrypoint. No
	// packet with it leaves the machine.
	networkURL = "http://network.lustret.internal/"
	// Neither side sends more than this before the other has passed it on.
	// Keep it equal to the window in runtime/network.mjs.
	window = 1 << 20
	piece  = 32 << 10
)

var errWindow = errors.New("more data than the window allows")

// tunnel carries the bytes of one TCP connection over one WebSocket. A binary
// message holds data. A text message holds the number of bytes passed on.
type tunnel struct {
	ctx      context.Context // Reads and writes outlive the request that opened the tunnel.
	socket   *websocket.Conn
	mu       sync.Mutex
	changed  *sync.Cond
	received bytes.Buffer
	credit   int
	err      error
}

func newTunnel(ctx context.Context, socket *websocket.Conn) *tunnel {
	t := &tunnel{ctx: context.WithoutCancel(ctx), socket: socket, credit: window}
	t.changed = sync.NewCond(&t.mu)
	socket.SetReadLimit(window)
	go t.receive()
	return t
}

func (t *tunnel) receive() {
	for {
		kind, data, err := t.socket.Read(t.ctx)
		if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
			err = io.EOF
		}
		t.mu.Lock()
		if err == nil && kind == websocket.MessageText {
			var count int
			count, err = strconv.Atoi(string(data))
			t.credit += count
		} else if err == nil {
			if t.received.Len()+len(data) > window {
				err = errWindow
			}
			t.received.Write(data)
		}
		t.err = err
		t.changed.Broadcast()
		t.mu.Unlock()
		if err != nil {
			_ = t.socket.CloseNow()
			return
		}
	}
}

func (t *tunnel) Read(p []byte) (int, error) {
	t.mu.Lock()
	for t.received.Len() == 0 && t.err == nil {
		t.changed.Wait()
	}
	n, _ := t.received.Read(p)
	err := t.err
	t.mu.Unlock()
	if n == 0 {
		return 0, err
	}
	// A failure here also ends receive, which reports it after the last byte.
	_ = t.socket.Write(t.ctx, websocket.MessageText, []byte(strconv.Itoa(n)))
	return n, nil
}

func (t *tunnel) Write(p []byte) (int, error) {
	sent := 0
	for sent < len(p) {
		t.mu.Lock()
		for t.credit <= 0 && t.err == nil {
			t.changed.Wait()
		}
		size, err := min(len(p)-sent, t.credit, piece), t.err
		if err != nil {
			t.mu.Unlock()
			return sent, err
		}
		t.credit -= size
		t.mu.Unlock()
		if err := t.socket.Write(t.ctx, websocket.MessageBinary, p[sent:sent+size]); err != nil {
			return sent, err
		}
		sent += size
	}
	return sent, nil
}

func (t *tunnel) Close() error {
	return t.socket.Close(websocket.StatusNormalClosure, "")
}

// splice returns once both directions have ended.
func splice(a, b io.ReadWriteCloser) {
	var copies sync.WaitGroup
	forward := func(dst, src io.ReadWriteCloser) {
		_, _ = io.Copy(dst, src)
		_ = dst.Close()
		_ = src.Close()
	}
	copies.Go(func() { forward(a, b) })
	copies.Go(func() { forward(b, a) })
	copies.Wait()
}

// network is the HTTP proxy between Chrome and the runtime. The runtime
// decides which destinations it accepts and by which route it connects.
type network struct {
	address string
	client  *http.Client
	forward *httputil.ReverseProxy
}

func newNetwork(address string, client *http.Client) *network {
	n := &network{address: address, client: client}
	n.forward = &httputil.ReverseProxy{
		// Rewrite adds no header that tells the site about a proxy.
		Rewrite: func(r *httputil.ProxyRequest) { r.Out.Host = r.In.Host },
		Transport: &http.Transport{
			DisableCompression: true,
			IdleConnTimeout:    30 * time.Second,
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				site, _, err := n.dial(ctx, address)
				if err != nil {
					return nil, err
				}
				near, far := net.Pipe()
				go splice(far, site)
				return near, nil
			},
		},
		FlushInterval: -1,
	}
	return n
}

// dial also returns the status that explains a refusal to Chrome.
func (n *network) dial(ctx context.Context, address string) (*tunnel, int, error) {
	target := n.address + "?to=" + url.QueryEscape(address)
	socket, response, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPClient: n.client}) //nolint:bodyclose // The library closes it.
	if err != nil {
		status := http.StatusBadGateway
		if response != nil && response.StatusCode == http.StatusForbidden {
			status = http.StatusForbidden
		}
		return nil, status, err
	}
	return newTunnel(ctx, socket), http.StatusOK, nil
}

func (n *network) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		if r.URL.Scheme != "http" || r.URL.Host == "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n.forward.ServeHTTP(w, r)
		return
	}
	site, status, err := n.dial(r.Context(), r.Host)
	if err != nil {
		w.WriteHeader(status)
		return
	}
	client, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		_ = site.Close()
		return
	}
	early := make([]byte, buffered.Reader.Buffered())
	_, _ = io.ReadFull(buffered, early)
	_, err = io.WriteString(client, "HTTP/1.1 200 Connected\r\n\r\n")
	if err == nil {
		_, err = site.Write(early)
	}
	if err != nil {
		_ = client.Close()
	}
	splice(client, site)
}

// serveNetwork must listen before Chrome starts. Without a proxy no site opens.
func serveNetwork(ctx context.Context) bool {
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", proxyAddress)
	if err != nil {
		return false
	}
	server := &http.Server{
		Handler:           newNetwork(networkURL, &http.Client{Transport: &http.Transport{}}),
		ReadHeaderTimeout: 30 * time.Second,
	}
	go func() { _ = server.Serve(listener) }()
	return true
}
