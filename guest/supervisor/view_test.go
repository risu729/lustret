package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/view"
)

func TestOrigin(t *testing.T) {
	for address, want := range map[string]string{
		"https://example.test/a?b#c":           "https://example.test",
		"http://user:x@example.test:8080/":     "http://example.test:8080",
		"https://example.test@other.test/":     "https://other.test",
		"https://xn--80ak6aa92e.test":          "https://xn--80ak6aa92e.test",
		"blob:https://example.test/id":         "https://example.test",
		"about:blank":                          "about:",
		"data:text/html,https://example.test/": "data:",
		"chrome://settings/":                   "",
		"chrome-extension://example/x.html":    "",
		"https:example.test":                   "",
	} {
		if got := origin(address); got != want {
			t.Errorf("origin of %s is %q", address, got)
		}
	}
}

// screen is a synthetic Chrome that sends events by itself.
type screen struct {
	in  *os.File
	out *os.File
	mu  sync.Mutex
	// Each command as "session method params".
	seen []string
	tabs string
	// The address of the earlier page of the tab.
	earlier string
	// Commands for a page get no reply.
	silent bool
	// Chrome fails to attach to this tab.
	closed string
	// What the page finds under a click, and whether a frame of another site is there.
	offer  string
	framed bool
	open   bool
}

func (s *screen) event(session, method, params string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = fmt.Fprintf(s.out, `{"method":%q,"params":%s,"sessionId":%q}`+"\x00", method, params, session)
}

func (s *screen) frame(data string) {
	s.event("X", "Page.screencastFrame", `{"data":"`+data+`","sessionId":5,"metadata":{"deviceWidth":800,"deviceHeight":600}}`)
}

func (s *screen) serve() {
	defer release(s.out)
	lines := bufio.NewReader(s.in)
	for {
		raw, err := lines.ReadBytes(0)
		if err != nil {
			return
		}
		var got struct {
			ID                int
			Method, SessionID string
			Params            json.RawMessage
		}
		if json.Unmarshal(raw[:len(raw)-1], &got) != nil {
			return
		}
		result := "{}"
		s.mu.Lock()
		s.seen = append(s.seen, strings.TrimSpace(got.SessionID+" "+got.Method+" "+string(got.Params)))
		switch got.Method {
		case "Target.getTargets":
			result = `{"targetInfos":` + s.tabs + `}`
		case "Target.attachToTarget":
			result = `{"sessionId":"X"}`
			if strings.Contains(string(got.Params), `"I"`) {
				result = `{"sessionId":"Y"}`
			}
		case "Page.getLayoutMetrics":
			// Both pages are scrolled.
			result = `{"cssVisualViewport":{"pageX":0,"pageY":100}}`
		case "DOM.getNodeForLocation":
			result = `{"backendNodeId":7,"frameId":"F"}`
		case "DOM.describeNode":
			result = `{"node":{"nodeName":"SELECT"}}`
			if got.SessionID == "X" && s.framed {
				result = `{"node":{"nodeName":"IFRAME","frameId":"I"}}`
			}
		case "DOM.getBoxModel":
			result = `{"model":{"content":[20,30,120,30,120,130,20,130]}}`
		case "Page.createIsolatedWorld":
			result = `{"executionContextId":3}`
		case "DOM.resolveNode":
			result = `{"object":{"objectId":"o"}}`
		case "Runtime.callFunctionOn":
			result = `{"result":{"value":null}}`
			if strings.Contains(string(got.Params), ":open") {
				result = fmt.Sprintf(`{"result":{"value":%t}}`, s.open)
				break
			}
			if s.offer != "" && !strings.Contains(string(got.Params), `"arguments"`) {
				result = `{"result":{"value":` + s.offer + `}}`
			}
		case "Page.getNavigationHistory":
			result = fmt.Sprintf(`{"currentIndex":1,"entries":[{"id":11,"url":%q},{"id":12}]}`, s.earlier)
		}
		silent := s.silent && got.SessionID != ""
		s.mu.Unlock()
		if silent {
			continue
		}
		if got.Method == "Target.attachToTarget" {
			s.event("", "Target.attachedToTarget", "{}")
		}
		if got.Method == "Target.detachFromTarget" {
			// The last frames can still be on their way.
			s.frame("late")
			s.event("", "Target.detachedFromTarget", string(got.Params))
		}
		s.mu.Lock()
		kind := "result"
		if got.Method == "Target.attachToTarget" && s.closed != "" && strings.Contains(string(got.Params), s.closed) {
			kind, result = "error", `{"code":-32602,"message":"No target with given id found"}`
		}
		_, err = fmt.Fprintf(s.out, `{"id":%d,%q:%s}`+"\x00", got.ID, kind, result)
		s.mu.Unlock()
		if err != nil {
			return
		}
	}
}

