package main

import (
	"bufio"
	"encoding/json"
	"io"
	"maps"
	"math"
	"net"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/risu729/lustret/guest/supervisor/internal/view"
)

const (
	// How long the runtime may take to connect after it asked for a view.
	viewWait = 20 * time.Second
	// How long Chrome may take to end a view.
	leaveLimit = 10 * time.Second
	// Chrome reports no change of the list of tabs in this mode.
	listEvery = time.Second
	// The owner gets at most ten frames per second.
	pace = 100 * time.Millisecond
	// Chrome drops frames while two others wait for their receipts. Once a cast
	// has sent two, a later one can be missing. After this time without another,
	// ask for the current state of the page.
	inFlight    = 2
	settle      = 500 * time.Millisecond
	messageSize = 64 << 10
	titleLimit  = 256
	// Chrome holds replies back while a page is busy or shows a dialog. More
	// commands than this would keep it from ending a view in time.
	backlog  = 1000
	tabLimit = 100
)

// wish is what the owner's page may ask for, one field in each message. No
// DevTools command and no address crosses this boundary.
type wish struct {
	// The page has shown the last frame.
	Ack     bool    `json:"ack"`
	Tab     string  `json:"tab"`
	Go      string  `json:"go"`
	Text    string  `json:"text"`
	Compose *string `json:"compose"`
	Key     *key    `json:"key"`
	Mouse   *mouse  `json:"mouse"`
	Wheel   *struct {
		X  float64 `json:"x"`
		Y  float64 `json:"y"`
		DX float64 `json:"dx"`
		DY float64 `json:"dy"`
	} `json:"wheel"`
	Dialog *struct {
		Accept bool   `json:"accept"`
		Text   string `json:"text"`
	} `json:"dialog"`
	// The value for the field of that turn, or none.
	Pick *struct {
		Turn  int     `json:"turn"`
		Value *string `json:"value"`
	} `json:"pick"`
}

// The name is one of keys or a printable ASCII character.
type key struct {
	Name  string `json:"name"`
	Shift bool   `json:"shift"`
	Ctrl  bool   `json:"ctrl"`
}

// Count is 2 for the second click of a double click.
type mouse struct {
	Type  string  `json:"type"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	Count int     `json:"count"`
}

// news is what the owner's page gets, one field in each message.
type news struct {
	Frame *picture `json:"frame,omitempty"`
	List  *list    `json:"list,omitempty"`
	// What a dialog of the page asks. An empty type means that it is gone.
	Dialog *question `json:"dialog,omitempty"`
	Field  *field    `json:"field,omitempty"`
}

type picture struct {
	Data   string `json:"data"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// Tab is the one that the owner sees, or empty.
type list struct {
	Tab  string `json:"tab"`
	Tabs []tab  `json:"tabs"`
	// How many wishes for a tab came before. The page sends no input until this
	// covers its last one.
	Asked int `json:"asked"`
}

type tab struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Origin string `json:"origin"`
}

type question struct {
	Type    string `json:"type"`
	Message string `json:"message"`
	Default string `json:"default"`
}

// The Windows key codes that Chrome wants with each key.
var keys = map[string]int{
	"Backspace": 8, "Tab": 9, "Enter": 13, "Escape": 27, "PageUp": 33, "PageDown": 34, "End": 35, "Home": 36,
	"ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40, "Delete": 46,
}

// Others could reach the browser itself.
var shortcuts = map[string]bool{"a": true, "z": true}

var mouseTypes = map[string]string{"down": "mousePressed", "move": "mouseMoved", "up": "mouseReleased"}

// origin shows whose page a tab is. Go's own parser rejects some addresses that
// Chrome accepts. It is empty for the browser's own pages.
func origin(address string) string {
	address = strings.TrimPrefix(address, "blob:")
	scheme, rest, _ := strings.Cut(address, ":")
	switch scheme {
	case "http", "https":
		rest, ok := strings.CutPrefix(rest, "//")
		if !ok {
			return ""
		}
		if end := strings.IndexAny(rest, "/?#"); end >= 0 {
			rest = rest[:end]
		}
		return scheme + "://" + rest[strings.LastIndex(rest, "@")+1:]
	case "about", "data":
		return scheme + ":"
	}
	return ""
}

func shorten(text string, limit int) string {
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit])
	}
	return text
}

type params = map[string]any

var onlyPages = params{"filter": []map[string]string{{"type": "page"}}}

// A command without a reply so far, and what to do with it.
type pending struct {
	session string
	then    func(json.RawMessage) bool
}

