package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The Worker's part. A site that resets its connection breaks the tunnel.
func bridge(guest *tunnel, site net.Conn) {
	go func() {
		_, _ = io.Copy(site, guest)
		_ = site.Close()
	}()
	code := websocket.StatusNormalClosure
	if _, err := io.Copy(guest, site); err != nil {
		code = websocket.StatusInternalError
	}
	_ = guest.socket.Close(code, "")
	_ = site.Close()
}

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
		bridge(newTunnel(r.Context(), socket), conn)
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

// The server would otherwise first read the request to its end and close it,
// which can cut off an answer that has started.
func TestProxyPassesOnAnAnswerBeforeTheRequestEnds(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := http.NewResponseController(w).EnableFullDuplex(); err != nil {
			t.Error(err)
		}
		_, _ = io.CopyN(w, r.Body, 9)
	}))
	t.Cleanup(site.Close)
	var asked []string
	client := proxied(t, site, &asked)
	body, upload := io.Pipe()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://shop.example.com/", body)
	if err != nil {
		t.Fatal(err)
	}
	answered := make(chan string, 1)
	go func() {
		defer close(answered)
		response, err := client.Do(request)
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = response.Body.Close() }()
		answer, _ := io.ReadAll(response.Body)
		answered <- string(answer)
	}()
	_, _ = io.WriteString(upload, "synthetic")
	select {
	case answer := <-answered:
		if answer != "synthetic" {
			t.Errorf("answer %q", answer)
		}
	case <-time.After(5 * time.Second):
		t.Error("no answer before the end of the request")
	}
	_ = upload.Close()
	<-answered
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

// Both schemes, because Chrome tunnels one and asks the proxy for the other.
func eachScheme(t *testing.T, handler http.HandlerFunc, check func(t *testing.T, client *http.Client, address string)) {
	t.Helper()
	for scheme, start := range map[string]func(http.Handler) *httptest.Server{
		"http": httptest.NewServer, "https": httptest.NewTLSServer,
	} {
		t.Run(scheme, func(t *testing.T) {
			site := start(handler)
			t.Cleanup(site.Close)
			var asked []string
			check(t, proxied(t, site, &asked), scheme+"://shop.example.com")
		})
	}
}

func TestProxyDeliversAnAnswerThatComesBeforeTheUploadEnds(t *testing.T) {
	answer := bytes.Repeat([]byte("too large "), 30_000)
	upload := make([]byte, 8<<20)
	eachScheme(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		_, _ = w.Write(answer)
	}, func(t *testing.T, client *http.Client, address string) {
		t.Helper()
		for range 5 {
			status, got := fetch(t, client, address, upload)
			if status != http.StatusRequestEntityTooLarge || !bytes.Equal(got, answer) {
				t.Fatalf("status %d, %d bytes", status, len(got))
			}
		}
	})
}

// The server closes the connection after either answer. A request that follows
// without this notice is lost.
func TestProxyAnnouncesThatAnUnreadUploadClosesTheConnection(t *testing.T) {
	eachScheme(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
	}, func(t *testing.T, client *http.Client, address string) {
		t.Helper()
		if strings.HasPrefix(address, "https:") {
			t.Skip("Chrome talks to the site itself")
		}
		for host, want := range map[string]int{
			address: http.StatusRequestEntityTooLarge, "http://gone.example.com": http.StatusBadGateway,
		} {
			request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, host, bytes.NewReader(make([]byte, 8<<20)))
			if err != nil {
				t.Fatal(err)
			}
			response, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			_ = response.Body.Close()
			if response.StatusCode != want || !response.Close {
				t.Errorf("status %d, announced %t", response.StatusCode, response.Close)
			}
		}
	})
}

func TestProxyDoesNotCompleteABrokenAnswer(t *testing.T) {
	eachScheme(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "half a page")
		_ = http.NewResponseController(w).Flush()
		time.Sleep(50 * time.Millisecond)
		panic(http.ErrAbortHandler)
	}, func(t *testing.T, client *http.Client, address string) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, address, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		if got, err := io.ReadAll(response.Body); err == nil {
			t.Fatalf("%q looks complete", got)
		}
	})
}

func TestProxyKeepsTheRequest(t *testing.T) {
	const query = "z=100%&a=1;b=2&q=x&c=3"
	eachScheme(t, func(_ http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != query || r.Header.Get("X-Forwarded-For") != "page" {
			t.Errorf("query %q, header %q", r.URL.RawQuery, r.Header.Get("X-Forwarded-For"))
		}
	}, func(t *testing.T, client *http.Client, address string) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, address+"/s?"+query, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("X-Forwarded-For", "page")
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
	})
}

func TestProxyReportsRefusalsAndFailures(t *testing.T) {
	site := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(site.Close)
	var asked []string
	client := proxied(t, site, &asked)
	// The names of sites must not reach the supervisor's output.
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	for host, want := range map[string]int{"own.example.com": http.StatusForbidden, "gone.example.com": http.StatusBadGateway} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://"+host+"/", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err == nil {
			_ = response.Body.Close()
		}
		if err == nil || !strings.Contains(err.Error(), http.StatusText(want)) {
			t.Fatalf("%s: %v", host, err)
		}
		if status, _ := fetch(t, client, "http://"+host+"/", nil); status != want {
			t.Fatalf("%s: status %d", host, status)
		}
	}
	if logged.Len() != 0 {
		t.Fatalf("logged %q", logged.String())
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

func TestVaultRequests(t *testing.T) {
	var asked []string
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		asked = append(asked, r.Method+" "+r.Host+r.URL.String()+" "+r.Header.Get("Origin")+" "+string(body))
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(runtime.Close)
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			if address != "pateat.invalid:80" {
				t.Errorf("dialed %s", address)
			}
			return (&net.Dialer{}).DialContext(ctx, "tcp", runtime.Listener.Addr().String())
		},
	}}
	proxy := httptest.NewServer(newNetwork(networkURL, client))
	t.Cleanup(proxy.Close)
	through, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	chrome := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(through)}}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://pateat.invalid/vault", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Origin", "chrome-extension://synthetic")
	response, err := chrome.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	want := "POST pateat.invalid/vault chrome-extension://synthetic {}"
	if response.StatusCode != http.StatusForbidden || len(asked) != 1 || asked[0] != want {
		t.Errorf("got %d %q", response.StatusCode, asked)
	}
}
