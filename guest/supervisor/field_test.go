package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	options = `"options":[{"value":"0","text":"One","group":"","off":false},{"value":"2","text":"Two","group":"G","off":true}]`
	offer   = `{"popup":true,"type":"select","value":"0","min":"","max":"","step":"",` + options + `}`
	offered = `{"field":{"turn":%d,"type":"select","value":"0","min":"","max":"","step":"",` + options + `}}`
	noField = `{"field":{"turn":0,"type":"","value":"","min":"","max":"","step":"","options":[]}}`
	click   = `{"mouse":{"type":"down","x":50,"y":60}}` + "\n" + `{"mouse":{"type":"up","x":50,"y":60}}`
)

// offered waits for the field and returns its turn.
func (r *trial) offered(t *testing.T) int {
	t.Helper()
	var raw json.RawMessage
	var got struct{ Field struct{ Turn int } }
	if r.conn.SetReadDeadline(time.Now().Add(3*time.Second)) != nil || r.lines.Decode(&raw) != nil ||
		json.Unmarshal(raw, &got) != nil || string(raw) != fmt.Sprintf(offered, got.Field.Turn) {
		t.Fatalf("got %s instead of a field", raw)
	}
	return got.Field.Turn
}

// commandsAfter returns the names of the commands since the first with a prefix.
func (r *trial) commandsAfter(prefix string) []string {
	all := r.commands("")
	start := slices.IndexFunc(all, func(c string) bool { return strings.HasPrefix(c, prefix) })
	return slices.DeleteFunc(all[max(start, 0):], func(c string) bool {
		return strings.HasPrefix(c, "Target.getTargets") || strings.Contains(c, "Screencast")
	})
}

func TestPick(t *testing.T) {
	for name, framed := range map[string]bool{"tab": false, "frame": true, "closed": false} {
		t.Run(name, func(t *testing.T) {
			r := begin(t)
			r.offer, r.framed, r.open = offer, framed, name != "closed"
			r.hear(t, noTab)
			r.enter(t, 1)
			// Nothing is there to choose from yet.
			r.ask(t, `{"pick":{"value":"1"}}`)
			r.ask(t, click)
			turn := r.offered(t)
			session, at := "X", `{"x":50,"y":160}`
			if framed {
				session, at = "Y", `{"x":30,"y":130}`
			}
			r.wait(t, session+" DOM.getNodeForLocation "+at)
			r.wait(t, session+` DOM.resolveNode {"backendNodeId":7,"executionContextId":3}`)
			// The first one comes from a dialog about an earlier field.
			r.ask(t, fmt.Sprintf(`{"pick":{"turn":%d,"value":"1"}}`+"\n"+`{"pick":{"turn":%d,"value":"2"}}`, turn-1, turn))
			r.hear(t, noField)
			// The popup closes before the choice. The site must not get this key.
			got := r.commandsAfter(session + ` Runtime.callFunctionOn {"functionDeclaration":"function () { return this`)
			if key := r.commands("X Input.dispatchKeyEvent"); len(key) != 0 {
				if !r.open || len(key) != 1 || got[1] != key[0] || !strings.Contains(key[0], `"type":"rawKeyDown"`) {
					t.Errorf("closed the popup with %q", got)
				}
				got = got[1:]
			} else if r.open {
				t.Error("left the popup open")
			}
			if !strings.HasPrefix(got[1], session+` Runtime.callFunctionOn {"arguments":[{"value":"2"}]`) {
				t.Errorf("chose with %q", got)
			}
			if framed {
				r.wait(t, `Target.detachFromTarget {"sessionId":"Y"}`)
			}
			_ = r.conn.Close()
			r.finish(t)
		})
	}
}