// viewer shows one tab at a time. Replies and events of Chrome arrive in any
// order here, unlike in exchange.
type viewer struct {
	b       *browser
	send    func(news)
	waiting map[int]pending
	pages   []tab
	shown   list
	target  string
	// The last tab that the page asked for.
	wanted string
	asked  int
	// An attachment that is under way must end before the view can.
	attaching bool
	// The newest frame, its cast, how many that one has sent so far and for how
	// many Chrome waits for a receipt.
	frame    *picture
	cast     int
	frames   int
	receipts int
	last     time.Time
	// The page has shown the frame that it got at that time.
	ready   bool
	sent    time.Time
	pressed bool
	// The page shows a dialog.
	asking bool
	found  finder
}

// tell sends a command without waiting for its reply.
func (v *viewer) tell(session, method string, given params, then func(json.RawMessage) bool) bool {
	v.b.last++
	v.waiting[v.b.last] = pending{session, then}
	return v.b.write(request{v.b.last, method, given, session}, time.Now().Add(leaveLimit))
}

func (v *viewer) page(method string, given params) bool {
	return v.b.session == "" || v.tell(v.b.session, method, given, nil)
}

func (v *viewer) start() bool {
	v.frames, v.receipts = 0, 0
	return v.page("Page.startScreencast", params{"format": "jpeg", "quality": 60})
}

// forget drops the commands of a session. Chrome never answers for a page that
// hangs, not even once its tab is closed.
func (v *viewer) forget(session string) {
	maps.DeleteFunc(v.waiting, func(_ int, p pending) bool { return session != "" && p.session == session })
}

// leave detaches from the tab. Its page keeps its state.
func (v *viewer) leave() bool {
	// Nobody could answer a dialog later, and its page would wait forever.
	if v.asking {
		v.send(news{Dialog: &question{}})
		if !v.answer(false, "") {
			return false
		}
	}
	// The page must not go on with a drag. Nothing is out there to click on.
	if v.pressed && !v.point(mouse{Type: "up", X: -1, Y: -1}) {
		return false
	}
	if !v.close() || !v.forsake() {
		return false
	}
	session := v.b.session
	v.b.session, v.target = "", ""
	v.frame, v.frames, v.receipts, v.pressed = nil, 0, 0, false
	v.forget(session)
	return session == "" || v.tell("", "Target.detachFromTarget", params{"sessionId": session}, nil)
}

func (v *viewer) enter(id string) bool {
	if v.attaching {
		v.wanted = id
		return true
	}
	if id == v.target || !v.listed(id) {
		// The page waits for a frame after each wish.
		return v.start()
	}
	if !v.leave() {
		return false
	}
	v.attaching, v.wanted = true, id
	return v.tell("", "Target.attachToTarget", params{"targetId": id, "flatten": true}, func(result json.RawMessage) bool {
		var session struct{ SessionID string }
		if json.Unmarshal(result, &session) != nil {
			v.attaching = false
			return v.wanted == id || v.enter(v.wanted)
		}
		// The tab can have closed or changed since the last list.
		return v.list(func() bool {
			v.attaching = false
			if v.wanted != id || !v.listed(id) {
				return v.tell("", "Target.detachFromTarget", params{"sessionId": session.SessionID}, nil) &&
					(v.wanted == id || v.enter(v.wanted))
			}
			v.b.session, v.target = session.SessionID, id
			return v.page("Page.enable", nil) &&
				v.page("Emulation.setFocusEmulationEnabled", params{"enabled": true}) && v.start()
		})
	})
}

func (v *viewer) list(then func() bool) bool {
	return v.tell("", "Target.getTargets", onlyPages, func(result json.RawMessage) bool {
		var found struct{ TargetInfos []target }
		// Without a list no tab is known to be a page of a site.
		if json.Unmarshal(result, &found) != nil {
			return false
		}
		v.pages = []tab{}
		for _, t := range found.TargetInfos {
			if from := origin(t.URL); from != "" && (len(v.pages) < tabLimit || t.TargetID == v.wanted) {
				v.pages = append(v.pages, tab{t.TargetID, shorten(t.Title, titleLimit), shorten(from, titleLimit)})
			}
		}
		// A tab can close or change to a page of the browser itself.
		return (v.target == "" || v.listed(v.target) || v.leave()) && (then == nil || then())
	})
}

func (v *viewer) listed(id string) bool {
	return slices.ContainsFunc(v.pages, func(t tab) bool { return t.ID == id })
}

// report sends the list of tabs if it differs from the last one.
func (v *viewer) report() {
	if v.pages == nil || v.shown.Tab == v.target && v.shown.Asked == v.asked && slices.Equal(v.shown.Tabs, v.pages) {
		return
	}
	v.shown = list{v.target, v.pages, v.asked}
	v.send(news{List: &v.shown})
}