func (s *screen) commands(prefix string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(s.seen), func(c string) bool { return !strings.HasPrefix(c, prefix) })
}

func (s *screen) wait(t *testing.T, command string) {
	t.Helper()
	for end := time.Now().Add(3 * time.Second); len(s.commands(command)) == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("missing %s in %q", command, s.commands(""))
		}
	}
}

const (
	viewID  = "0f8fad5b-d9cb-469f-a165-70867728950e"
	twoTabs = `[{"targetId":"A","type":"page","title":"Shop","url":"https://a.test/x"},` +
		`{"targetId":"S","type":"page","title":"Settings","url":"chrome://settings/"},` +
		`{"targetId":"B","type":"page","title":"Pay","url":"https://b.test/"}]`
)

type trial struct {
	*screen
	b        *browser
	received chan order
	gone     chan struct{}
	conn     net.Conn
	lines    *json.Decoder
	ended    chan bool
	next     *order
}

// begin opens a view and connects to it as the runtime does.
func begin(t *testing.T) *trial {
	t.Helper()
	in, command, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	reply, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	r := &trial{
		screen: &screen{in: in, out: out, tabs: twoTabs, earlier: "https://b.test/"},
		b: &browser{
			command: command, reply: reply, frames: bufio.NewReaderSize(reply, 64<<10), exited: make(chan struct{}),
		},
		received: make(chan order), gone: make(chan struct{}), ended: make(chan bool, 1),
	}
	go r.serve()
	t.Cleanup(func() {
		release(command)
		release(reply)
	})
	output, report := io.Pipe()
	go func() {
		var ok bool
		r.next, ok = r.b.watch(order{"view", viewID, ""}, report, r.received, r.gone)
		_ = report.Close()
		r.ended <- ok
	}()
	transcript := bufio.NewReader(output)
	if text, err := transcript.ReadString('\n'); err != nil || text != "viewing "+viewID+"\n" {
		t.Fatalf("unexpected report %q", text)
	}
	go func() { _, _ = io.Copy(io.Discard, transcript) }()
	r.conn, err = net.DialUnix("unix", nil, view.Address(view.Directory(viewID)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.conn.Close() })
	r.lines = json.NewDecoder(r.conn)
	return r
}

func (r *trial) ask(t *testing.T, wish string) {
	t.Helper()
	if _, err := io.WriteString(r.conn, wish+"\n"); err != nil {
		t.Fatal(err)
	}
}

func (r *trial) hear(t *testing.T, want string) {
	t.Helper()
	var got json.RawMessage
	if r.conn.SetReadDeadline(time.Now().Add(3*time.Second)) != nil || r.lines.Decode(&got) != nil || string(got) != want {
		t.Fatalf("got %s instead of %s", got, want)
	}
}

