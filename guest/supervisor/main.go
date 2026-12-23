// Command supervisor owns one Chrome process and its private debugging pipe.
// It accepts only a request to close the browser. No browser protocol message
// or child output crosses the outer control channel.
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
	"strings"
	"syscall"
	"time"
)

const (
	home    = "/home/guest"
	profile = home + "/profile"
	binary  = "/opt/google/chrome/chrome"
)

// Set from the verified Chrome package at build time.
var product string

func chrome(ctx context.Context) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary,
		"--headless", "--no-first-run", "--no-default-browser-check",
		"--remote-debugging-pipe", "--user-data-dir="+profile, "about:blank")
	cmd.Dir = home
	cmd.Env = []string{"HOME=" + home, "LANG=C.UTF-8", "PATH=/usr/bin:/bin"}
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
	b := &browser{send, receive, bufio.NewReaderSize(receive, 64<<10), cmd, make(chan struct{}), nil}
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

// No subscriptions. Expect exactly one bounded NUL-delimited reply to each
// fixed command. An unexpected event, EOF or extra reply fails the run.
func (b *browser) exchange(request string, id int, deadline time.Time) bool {
	if b.command.SetWriteDeadline(deadline) != nil || b.reply.SetReadDeadline(deadline) != nil {
		return false
	}
	if _, err := io.WriteString(b.command, request+"\x00"); err != nil {
		return false
	}
	frame, err := b.frames.ReadSlice(0)
	if err != nil || b.frames.Buffered() != 0 {
		return false
	}
	var answer struct {
		ID     int
		Error  json.RawMessage
		Result *struct{ Product string }
	}
	if json.Unmarshal(frame[:len(frame)-1], &answer) != nil ||
		answer.ID != id || answer.Error != nil || answer.Result == nil {
		return false
	}
	return id == 2 || answer.Result.Product == product
}

// The controller names each close request with a fresh UUID. Only a reply
// repeating it can confirm that request. Reject any other input.
func requested(input io.Reader) string {
	const (
		prefix = "close "
		id     = 36
	)
	var data [len(prefix) + id + 1]byte
	if _, err := io.ReadFull(input, data[:]); err != nil {
		return ""
	}
	line := string(data[:])
	name := line[len(prefix) : len(line)-1]
	if !strings.HasPrefix(line, prefix) || line[len(line)-1] != '\n' ||
		strings.Trim(name, "0123456789abcdef-") != "" {
		return ""
	}
	return name
}

func supervise(cmd *exec.Cmd, path string, input io.Reader, output io.Writer, limit time.Duration) bool {
	if product == "" || !unlocked(path) {
		return false
	}
	b, err := start(cmd)
	if err != nil {
		return false
	}
	defer b.finish()
	if !b.exchange(`{"id":1,"method":"Browser.getVersion"}`, 1, time.Now().Add(limit)) {
		return false
	}
	if _, err := io.WriteString(output, "started\n"); err != nil {
		return false
	}
	stop := make(chan string, 1)
	go func() { stop <- requested(input) }()
	var request string
	select {
	case <-b.exited:
		return false
	case request = <-stop:
	}
	// Try to close on a lost controller too, without authorizing a save.
	end := time.Now().Add(limit)
	if !b.exchange(`{"id":2,"method":"Browser.close"}`, 2, end) {
		return false
	}
	select {
	case <-time.After(time.Until(end)):
		return false
	case <-b.exited:
		if request == "" || b.exitErr != nil || !unlocked(path) {
			return false
		}
		// An extra frame can arrive after the acknowledgment. A child
		// retaining the reply pipe must also prevent a successful close.
		if _, err := b.frames.ReadByte(); !errors.Is(err, io.EOF) {
			return false
		}
		_, err := io.WriteString(output, "closed "+request+"\n")
		return err == nil
	}
}

func main() {
	if os.Geteuid() == 0 || len(os.Args) != 1 {
		os.Exit(2)
	}
	if err := os.Mkdir(profile, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	ok := supervise(chrome(ctx), profile, os.Stdin, os.Stdout, 15*time.Second)
	interrupted := ctx.Err() != nil
	stop()
	if !ok || interrupted {
		os.Exit(1)
	}
}