// hear takes one reply or event of Chrome.
func (v *viewer) hear(a answer) bool {
	if a.ID != 0 {
		then := v.waiting[a.ID].then
		delete(v.waiting, a.ID)
		if then == nil {
			return true
		}
		ok := then(a.Result)
		v.report()
		return ok
	}
	if a.Method == "Target.detachedFromTarget" {
		var gone struct{ SessionID string }
		if json.Unmarshal(a.Params, &gone) != nil {
			return false
		}
		v.forget(gone.SessionID)
		if gone.SessionID == v.found.session && !v.forsake() {
			return false
		}
		if gone.SessionID == v.b.session {
			v.b.session = ""
			v.leave()
			v.report()
		}
		return true
	}
	if a.Method == "Page.javascriptDialogOpening" && a.Params == nil {
		// Its text was too long to receive, so nobody could answer it.
		return v.answer(false, "")
	}
	if a.SessionID != v.b.session || v.b.session == "" {
		return true
	}
	switch a.Method {
	case "Page.screencastFrame":
		var frame struct {
			Data      string
			SessionID int
			Metadata  struct{ DeviceWidth, DeviceHeight float64 }
		}
		if json.Unmarshal(a.Params, &frame) != nil {
			return false
		}
		if v.cast != frame.SessionID {
			v.cast, v.frames, v.receipts = frame.SessionID, 0, 0
		}
		v.frames++
		v.receipts++
		v.frame = &picture{
			frame.Data, int(math.Round(frame.Metadata.DeviceWidth)), int(math.Round(frame.Metadata.DeviceHeight)),
		}
		v.last = time.Now()
	case "Page.frameNavigated":
		var page struct {
			Frame struct{ ParentID, URL string }
		}
		if json.Unmarshal(a.Params, &page) != nil {
			return false
		}
		if page.Frame.ParentID != "" {
			return true
		}
		if !v.forsake() {
			return false
		}
		// Do not wait for the next list. A failed load has an address of its own.
		if u := page.Frame.URL; origin(u) == "" && !strings.HasPrefix(u, "chrome-error:") && !v.leave() {
			return false
		}
		return len(v.waiting) >= backlog || v.list(nil)
	case "Page.javascriptDialogOpening":
		var dialog struct{ Type, Message, DefaultPrompt string }
		if json.Unmarshal(a.Params, &dialog) != nil {
			return false
		}
		v.asking = true
		v.send(news{Dialog: &question{dialog.Type, shorten(dialog.Message, 4096), shorten(dialog.DefaultPrompt, 4096)}})
	case "Page.javascriptDialogClosed":
		v.asking = false
		v.send(news{Dialog: &question{}})
	}
	return true
}

// show passes on the newest frame once the page has taken the last one.
func (v *viewer) show(now time.Time) bool {
	if v.frame != nil && v.ready && now.Sub(v.sent) >= pace {
		frame := v.frame
		v.frame, v.ready, v.sent = nil, false, now
		v.send(news{Frame: frame})
		for ; v.receipts > 0; v.receipts-- {
			if !v.page("Page.screencastFrameAck", params{"sessionId": v.cast}) {
				return false
			}
		}
	}
	return v.frames < inFlight || v.frame != nil || now.Sub(v.last) < settle || v.start()
}

func (v *viewer) grant(w wish) bool {
	switch {
	case w.Ack:
		v.ready = true
	case w.Dialog != nil:
		// An answer can come after its dialog.
		return !v.asking || v.answer(w.Dialog.Accept, w.Dialog.Text)
	case w.Tab != "":
		v.asked++
		defer v.report()
		return v.enter(w.Tab)
	case len(v.waiting) >= backlog:
		return true
	case w.Go == "reload":
		return v.page("Page.reload", nil)
	case w.Go == "back":
		return v.back()
	case w.Text != "":
		return v.page("Input.insertText", params{"text": w.Text})
	case w.Compose != nil:
		end := len(utf16.Encode([]rune(*w.Compose)))
		return v.page("Input.imeSetComposition", params{"text": *w.Compose, "selectionStart": end, "selectionEnd": end})
	case w.Key != nil:
		return v.press(*w.Key)
	case w.Mouse != nil && mouseTypes[w.Mouse.Type] != "":
		return v.point(*w.Mouse)
	case w.Pick != nil:
		return v.pick(w.Pick.Turn, w.Pick.Value)
	case w.Wheel != nil:
		return v.page("Input.dispatchMouseEvent", params{
			"type": "mouseWheel", "x": w.Wheel.X, "y": w.Wheel.Y, "deltaX": w.Wheel.DX, "deltaY": w.Wheel.DY,
		})
	}
	return true
}

