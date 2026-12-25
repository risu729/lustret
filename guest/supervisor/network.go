package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	// Chrome sends every site connection here. Only the guest can reach it.
	proxyAddress = "127.0.0.1:19989"
	// The runtime hands requests for this name to the Network entrypoint. No
	// packet with it leaves the machine.
	networkURL = "http://network.lustret.internal/"
	// Managed Pateat asks here for the owner's vault and for its own service. The
	// runtime checks who asks.
	// Without a managed release nothing answers.
	vaultHost = "pateat.invalid"
	// Neither side sends more than this before the other has passed it on.
	// Keep it equal to the window in runtime/network.mjs.
	window = 256 << 10
	piece  = 32 << 10
	// How long Chrome may keep sending after the site has ended.
	linger = 10 * time.Second
)

// An error names the site. Chrome learns of it from the status.
var silent = log.New(io.Discard, "", 0)

var (
	errWindow  = errors.New("more data than the window allows")
	errRefused = errors.New("the runtime refuses this destination")
)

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

// Write drops what comes after the site has ended. The caller can still read
// the site's last answer, which an error here would cut off.
func (t *tunnel) Write(p []byte) (int, error) {
	sent := 0
	for sent < len(p) {
		t.mu.Lock()
		for t.credit <= 0 && t.err == nil {
			t.changed.Wait()
		}
		size, err := min(len(p)-sent, t.credit, piece), t.err
		if err == nil {
			t.credit -= size
		}
		t.mu.Unlock()
		if err == nil && t.socket.Write(t.ctx, websocket.MessageBinary, p[sent:sent+size]) != nil {
			err = t.end()
		}
		if errors.Is(err, io.EOF) {
			return len(p), nil
		}
		if err != nil {
			return sent, err
		}
		sent += size
	}
	return sent, nil
}

// end waits for the reason that receive found. A failed write means that the
// socket is closed, so there is one.
func (t *tunnel) end() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.err == nil {
		t.changed.Wait()
	}
	return t.err
}

func (t *tunnel) Close() error {
	return t.socket.Close(websocket.StatusNormalClosure, "")
}

// The HTTP transport asks for these but sets no deadline.

func (*tunnel) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (*tunnel) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (*tunnel) SetDeadline(time.Time) error      { return nil }
func (*tunnel) SetReadDeadline(time.Time) error  { return nil }
func (*tunnel) SetWriteDeadline(time.Time) error { return nil }

// splice returns once both directions have ended. Chrome sees a site's clean
// end only after its last byte, and a broken connection as broken.
func splice(client *net.TCPConn, site *tunnel) {
	var up sync.WaitGroup
	up.Go(func() {
		_, _ = io.Copy(site, client)
		_ = site.Close()
	})
	if _, err := io.Copy(client, site); err == nil {
		_ = client.CloseWrite()
		_ = client.SetReadDeadline(time.Now().Add(linger))
	} else {
		_ = client.SetLinger(0)
		_ = client.Close()
	}
	up.Wait()
	_ = client.Close()
}

// upload tells whether the transport has read a request's body to its end.
type upload struct {
	io.ReadCloser
	ended atomic.Bool
}

func (u *upload) Read(p []byte) (int, error) {
	n, err := u.ReadCloser.Read(p)
	if errors.Is(err, io.EOF) {
		u.ended.Store(true)
	}
	return n, err
}

// announceClose tells Chrome that the server will close the connection. In full
// duplex it does so without notice when an answer leaves an upload unread, and a
// request sent at that moment is lost.
func announceClose(r *http.Request, answer http.Header) {
	if body, ok := r.Body.(*upload); ok && !body.ended.Load() {
		answer.Set("Connection", "close")
	}
}

func passOn(r *http.Response) error {
	// This answer needs its own Connection header.
	if r.StatusCode != http.StatusSwitchingProtocols {
		announceClose(r.Request, r.Header)
	}
	return nil
}

func reportFailure(w http.ResponseWriter, r *http.Request, err error) {
	announceClose(r, w.Header())
	if errors.Is(err, errRefused) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	w.WriteHeader(http.StatusBadGateway)
}

// network is the HTTP proxy between Chrome and the runtime. The runtime
// decides which destinations it accepts and by which route it connects.
type network struct {
	address string
	client  *http.Client
	forward *httputil.ReverseProxy
	vault   *httputil.ReverseProxy
}

func newNetwork(address string, client *http.Client) *network {
	n := &network{address: address, client: client}
	n.vault = &httputil.ReverseProxy{
		Rewrite:        func(r *httputil.ProxyRequest) {},
		Transport:      client.Transport,
		ModifyResponse: passOn,
		ErrorHandler:   reportFailure,
		ErrorLog:       silent,
	}
	n.forward = &httputil.ReverseProxy{
		// Rewrite adds no header that tells the site about a proxy. Undo what the
		// library removes from a page's own request.
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.Host = r.In.Host
			r.Out.URL.RawQuery = r.In.URL.RawQuery
			for _, name := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if values, ok := r.In.Header[name]; ok {
					r.Out.Header[name] = values
				}
			}
		},
		Transport: &http.Transport{
			DisableCompression: true,
			IdleConnTimeout:    30 * time.Second,
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				site, status, err := n.dial(ctx, address)
				if status == http.StatusForbidden {
					return nil, errRefused
				}
				if err != nil {
					return nil, err
				}
				return site, nil
			},
		},
		FlushInterval:  -1,
		ModifyResponse: passOn,
		ErrorHandler:   reportFailure,
		ErrorLog:       silent,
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
		// Otherwise the server closes the request's body when the answer starts.
		// The transport may still read that body for its end, and the failure would
		// cut off the answer.
		_ = http.NewResponseController(w).EnableFullDuplex()
		if r.ContentLength != 0 {
			r.Body = &upload{ReadCloser: r.Body}
		}
		if r.URL.Host == vaultHost {
			n.vault.ServeHTTP(w, r)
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
	hijacked, buffered, err := http.NewResponseController(w).Hijack()
	client, ok := hijacked.(*net.TCPConn)
	if err != nil || !ok {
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
		ErrorLog:          silent,
	}
	go func() { _ = server.Serve(listener) }()
	return true
}
