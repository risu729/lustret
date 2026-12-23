package main

import (
	"bytes"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// A runtime that reaches one site under any accepted name.
func fakeRuntime(t *testing.T, site string, asked *[]string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		to := r.URL.Query().Get("to")
		*asked = append(*asked, to)
		switch {
		case strings.HasPrefix(to, "own."):
			w.WriteHeader(http.StatusForbidden)
			return
		case strings.HasPrefix(to, "gone."):
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		conn, err := (&net.Dialer{}).DialContext(r.Context(), "tcp", site)
		if err != nil {
			t.Error(err)
			return
		}
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		splice(newTunnel(r.Context(), socket), conn)
	}))
	t.Cleanup(server.Close)
	return server
}

// A client that uses the proxy the way Chrome does.
func proxied(t *testing.T, site *httptest.Server, asked *[]string) *http.Client {
	t.Helper()
	runtime := fakeRuntime(t, site.Listener.Addr().String(), asked)
	proxy := httptest.NewServer(newNetwork(runtime.URL+"/", runtime.Client()))
	t.Cleanup(proxy.Close)
	address, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	transport := &http.Transport{
		Proxy:           http.ProxyURL(address),
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // G402: a test site with a generated certificate.
	}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 20 * time.Second}
}

func fetch(t *testing.T, client *http.Client, address string, body []byte) (int, []byte) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, address, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	answer, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, answer
}

func TestProxyCarriesMoreThanOneWindowBothWays(t *testing.T) {
	body := bytes.Repeat([]byte("synthetic "), window/2)
	echo := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, name := range []string{"Via", "Forwarded", "X-Forwarded-For", "X-Forwarded-Host"} {
			if r.Header.Get(name) != "" {
				t.Errorf("the site got %s", name)
			}
		}
		if r.Host != "shop.example.com" {
			t.Errorf("host %q", r.Host)
		}
		received, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		_, _ = w.Write(received)
	})
	for scheme, start := range map[string]func(http.Handler) *httptest.Server{
		"http": httptest.NewServer, "https": httptest.NewTLSServer,
	} {
		t.Run(scheme, func(t *testing.T) {
			site := start(echo)
			t.Cleanup(site.Close)
			var asked []string
			client := proxied(t, site, &asked)
			for range 2 {
				status, answer := fetch(t, client, scheme+"://shop.example.com/", body)
				if status != http.StatusOK || !bytes.Equal(answer, body) {
					t.Fatalf("status %d, %d bytes", status, len(answer))
				}
			}
			port := map[string]string{"http": "80", "https": "443"}[scheme]
			if len(asked) != 1 || asked[0] != "shop.example.com:"+port {
				t.Fatalf("asked for %q", asked)
			}
		})
	}
}

func TestProxyReportsRefusalsAndFailures(t *testing.T) {
	site := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(site.Close)
	var asked []string
	client := proxied(t, site, &asked)
	for host, want := range map[string]string{"own.example.com": "Forbidden", "gone.example.com": "Bad Gateway"} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://"+host+"/", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err == nil {
			_ = response.Body.Close()
		}
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: %v", host, err)
		}
		if status, _ := fetch(t, client, "http://"+host+"/", nil); status != http.StatusBadGateway {
			t.Fatalf("%s: status %d", host, status)
		}
	}
}

func TestTunnelStopsAtTheWindow(t *testing.T) {
	// This peer reads messages but never says that it has passed them on.
	received := make(chan int)
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		for {
			_, data, err := socket.Read(r.Context())
			if err != nil {
				return
			}
			received <- len(data)
		}
	}))
	t.Cleanup(runtime.Close)
	tunnel, _, err := newNetwork(runtime.URL+"/", runtime.Client()).dial(t.Context(), "shop.example.com:443")
	if err != nil {
		t.Fatal(err)
	}
	written := make(chan error, 1)
	go func() {
		_, err := tunnel.Write(make([]byte, 2*window))
		written <- err
	}()
	total := 0
	for total < window {
		total += <-received
	}
	select {
	case more := <-received:
		t.Fatalf("%d bytes over the window", total+more-window)
	case err := <-written:
		t.Fatalf("the write ended: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	_ = tunnel.socket.CloseNow()
	if err := <-written; err == nil {
		t.Fatal("a lost tunnel accepted the rest")
	}
}
