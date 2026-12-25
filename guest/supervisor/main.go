// Command supervisor owns one Chrome process, its private debugging pipe and
// the browse relay paired with it. It accepts only requests to delete one
// site's data, to show the tabs to the owner and to close the browser. No
// browser protocol message or child output crosses the outer control channel.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/bus"
	"github.com/risu729/lustret/guest/supervisor/internal/share"
)

const (
	home    = "/home/guest"
	profile = home + "/profile"
	binary  = "/opt/google/chrome/chrome"

	// A list of tabs can contain long addresses.
	frameLimit = 16 << 20
)

// Set from the verified Chrome package at build time.
var product string

// A script cannot answer a prompt outside the page. This denies permissions, the
// image's policies switch off printing and the translation, and Selkies answers the
// file dialogs.
func chrome(ctx context.Context, screen string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary,
		"--no-first-run", "--no-default-browser-check",
		"--accept-lang=en-US,en,ja-JP,ja",
		"--deny-permission-prompts", "--silent-debugger-extension-api",
		"--remote-debugging-pipe", "--user-data-dir="+profile,
		"--proxy-server=http://"+proxyAddress, "about:blank")
	cmd.Dir = home
	cmd.Env = []string{
		bus.Variable, "DISPLAY=" + screen, "HOME=" + home, "LANG=C.UTF-8", "PATH=/usr/bin:/bin", "TZ=Asia/Tokyo",
	}
	return cmd
}

// Reject ambiguous ownership. Never remove a stale Chrome lock.
func unlocked(path string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0o077 != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() {
		return false
	}
	for _, name := range []string{"SingletonCookie", "SingletonLock", "SingletonSocket", "DevToolsActivePort"} {
		if _, err := os.Lstat(filepath.Join(path, name)); !errors.Is(err, os.ErrNotExist) {
			return false
		}
	}
	return true
}

type browser struct {
	command *os.File
	reply   *os.File
	frames  *bufio.Reader
	child   *exec.Cmd
	last    int
	// The page that commands go to, and the only event that can come before the
	// next reply.
	session string
	event   string
	exited  chan struct{}
	exitErr error
}

// These are local pipe ends, never output files. Protocol failure and
// child status determine the outcome independently of descriptor cleanup.
func release(file *os.File) {
	_ = file.Close()
}

func start(cmd *exec.Cmd) (*browser, error) {
	read, send, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer release(read)
	receive, write, err := os.Pipe()
	if err != nil {
		release(send)
		return nil, err
	}
	defer release(write)
	// Chrome reads fd 3 and writes fd 4. No stdin or host environment.
	cmd.ExtraFiles = []*os.File{read, write}
	if err := cmd.Start(); err != nil {
		release(receive)
		release(send)
		return nil, err
	}
	b := &browser{
		command: send, reply: receive, frames: bufio.NewReaderSize(receive, 64<<10),
		child: cmd, exited: make(chan struct{}),
	}
	go func() {
		b.exitErr = cmd.Wait()
		close(b.exited)
	}()
	return b, nil
}

func (b *browser) finish() {
	release(b.command)
	release(b.reply)
	select {
	case <-b.exited:
	default:
		// Failure path only. The guest must be discarded even if cleanup works.
		_ = b.child.Process.Kill()
		<-b.exited
	}
}

