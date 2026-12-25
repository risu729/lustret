package main

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/risu729/lustret/guest/supervisor/internal/browse"
)

const poll = 100 * time.Millisecond

var pairing = regexp.MustCompile("^Pairing code: ([A-Za-z0-9-]+)")

// relay runs browse next to Chrome and pairs its extension for this run only.
type relay struct {
	program string
	address string
	state   string
	scratch string
	id      string
	env     []string
	child   *exec.Cmd
	exited  chan struct{}
	helpers []*helper
}

func newRelay() *relay {
	id := browse.Extension()
	return &relay{
		program: browse.Program, address: browse.Address, state: browse.State,
		scratch: browse.Temporary, id: id, env: browse.Environment(id), exited: make(chan struct{}),
	}
}

func (r *relay) command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, r.program, args...) //nolint:gosec // G204: every argument is fixed in this file.
	cmd.Dir = r.state
	cmd.Env = r.env
	return cmd
}

func wait(ctx context.Context, ready func() bool) bool {
	for !ready() {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(poll):
		}
	}
	return true
}

func (r *relay) listening(ctx context.Context) bool {
	conn, err := (&net.Dialer{Timeout: poll}).DialContext(ctx, "tcp", r.address)
	return err == nil && conn.Close() == nil
}

// connect resolves only once the extension answers this relay.
func (r *relay) connect(b *browser, end time.Time) bool {
	// An existing directory belongs to a run that nobody confirmed as closed.
	if r.id == "" || os.Mkdir(r.state, 0o700) != nil {
		return false
	}
	r.child = r.command(context.Background(), "serve")
	if r.child.Start() != nil {
		r.child = nil
		return false
	}
	go func() {
		_ = r.child.Wait()
		close(r.exited)
	}()
	ctx, cancel := context.WithDeadline(context.Background(), end)
	defer cancel()
	origin := "chrome-extension://" + r.id + "/"
	// Chrome installs the packaged extension shortly after the first start.
	installed := func() bool { return len(b.targets(origin, end)) > 0 }
	if !wait(ctx, func() bool { return r.listening(ctx) }) || !wait(ctx, installed) {
		return false
	}
	return r.pair(ctx, b, origin, end) && b.closePages(origin, end) && b.fill(end)
}

func (r *relay) pair(ctx context.Context, b *browser, origin string, end time.Time) bool {
	cmd := r.command(ctx, "pair", "--wait-seconds", "15")
	output, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return false
	}
	line, _ := bufio.NewReaderSize(output, 4<<10).ReadSlice('\n')
	code := pairing.FindSubmatch(line)
	opened := code != nil &&
		b.open(origin+"welcome.html#code="+url.QueryEscape(strings.ReplaceAll(string(code[1]), "-", "")), end)
	if !opened {
		_ = cmd.Process.Kill()
	}
	return cmd.Wait() == nil && opened
}

// stop also removes the relay's token. Without that the profile is not saved.
func (r *relay) stop() bool {
	if r.child != nil {
		_ = r.child.Process.Signal(syscall.SIGTERM)
		select {
		case <-r.exited:
		case <-time.After(2 * time.Second):
			_ = r.child.Process.Kill()
			<-r.exited
		}
	}
	return os.RemoveAll(r.state) == nil
}

// clean leaves files of other users alone: the runtime keeps its own there.
func (r *relay) clean() bool {
	for _, h := range r.helpers {
		h.stop()
	}
	entries, err := os.ReadDir(r.scratch)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		path := filepath.Join(r.scratch, entry.Name())
		var info syscall.Stat_t
		if err := syscall.Lstat(path, &info); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return false
		}
		if int(info.Uid) == os.Getuid() && os.RemoveAll(path) != nil {
			return false
		}
	}
	return true
}

func (r *relay) gone() <-chan struct{} {
	return r.exited
}