// finish checks that the browser can go on after the view.
func (r *trial) finish(t *testing.T) {
	t.Helper()
	select {
	case ok := <-r.ended:
		if !ok {
			t.Fatal("the view failed")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the view did not end")
	}
	if _, err := os.Lstat(view.Directory(viewID)); err == nil {
		t.Fatal("the socket is still there")
	}
	if pages, ok := r.b.pages(time.Now().Add(time.Second)); !ok || len(pages) == 0 || r.b.session != "" {
		t.Fatal("the browser is out of step")
	}
}

const (
	tabs  = `"tabs":[{"id":"A","title":"Shop","origin":"https://a.test"},{"id":"B","title":"Pay","origin":"https://b.test"}]`
	noTab = `{"list":{"tab":"",` + tabs + `,"asked":0}}`

	noDialog = `{"dialog":{"type":"","message":"","default":""}}`
	internal = `{"targetId":"B","type":"page","title":"Settings","url":"chrome://settings/"}`
)

func inTab(id string, asked int) string {
	return fmt.Sprintf(`{"list":{"tab":%q,%s,"asked":%d}}`, id, tabs, asked)
}

// enter asks for tab B and gets there.
func (r *trial) enter(t *testing.T, asked int) {
	t.Helper()
	r.ask(t, `{"tab":"B"}`)
	r.hear(t, inTab("", asked))
	r.hear(t, inTab("B", asked))
}

func TestView(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	// Without a tab there is nothing to act on.
	r.ask(t, `{"text":"lost"}`)
	r.ask(t, `{"tab":"S"}`)
	r.hear(t, inTab("", 1))
	r.enter(t, 2)
	r.wait(t, "X Page.startScreencast")
	r.frame("one")
	r.hear(t, `{"frame":{"data":"one","width":800,"height":600}}`)
	r.wait(t, "X Page.screencastFrameAck")
	// The page is slow. It gets only the newest frame then.
	r.frame("two")
	r.frame("three")
	time.Sleep(3 * pace)
	if acks := r.commands("X Page.screencastFrameAck"); len(acks) != 1 {
		t.Fatalf("Chrome got %d receipts", len(acks))
	}
	r.ask(t, `{"ack":true}`)
	r.hear(t, `{"frame":{"data":"three","width":800,"height":600}}`)
	// Chrome can have dropped a fourth one.
	time.Sleep(settle + 2*pace)
	if casts := r.commands("X Page.startScreencast"); len(casts) != 2 {
		t.Fatalf("%d casts", len(casts))
	}
	if acks := r.commands("X Page.screencastFrameAck"); len(acks) != 3 {
		t.Fatalf("Chrome got %d receipts", len(acks))
	}
	r.event("X", "Page.javascriptDialogOpening", `{"type":"confirm","message":"Sure?","defaultPrompt":""}`)
	r.hear(t, `{"dialog":{"type":"confirm","message":"Sure?","default":""}}`)
	r.event("X", "Page.javascriptDialogClosed", `{}`)
	r.hear(t, noDialog)

	for _, wish := range []string{
		`{"mouse":{"type":"down","x":1,"y":2}}`, `{"mouse":{"type":"move","x":3,"y":2}}`,
		`{"mouse":{"type":"up","x":3,"y":2}}`, `{"mouse":{"type":"other"}}`,
		`{"wheel":{"x":1,"y":2,"dx":0,"dy":50}}`, `{"compose":"やま"}`, `{"text":"山"}`,
		`{"key":{"name":"Enter"}}`, `{"key":{"name":"Tab","shift":true}}`, `{"key":{"name":"F12"}}`,
		// The dialog is gone.
		`{"dialog":{"accept":true,"text":"ok"}}`, `{"go":"back"}`, `{"go":"reload"}`,
	} {
		r.ask(t, wish)
	}
	r.wait(t, "X Page.reload")
	r.wait(t, "X Page.navigateToHistoryEntry")
	want := []string{
		`{"button":"left","buttons":1,"clickCount":1,"type":"mousePressed","x":1,"y":2}`,
		`{"button":"left","buttons":1,"type":"mouseMoved","x":3,"y":2}`,
		`{"button":"left","clickCount":1,"type":"mouseReleased","x":3,"y":2}`,
		`{"deltaX":0,"deltaY":50,"type":"mouseWheel","x":1,"y":2}`,
	}
	if got := r.commands("X Input.dispatchMouseEvent"); strings.Join(got, "") !=
		"X Input.dispatchMouseEvent "+strings.Join(want, "X Input.dispatchMouseEvent ") {
		t.Errorf("mouse events %q", got)
	}
	want = []string{
		`X Input.imeSetComposition {"selectionEnd":2,"selectionStart":2,"text":"やま"}`,
		`X Input.insertText {"text":"山"}`,
		`X Input.dispatchKeyEvent {"code":"Enter","key":"Enter","text":"\r","type":"keyDown","windowsVirtualKeyCode":13}`,
		`X Input.dispatchKeyEvent {"code":"Enter","key":"Enter","type":"keyUp","windowsVirtualKeyCode":13}`,
		`X Input.dispatchKeyEvent {"code":"Tab","key":"Tab","modifiers":8,"type":"rawKeyDown","windowsVirtualKeyCode":9}`,
		`X Input.dispatchKeyEvent {"code":"Tab","key":"Tab","modifiers":8,"type":"keyUp","windowsVirtualKeyCode":9}`,
	}
	got := slices.DeleteFunc(r.commands("X Input."), func(c string) bool { return strings.Contains(c, "MouseEvent") })
	if !slices.Equal(got, want) {
		t.Errorf("input %q", got)
	}
	r.wait(t, `X Page.navigateToHistoryEntry {"entryId":11}`)
	if answers := r.commands("X Page.handleJavaScriptDialog"); len(answers) != 0 {
		t.Errorf("answered no dialog with %q", answers)
	}
	_ = r.conn.Close()
	r.finish(t)
	if r.next != nil {
		t.Fatal("nobody asked for anything else")
	}
}

func TestViewEnds(t *testing.T) {
	for name, end := range map[string]func(*trial){
		"order":   func(r *trial) { r.received <- order{"close", viewID, ""} },
		"driver":  func(r *trial) { close(r.gone) },
		"garbage": func(r *trial) { _, _ = io.WriteString(r.conn, "{\n") },
		"flood":   func(r *trial) { _, _ = io.WriteString(r.conn, strings.Repeat(" ", messageSize+1)) },
	} {
		t.Run(name, func(t *testing.T) {
			r := begin(t)
			r.hear(t, noTab)
			r.enter(t, 1)
			end(r)
			r.finish(t)
			if (r.next != nil) != (name == "order") {
				t.Fatalf("next is %v", r.next)
			}
		})
	}
}

// The owner decides by the origin where to type, so it must not wait for the
// next list, which comes once a second.
func TestViewOfNavigation(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.enter(t, 1)
	start := time.Now()
	for _, next := range []string{"https://one.test", "https://two.test", "https://three.test"} {
		r.mu.Lock()
		r.tabs = `[{"targetId":"B","type":"page","title":"Pay","url":"` + next + `/x"}]`
		r.mu.Unlock()
		r.event("X", "Page.frameNavigated", `{"frame":{"id":"B","url":"`+next+`/x"}}`)
		r.hear(t, `{"list":{"tab":"B","tabs":[{"id":"B","title":"Pay","origin":"`+next+`"}],"asked":1}}`)
	}
	if spent := time.Since(start); spent > 1500*time.Millisecond {
		t.Errorf("three navigations were shown after %s", spent)
	}
	_ = r.conn.Close()
	r.finish(t)
}

// The owner gets no page of the browser itself, however a tab came to it.
func TestViewOfInternalPages(t *testing.T) {
	const nothing = `{"list":{"tab":"","tabs":[],"asked":1}}`
	for name, change := range map[string]func(*trial){
		"list": func(*trial) {},
		"navigation": func(r *trial) {
			r.event("X", "Page.frameNavigated", `{"frame":{"id":"B","url":"chrome://settings/"}}`)
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := begin(t)
			r.earlier = "chrome://version/"
			r.hear(t, noTab)
			r.enter(t, 1)
			r.wait(t, "X Page.startScreencast")
			r.ask(t, `{"go":"back"}`)
			r.wait(t, "X Page.getNavigationHistory")
			// Neither is a page of the browser.
			r.event("X", "Page.frameNavigated", `{"frame":{"id":"F","parentId":"B","url":"about:srcdoc"}}`)
			r.event("X", "Page.frameNavigated", `{"frame":{"id":"B","url":"chrome-error://chromewebdata/"}}`)
			r.mu.Lock()
			r.tabs = `[` + internal + `]`
			r.mu.Unlock()
			change(r)
			r.hear(t, nothing)
			r.wait(t, "Target.detachFromTarget")
			if back := r.commands("X Page.navigateToHistoryEntry"); len(back) != 0 {
				t.Errorf("went back with %q", back)
			}
			_ = r.conn.Close()
			r.finish(t)
		})
	}
}