func (v *viewer) answer(accept bool, text string) bool {
	v.asking = false
	return v.page("Page.handleJavaScriptDialog", params{"accept": accept, "promptText": text})
}

func (v *viewer) back() bool {
	if v.b.session == "" {
		return true
	}
	session := v.b.session
	return v.tell(session, "Page.getNavigationHistory", nil, func(result json.RawMessage) bool {
		var history struct {
			CurrentIndex int
			Entries      []struct {
				ID  int
				URL string
			}
		}
		if json.Unmarshal(result, &history) != nil || history.CurrentIndex < 1 || history.CurrentIndex > len(history.Entries) {
			return true
		}
		entry := history.Entries[history.CurrentIndex-1]
		return origin(entry.URL) == "" || v.tell(session, "Page.navigateToHistoryEntry", params{"entryId": entry.ID}, nil)
	})
}

// press acts like a real key. A date field, a checkbox and some sites ignore text
// that comes without one.
func (v *viewer) press(k key) bool {
	event := params{"key": k.Name, "code": k.Name, "windowsVirtualKeyCode": keys[k.Name], "type": "rawKeyDown"}
	modifiers := 0
	if k.Shift {
		modifiers = 8
	}
	switch {
	case k.Ctrl && !shortcuts[k.Name]:
		return true
	case len(k.Name) == 1 && k.Name >= " " && k.Name <= "~":
		character := k.Name[0]
		upper := strings.ToUpper(k.Name)
		event["code"], event["windowsVirtualKeyCode"] = "", 0
		switch {
		case character == ' ':
			event["code"], event["windowsVirtualKeyCode"] = "Space", 32
		case character >= '0' && character <= '9':
			event["code"], event["windowsVirtualKeyCode"] = "Digit"+k.Name, int(character)
		case upper[0] >= 'A' && upper[0] <= 'Z':
			event["code"], event["windowsVirtualKeyCode"] = "Key"+upper, int(upper[0])
			if k.Name == upper {
				modifiers = 8
			}
		}
		if k.Ctrl {
			modifiers = 2
		} else {
			event["type"], event["text"] = "keyDown", k.Name
		}
	case keys[k.Name] == 0:
		return true
	case k.Name == "Enter":
		// Without its text the key submits no form and starts no line.
		event["type"], event["text"] = "keyDown", "\r"
	}
	if modifiers != 0 {
		event["modifiers"] = modifiers
	}
	if !v.page("Input.dispatchKeyEvent", event) {
		return false
	}
	delete(event, "text")
	event["type"] = "keyUp"
	return v.page("Input.dispatchKeyEvent", event)
}

func (v *viewer) point(m mouse) bool {
	event := params{"type": mouseTypes[m.Type], "x": m.X, "y": m.Y}
	if m.Type != "move" {
		event["button"], event["clickCount"] = "left", min(max(m.Count, 1), 3)
		v.pressed = m.Type == "down"
	}
	if v.pressed {
		event["button"], event["buttons"] = "left", 1
	}
	if m.Type != "up" {
		return v.page("Input.dispatchMouseEvent", event)
	}
	// The click can have opened something that no frame shows.
	session := v.b.session
	if !v.forsake() {
		return false
	}
	turn := v.found.turn
	return v.input("Input.dispatchMouseEvent", event, func() bool {
		return v.found.turn != turn || v.find(session, m.X, m.Y)
	})
}

// input calls then once the page has taken the event.
func (v *viewer) input(method string, event params, then func() bool) bool {
	if v.b.session == "" {
		return v.page(method, event)
	}
	return v.tell(v.b.session, method, event, func(json.RawMessage) bool { return then() })
}

// wishes ends at the first input that is no message.
func wishes(input io.Reader, received chan<- wish, done <-chan struct{}) {
	defer close(received)
	lines := bufio.NewReaderSize(input, messageSize)
	for {
		text, err := lines.ReadSlice('\n')
		var next wish
		if err != nil || json.Unmarshal(text, &next) != nil {
			return
		}
		select {
		case received <- next:
		case <-done:
			return
		}
	}
}

// listen waits for the runtime on a socket that only the guest's user can reach.
func listen(directory string) (*net.UnixListener, bool) {
	if directory == "" || os.Mkdir(directory, 0o700) != nil {
		return nil, false
	}
	listener, err := net.ListenUnix("unix", view.Address(directory))
	return listener, err == nil
}

