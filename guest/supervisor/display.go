package main

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"regexp"
	"syscall"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/bus"
)

var (
	displayNumber = regexp.MustCompile("^[0-9]{1,3}\n$")
	busAddress    = regexp.MustCompile("^" + regexp.QuoteMeta(bus.Address) + ",guid=[0-9a-f]{32}\n$")
)

// helper is a server that Chrome needs beside it.
type helper struct {
	child  *exec.Cmd
	exited chan struct{}
}

// The X server for Chrome's window, in a common desktop size. A headless Chrome
// calls itself HeadlessChrome to every site.
func xvfb(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/usr/bin/Xvfb", "-displayfd", "3", "-screen", "0",
		"1920x1080x24", "-nolisten", "tcp", "-noreset")
	cmd.Dir = home
	cmd.Env = []string{"HOME=" + home, "LANG=C.UTF-8", "PATH=/usr/bin:/bin"}
	return cmd
}

// The bus where Selkies takes over Chrome's file dialogs.
func sessionBus(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, bus.Program, "--config-file="+bus.Config, "--print-address=3",
		"--nofork", "--nopidfile")
	cmd.Dir = home
	cmd.Env = []string{"HOME=" + home, "LANG=C.UTF-8", "PATH=/usr/bin:/bin"}
	return cmd
}

// openHelper also returns the line that the server writes to fd 3 once it takes
// clients.
func openHelper(cmd *exec.Cmd, ready *regexp.Regexp, limit time.Duration) (*helper, string) {
	read, write, err := os.Pipe()
	if err != nil {
		return nil, ""
	}
	defer release(read)
	cmd.ExtraFiles = []*os.File{write}
	err = cmd.Start()
	release(write)
	if err != nil {
		return nil, ""
	}
	h := &helper{child: cmd, exited: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(h.exited)
	}()
	_ = read.SetReadDeadline(time.Now().Add(limit))
	line, err := bufio.NewReader(read).ReadString('\n')
	if err != nil || !ready.MatchString(line) {
		h.stop()
		return nil, ""
	}
	return h, line[:len(line)-1]
}

// fill gives Chrome's window the whole screen. The flag for it would also apply
// to every small window that a site opens.
func (b *browser) fill(deadline time.Time) bool {
	// The extension's own pages may still be closing.
	pages := b.targets("about:blank", deadline)
	if len(pages) == 0 {
		return false
	}
	var window struct{ WindowID int }
	first := map[string]string{"targetId": pages[0].TargetID}
	size := map[string]any{"left": 0, "top": 0, "width": 1920, "height": 1080}
	return b.call("Browser.getWindowForTarget", first, &window, deadline) &&
		b.call("Browser.setWindowBounds", map[string]any{"windowId": window.WindowID, "bounds": size}, &struct{}{}, deadline)
}

// stop lets the server remove its own files.
func (h *helper) stop() {
	_ = h.child.Process.Signal(syscall.SIGTERM)
	select {
	case <-h.exited:
	case <-time.After(2 * time.Second):
		_ = h.child.Process.Kill()
		<-h.exited
	}
}
