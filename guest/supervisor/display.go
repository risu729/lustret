package main

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"regexp"
	"syscall"
	"time"
)

var displayNumber = regexp.MustCompile("^[0-9]{1,3}\n$")

// display is the X server for Chrome's window. A headless Chrome calls itself
// HeadlessChrome to every site. Nothing reads this screen.
type display struct {
	child  *exec.Cmd
	exited chan struct{}
}

// A common desktop size.
func xvfb(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/usr/bin/Xvfb", "-displayfd", "3", "-screen", "0",
		"1920x1080x24", "-nolisten", "tcp", "-noreset")
	cmd.Dir = home
	cmd.Env = []string{"HOME=" + home, "LANG=C.UTF-8", "PATH=/usr/bin:/bin"}
	return cmd
}

// openDisplay also returns the name for DISPLAY once the server takes clients.
func openDisplay(cmd *exec.Cmd, limit time.Duration) (*display, string) {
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
	d := &display{child: cmd, exited: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(d.exited)
	}()
	_ = read.SetReadDeadline(time.Now().Add(limit))
	line, err := bufio.NewReader(read).ReadString('\n')
	if err != nil || !displayNumber.MatchString(line) {
		d.stop()
		return nil, ""
	}
	return d, ":" + line[:len(line)-1]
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
func (d *display) stop() {
	_ = d.child.Process.Signal(syscall.SIGTERM)
	select {
	case <-d.exited:
	case <-time.After(2 * time.Second):
		_ = d.child.Process.Kill()
		<-d.exited
	}
}