type request struct {
	ID      int    `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
	Session string `json:"sessionId,omitempty"`
}

type answer struct {
	ID            int
	Method        string
	Error, Result json.RawMessage
}

// receive reads one bounded NUL-delimited frame.
func (b *browser) receive() (answer, bool) {
	var frame []byte
	for {
		part, err := b.frames.ReadSlice(0)
		frame = append(frame, part...)
		if err == nil {
			break
		}
		if !errors.Is(err, bufio.ErrBufferFull) || len(frame) > frameLimit {
			return answer{}, false
		}
	}
	var a answer
	return a, json.Unmarshal(frame[:len(frame)-1], &a) == nil
}

func (b *browser) write(r request, deadline time.Time) bool {
	command, err := json.Marshal(r)
	if err != nil || b.command.SetWriteDeadline(deadline) != nil {
		return false
	}
	_, err = b.command.Write(append(command, 0))
	return err == nil
}

// exchange expects exactly one reply to each fixed command. An EOF, an extra
// reply or any event but the expected one fails the run. The result is nil if
// Chrome refused the command.
func (b *browser) exchange(method string, params any, deadline time.Time) (json.RawMessage, bool) {
	b.last++
	if b.reply.SetReadDeadline(deadline) != nil || !b.write(request{b.last, method, params, b.session}, deadline) {
		return nil, false
	}
	a, ok := b.receive()
	if ok && a.ID == 0 && b.event != "" && a.Method == b.event {
		a, ok = b.receive()
	}
	b.event = ""
	if !ok || b.frames.Buffered() != 0 || a.ID != b.last || (a.Error == nil) == (a.Result == nil) {
		return nil, false
	}
	return a.Result, true
}

func (b *browser) call(method string, params, result any, deadline time.Time) bool {
	raw, ok := b.exchange(method, params, deadline)
	return ok && raw != nil && json.Unmarshal(raw, result) == nil
}

func (b *browser) verified(deadline time.Time) bool {
	var version struct{ Product string }
	return b.call("Browser.getVersion", nil, &version, deadline) && version.Product == product
}

type target struct{ TargetID, Type, URL string }

func (b *browser) targets(origin string, deadline time.Time) []target {
	var list struct{ TargetInfos []target }
	if !b.call("Target.getTargets", nil, &list, deadline) {
		return nil
	}
	return slices.DeleteFunc(list.TargetInfos, func(t target) bool {
		return !strings.HasPrefix(t.URL, origin)
	})
}

// pages returns every open tab. The relay controls them at the same time.
func (b *browser) pages(deadline time.Time) ([]target, bool) {
	var list struct{ TargetInfos []target }
	filter := map[string]any{"filter": []map[string]string{{"type": "page"}}}
	ok := b.call("Target.getTargets", filter, &list, deadline)
	return list.TargetInfos, ok
}

func (b *browser) open(address string, deadline time.Time) bool {
	return b.call("Target.createTarget", map[string]string{"url": address}, &struct{}{}, deadline)
}

// The extension opens a page of its own on installation too.
func (b *browser) closePages(origin string, deadline time.Time) bool {
	for _, t := range b.targets(origin, deadline) {
		if t.Type == "page" &&
			!b.call("Target.closeTarget", map[string]string{"targetId": t.TargetID}, &struct{}{}, deadline) {
			return false
		}
	}
	return true
}

// order is one request of the controller, which names each with a fresh UUID.
// Only a reply repeating it can confirm that request.
type order struct{ verb, id, domain string }

var line = regexp.MustCompile(`^(close|clear) ([0-9a-f-]{36})(?: ([a-z0-9.-]{1,253}))?\n$`)

// orders ends at the first input that is no request.
func orders(input io.Reader, received chan<- order, done <-chan struct{}) {
	defer close(received)
	lines := bufio.NewReaderSize(input, 512)
	for {
		text, err := lines.ReadSlice('\n')
		part := line.FindSubmatch(text)
		if err != nil || part == nil || (string(part[1]) == "clear") != (len(part[3]) > 0) {
			return
		}
		select {
		case received <- order{string(part[1]), string(part[2]), string(part[3])}:
		case <-done:
			return
		}
	}
}

// companion is the program that drives the browser for the controller.
type companion interface {
	connect(b *browser, end time.Time) bool
	gone() <-chan struct{}
	stop() bool
	// clean removes what the driver's scripts left outside the profile. Nothing
	// that can write there may still run then.
	clean() bool
}

// Without the mount a download would stay in a Container that nobody keeps.
func (b *browser) keepDownloads(deadline time.Time) bool {
	params := map[string]string{"behavior": "deny"}
	if share.Mounted(share.Output, share.Root) {
		params = map[string]string{"behavior": "allow", "downloadPath": share.Output}
	}
	return b.call("Browser.setDownloadBehavior", params, &struct{}{}, deadline)
}

func supervise(cmd *exec.Cmd, path string, driver companion, input io.Reader, output io.Writer, limit time.Duration) bool {
	if product == "" || !unlocked(path) {
		return false
	}
	b, err := start(cmd)
	if err != nil {
		return false
	}
	defer b.finish()
	defer driver.stop()
	if !b.verified(time.Now().Add(limit)) || !b.keepDownloads(time.Now().Add(limit)) ||
		!driver.connect(b, time.Now().Add(limit)) {
		return false
	}
	if _, err := io.WriteString(output, "started\n"); err != nil {
		return false
	}
	received, done := make(chan order), make(chan struct{})
	defer close(done)
	go orders(input, received, done)
	var name string
	for running := true; running; {
		var next order
		select {
		case <-b.exited:
			return false
		case <-driver.gone():
			running = false
			continue
		case next = <-received:
		}
		switch next.verb {
		case "clear":
			gone, ok := b.clear(next.domain)
			if !ok {
				return false
			}
			verdict := "failed "
			if gone {
				verdict = "cleared "
			}
			if _, err := io.WriteString(output, verdict+next.id+"\n"); err != nil {
				return false
			}
		default:
			name, running = next.id, false
		}
	}
	// Try to close on a lost controller or driver too, without authorizing a
	// save.
	stopped := driver.stop()
	end := time.Now().Add(limit)
	if !b.call("Browser.close", nil, &struct{}{}, end) {
		return false
	}
	select {
	case <-time.After(time.Until(end)):
		return false
	case <-b.exited:
		if name == "" || !stopped || b.exitErr != nil || !unlocked(path) {
			return false
		}
		// An extra frame can arrive after the acknowledgment. A child
		// retaining the reply pipe must also prevent a successful close.
		if _, err := b.frames.ReadByte(); !errors.Is(err, io.EOF) {
			return false
		}
		if !driver.clean() {
			return false
		}
		_, err := io.WriteString(output, "closed "+name+"\n")
		return err == nil
	}
}

// Chrome looks only once, at its start, for a program that takes over its file
// dialogs. So the controller starts Selkies first, which needs the screen.
func attended(ctx context.Context, input *bufio.Reader, output io.Writer) bool {
	if _, err := io.WriteString(output, "screen\n"); err != nil {
		return false
	}
	line := make(chan string, 1)
	go func() {
		text, _ := input.ReadString('\n')
		line <- text
	}()
	select {
	case <-ctx.Done():
		return false
	case text := <-line:
		return text == "open\n"
	}
}

func run(ctx context.Context) bool {
	// Another run may use this profile. Its bus has the same address.
	if !unlocked(profile) {
		return false
	}
	const limit = 15 * time.Second
	screen, number := openHelper(xvfb(ctx), displayNumber, limit)
	if screen == nil {
		return false
	}
	defer screen.stop()
	dialogs, _ := openHelper(sessionBus(ctx), busAddress, limit)
	if dialogs == nil {
		return false
	}
	defer dialogs.stop()
	input := bufio.NewReaderSize(os.Stdin, 512)
	if !attended(ctx, input, os.Stdout) {
		return false
	}
	driver := newRelay()
	driver.helpers = []*helper{dialogs, screen}
	return supervise(chrome(ctx, ":"+number), profile, driver, input, os.Stdout, limit)
}

func main() {
	if os.Geteuid() == 0 || len(os.Args) != 1 {
		os.Exit(2)
	}
	if err := os.Mkdir(profile, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	ok := serveNetwork(ctx) && run(ctx)
	interrupted := ctx.Err() != nil
	stop()
	if !ok || interrupted {
		os.Exit(1)
	}
}