// The next tab must not get the answer to a dialog of this one, nor its drag.
func TestLeaveTab(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.enter(t, 1)
	r.event("X", "Page.javascriptDialogOpening", `{"type":"alert","message":"Hi","defaultPrompt":""}`)
	r.hear(t, `{"dialog":{"type":"alert","message":"Hi","default":""}}`)
	r.ask(t, `{"mouse":{"type":"down","x":1,"y":2}}`)
	r.ask(t, `{"tab":"A"}`)
	r.hear(t, noDialog)
	// Its page would wait forever otherwise.
	r.wait(t, `X Page.handleJavaScriptDialog {"accept":false,"promptText":""}`)
	r.wait(t, `X Input.dispatchMouseEvent {"button":"left","clickCount":1,"type":"mouseReleased","x":-1,"y":-1}`)
	_ = r.conn.Close()
	r.finish(t)
}

// A page that never answers must not collect more than Chrome can end in time.
func TestBacklog(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.enter(t, 1)
	r.wait(t, "X Page.startScreencast")
	r.mu.Lock()
	r.silent = true
	r.mu.Unlock()
	go func() { _, _ = io.WriteString(r.conn, strings.Repeat(`{"go":"reload"}`+"\n", 5*backlog)) }()
	time.Sleep(300 * time.Millisecond)
	if sent := len(r.commands("X Page.reload")); sent == 0 || sent > backlog {
		t.Fatalf("%d commands without a reply", sent)
	}
	// Another tab still works.
	r.mu.Lock()
	r.silent = false
	r.mu.Unlock()
	r.ask(t, `{"tab":"A"}`)
	r.hear(t, inTab("", 2))
	r.hear(t, inTab("A", 2))
	r.ask(t, `{"text":"x"}`)
	r.wait(t, "X Input.insertText")
	_ = r.conn.Close()
	r.finish(t)
}