func TestLeaveField(t *testing.T) {
	for name, leave := range map[string]string{
		"cancel": `{"pick":{"turn":%d}}`, "tab": `{"tab":"A"}`, "click": click,
	} {
		t.Run(name, func(t *testing.T) {
			r := begin(t)
			r.offer, r.framed, r.open = offer, true, true
			r.hear(t, noTab)
			r.enter(t, 1)
			r.ask(t, click)
			turn := r.offered(t)
			r.mu.Lock()
			r.offer = ""
			r.mu.Unlock()
			r.ask(t, strings.Replace(leave, "%d", strconv.Itoa(turn), 1))
			r.hear(t, noField)
			r.wait(t, `Target.detachFromTarget {"sessionId":"Y"}`)
			if keys := r.commands("X Input.dispatchKeyEvent"); (len(keys) == 1) != (name == "cancel") {
				t.Errorf("sent the keys %q", keys)
			}
			if name == "tab" {
				r.wait(t, `Y Runtime.callFunctionOn {"functionDeclaration":"function () { if (this.matches(':open')) this.blur(); }"`)
			}
			_ = r.conn.Close()
			r.finish(t)
		})
	}
}

// The view can end or change its tab at any moment of the search.
func TestLeaveSearch(t *testing.T) {
	for range 20 {
		r := begin(t)
		r.offer, r.framed = offer, true
		r.hear(t, noTab)
		r.enter(t, 1)
		r.ask(t, click+"\n"+click+"\n"+`{"tab":"A"}`+"\n"+`{"tab":"B"}`+"\n"+click)
		time.Sleep(time.Millisecond)
		_ = r.conn.Close()
		r.finish(t)
		attached, detached := r.commands("Target.attachToTarget"), r.commands("Target.detachFromTarget")
		if len(attached) != len(detached) {
			t.Fatalf("attached with %q but detached with %q", attached, detached)
		}
	}
}

// A site can make the replies about its elements as long as it likes.
func TestLongReply(t *testing.T) {
	r := begin(t)
	r.offer = strings.Replace(offer, "One", strings.Repeat("x", frameLimit+100_000), 1)
	r.hear(t, noTab)
	r.enter(t, 1)
	r.ask(t, click)
	r.wait(t, "X Runtime.callFunctionOn")
	r.event("X", "Page.javascriptDialogOpening", `{"type":"`+strings.Repeat("x", frameLimit+100_000)+`"}`)
	// Nobody sees this dialog, and its page would wait forever.
	r.wait(t, `X Page.handleJavaScriptDialog {"accept":false,"promptText":""}`)
	r.mu.Lock()
	r.offer = offer
	r.mu.Unlock()
	r.ask(t, click)
	r.offered(t)
	_ = r.conn.Close()
	r.finish(t)
}

func TestKeys(t *testing.T) {
	r := begin(t)
	r.hear(t, noTab)
	r.enter(t, 1)
	for _, name := range []string{
		`"1"`, `"a"`, `"A"`, `" "`, `"?"`, `"あ"`, `"F12"`, `""`, `"a","ctrl":true`, `"w","ctrl":true`, `"Tab","ctrl":true`,
	} {
		r.ask(t, `{"key":{"name":`+name+`}}`)
	}
	r.ask(t, `{"go":"reload"}`)
	r.wait(t, "X Page.reload")
	got := slices.DeleteFunc(r.commands("X Input."), func(c string) bool { return strings.Contains(c, "keyUp") })
	for i, want := range []string{
		`{"code":"Digit1","key":"1","text":"1","type":"keyDown","windowsVirtualKeyCode":49}`,
		`{"code":"KeyA","key":"a","text":"a","type":"keyDown","windowsVirtualKeyCode":65}`,
		`{"code":"KeyA","key":"A","modifiers":8,"text":"A","type":"keyDown","windowsVirtualKeyCode":65}`,
		`{"code":"Space","key":" ","text":" ","type":"keyDown","windowsVirtualKeyCode":32}`,
		`{"code":"","key":"?","text":"?","type":"keyDown","windowsVirtualKeyCode":0}`,
		`{"code":"KeyA","key":"a","modifiers":2,"type":"rawKeyDown","windowsVirtualKeyCode":65}`,
	} {
		if len(got) != 6 || got[i] != "X Input.dispatchKeyEvent "+want {
			t.Fatalf("keys %q", got)
		}
	}
	_ = r.conn.Close()
	r.finish(t)
}