func accept(listener *net.UnixListener, wait time.Duration) <-chan net.Conn {
	accepted := make(chan net.Conn, 1)
	go func() {
		defer close(accepted)
		if listener.SetDeadline(time.Now().Add(wait)) != nil {
			return
		}
		if conn, err := listener.Accept(); err == nil {
			accepted <- conn
		}
	}()
	return accepted
}

// view lets the owner act in the tabs until the connection ends or the
// controller asks for something else, which it returns. Without ok nothing is
// known about the browser any more. A failure of the connection alone changes
// nothing in the browser.
func (b *browser) view(conn net.Conn, received <-chan order, gone <-chan struct{}) (next *order, ok bool) {
	heard, done := make(chan answer), make(chan struct{})
	defer close(done)
	// The reader stops right after the reply to the last command. Nothing else
	// may read from Chrome until then.
	final := make(chan int, 1)
	if b.reply.SetReadDeadline(time.Time{}) != nil {
		return nil, false
	}
	go b.hearing(heard, final, done)
	wanted := make(chan wish)
	go wishes(conn, wanted, done)
	lines := json.NewEncoder(conn)
	open := true
	v := &viewer{b: b, waiting: map[int]pending{}, ready: true}
	v.send = func(message news) {
		// A page that takes nothing for this long is gone.
		if !open || conn.SetWriteDeadline(time.Now().Add(leaveLimit)) != nil {
			open = false
			return
		}
		if err := lines.Encode(message); err != nil {
			open = false
		}
	}
	defer func() { b.session = "" }()
	if !v.list(nil) {
		return nil, false
	}
	listed := time.Now()
	ticks := time.NewTicker(pace / 2)
	defer ticks.Stop()
	for open {
		good := true
		select {
		case <-b.exited:
			return nil, false
		case <-gone:
			open = false
		case asked := <-received:
			next, open = &asked, false
		case w, more := <-wanted:
			open, good = more, !more || v.grant(w)
		case a, more := <-heard:
			good = more && v.hear(a)
		case now := <-ticks.C:
			good = v.show(now)
			if good && now.Sub(listed) >= listEvery && len(v.waiting) < backlog {
				listed, good = now, v.list(nil)
			}
		}
		if !good {
			return nil, false
		}
	}
	return next, v.end(heard, final)
}

func (b *browser) hearing(heard chan<- answer, final <-chan int, done <-chan struct{}) {
	defer close(heard)
	last := 0
	for {
		a, ok := b.receive(true)
		if !ok {
			return
		}
		select {
		case last = <-final:
		default:
		}
		select {
		case heard <- a:
		case <-done:
			return
		}
		if last != 0 && a.ID == last {
			return
		}
	}
}

// end leaves Chrome without a session, so that it sends no event afterwards.
func (v *viewer) end(heard <-chan answer, final chan<- int) bool {
	deadline := time.Now().Add(leaveLimit)
	if v.b.reply.SetReadDeadline(deadline) != nil {
		return false
	}
	v.send = func(news) {}
	for v.attaching || v.found.entering > 0 {
		if a, ok := <-heard; !ok || !v.hear(a) {
			return false
		}
	}
	if !v.leave() {
		return false
	}
	final <- v.b.last + 1
	if !v.tell("", "Browser.getVersion", nil, nil) {
		return false
	}
	last := v.b.last
	for a := range heard {
		if a.ID == last {
			_, more := <-heard
			return !more && v.b.frames.Buffered() == 0
		}
	}
	return false
}

// watch opens the socket for one view and reports its start and end.
func (b *browser) watch(asked order, output io.Writer, received <-chan order, gone <-chan struct{}) (next *order, ok bool) {
	directory := view.Directory(asked.id)
	listener, ok := listen(directory)
	defer func() { _ = os.RemoveAll(directory) }()
	if !ok {
		return nil, false
	}
	defer func() { _ = listener.Close() }()
	if _, err := io.WriteString(output, "viewing "+asked.id+"\n"); err != nil {
		return nil, false
	}
	accepted := accept(listener, viewWait)
	select {
	case <-b.exited:
		return nil, false
	case <-gone:
	case other := <-received:
		next = &other
	case conn := <-accepted:
		if conn != nil {
			next, ok = b.view(conn, received, gone)
			_ = conn.Close()
		}
	}
	if !ok {
		return nil, false
	}
	// Someone can have connected at the last moment.
	_ = listener.Close()
	if late := <-accepted; late != nil {
		_ = late.Close()
	}
	_, err := io.WriteString(output, "viewed "+asked.id+"\n")
	return next, err == nil
}