// The page counts its wishes, so that it knows which tab its input reaches.
func TestLastTabWins(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.ask(t, `{"tab":"B"}`+"\n"+`{"tab":"A"}`+"\n"+`{"tab":"B"}`+"\n"+`{"tab":"A"}`)
	var last struct {
		List struct {
			Tab   string
			Asked int
		}
	}
	for last.List.Tab == "" || last.List.Asked < 4 {
		if r.conn.SetReadDeadline(time.Now().Add(3*time.Second)) != nil || r.lines.Decode(&last) != nil {
			t.Fatal("no list covers the last wish")
		}
	}
	if last.List.Tab != "A" {
		t.Fatalf("shows %q instead of the last tab", last.List.Tab)
	}
	// The page has dropped its picture, also if nothing changes.
	r.ask(t, `{"tab":"A"}`)
	r.hear(t, inTab("A", 5))
	for end := time.Now().Add(3 * time.Second); len(r.commands("X Page.startScreencast")) < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no new picture")
		}
	}
	_ = r.conn.Close()
	r.finish(t)
}

// A tab can close while the view attaches to it. The later wish still counts.
func TestLastTabAfterFailure(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.mu.Lock()
	r.closed = `"targetId":"B"`
	r.mu.Unlock()
	r.ask(t, `{"tab":"B"}`+"\n"+`{"tab":"A"}`)
	r.wait(t, "X Page.startScreencast")
	if attached := r.commands("Target.attachToTarget"); !strings.Contains(attached[len(attached)-1], `"A"`) {
		t.Fatalf("attached with %q", attached)
	}
	_ = r.conn.Close()
	r.finish(t)
}

// The view must also end while tabs still change.
func TestEndDuringChanges(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.ask(t, `{"tab":"B"}`+"\n"+`{"tab":"A"}`+"\n"+`{"tab":"B"}`)
	_ = r.conn.Close()
	r.finish(t)
}

// A closed tab ends its session. The view goes on without it.
func TestViewOfClosedTab(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.enter(t, 1)
	r.event("", "Target.detachedFromTarget", `{"sessionId":"X"}`)
	r.hear(t, inTab("", 1))
	r.enter(t, 2)
	close(r.gone)
	r.finish(t)
}

func TestViewWithoutChrome(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	close(r.b.exited)
	if <-r.ended {
		t.Fatal("the view outlived its browser")
	}
}
