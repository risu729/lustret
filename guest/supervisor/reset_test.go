package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestUnder(t *testing.T) {
	const domain = "example.test"
	for address, want := range map[string]bool{
		"https://example.test/":                    true,
		"http://a.b.example.test:8080/x":           true,
		"blob:https://app.example.test/id":         true,
		"https://example.test/#/50% off":           true,
		"https://example.test/%zz":                 true,
		"https://example.test?x":                   true,
		"https://user@example.test:1/":             true,
		"https://other.test/@example.test/":        false,
		"https://other.test/https://example.test/": false,
		"https://notexample.test/":                 false,
		"https://example.test.other.test/":         false,
		"https://other.test/?u=example.test":       false,
		"https://example.test@other.test/":         false,
		"chrome-extension://example/x.html":        false,
		"about:blank":                              false,
		"data:text/html,https://example.test":      false,
		"https://[broken/":                         false,
	} {
		if under(address, domain) != want {
			t.Errorf("unexpected scope of %s", address)
		}
	}
}

// A synthetic Chrome with one tab of the site and one of another site.
type fake struct {
	mode  string
	seen  []string
	open  bool
	waits int
}

func (f *fake) reply(method, expression string) (events []string, result string) {
	f.seen = append(f.seen, method)
	switch method {
	case "Target.getTargets":
		list := `{"targetId":"O","type":"page","url":"https://other.test/` + strings.Repeat("x", 100<<10) + `"}`
		if f.open {
			list += `,{"targetId":"S","type":"page","url":"https://app.example.test/"}`
		}
		return nil, `{"targetInfos":[` + list + `]}`
	case "Target.closeTarget":
		f.open = f.mode == "stays"
	case "Target.createTarget":
		return nil, `{"targetId":"P"}`
	case "Target.attachToTarget":
		return []string{"Target.attachedToTarget"}, `{"sessionId":"X"}`
	case "Target.detachFromTarget":
		return []string{"Target.detachedFromTarget"}, "{}"
	case "Runtime.evaluate":
		if strings.HasPrefix(expression, "location.href") {
			f.waits++
			if f.waits == 1 {
				return nil, ""
			}
			return nil, fmt.Sprintf(`{"result":{"value":%t}}`, f.waits > 2)
		}
		switch f.mode {
		case "event":
			return []string{"Synthetic.event"}, `{"result":{"value":true}}`
		case "remains":
			return nil, `{"result":{"value":false}}`
		case "throws":
			return nil, `{"result":{"type":"object"},"exceptionDetails":{}}`
		}
		return nil, `{"result":{"value":true}}`
	}
	return nil, "{}"
}

func (f *fake) serve(t *testing.T) *browser {
	t.Helper()
	in, command, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	reply, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer release(out)
		lines := bufio.NewReader(in)
		for {
			raw, err := lines.ReadBytes(0)
			if err != nil {
				return
			}
			var got struct {
				ID     int
				Method string
				Params struct{ Expression string }
			}
			if json.Unmarshal(raw[:len(raw)-1], &got) != nil {
				return
			}
			events, result := f.reply(got.Method, got.Params.Expression)
			frames := ""
			for _, event := range events {
				frames += `{"method":"` + event + `","params":{}}` + "\x00"
			}
			body := `"result":` + result
			if result == "" {
				body = `"error":{"code":-32000}`
			}
			if _, err := fmt.Fprintf(out, "%s{\"id\":%d,%s}\x00", frames, got.ID, body); err != nil {
				return
			}
		}
	}()
	t.Cleanup(func() {
		release(command)
		release(reply)
	})
	return &browser{command: command, reply: reply, frames: bufio.NewReaderSize(reply, 64<<10)}
}

func TestClear(t *testing.T) {
	complete := []string{
		"Target.getTargets", "Target.closeTarget", "Target.getTargets", "Target.createTarget",
		"Target.attachToTarget", "Runtime.evaluate", "Runtime.evaluate", "Runtime.evaluate",
		"Runtime.evaluate", "Target.detachFromTarget", "Target.closeTarget",
	}
	for _, tc := range []struct {
		mode     string
		gone, ok bool
	}{{"clean", true, true}, {"remains", false, true}, {"throws", false, true}, {"event", false, false}} {
		t.Run(tc.mode, func(t *testing.T) {
			chrome := &fake{mode: tc.mode, open: true}
			b := chrome.serve(t)
			if gone, ok := b.clear("example.test"); gone != tc.gone || ok != tc.ok {
				t.Fatalf("clear returned %t and %t", gone, ok)
			}
			if tc.ok && (!slices.Equal(chrome.seen, complete) || b.session != "") {
				t.Fatalf("unexpected commands %q", chrome.seen)
			}
		})
	}
}

// Nothing may be deleted while a page of the site can still write.
func TestCloseSite(t *testing.T) {
	chrome := &fake{mode: "stays", open: true}
	closed, ok := chrome.serve(t).closeSite("example.test", 3*poll)
	closes := 0
	for _, method := range chrome.seen {
		if method == "Target.closeTarget" {
			closes++
		}
	}
	if closed || !ok || closes != 1 {
		t.Fatalf("closeSite returned %t and %t after %q", closed, ok, chrome.seen)
	}
}

func TestOrders(t *testing.T) {
	const id = "0f8fad5b-d9cb-469f-a165-70867728950e"
	clearing := order{"clear", id, "a-b.example.test"}
	for input, want := range map[string][]order{
		"clear " + id + " a-b.example.test\nclose " + id + "\n": {clearing, {"close", id, ""}},
		"clear " + id + "\n":                                  nil,
		"clear " + id + " \n":                                 nil,
		"clear " + id + " a.test b.test\n":                    nil,
		"clear " + id + " A.test\n":                           nil,
		"clear " + id + " a.test'\n":                          nil,
		"close " + id + " a.test\n":                           nil,
		"clear " + id + " " + strings.Repeat("a", 600) + "\n": nil,
		"clear " + id + " a-b.example.test\nother\n":          {clearing},
	} {
		received := make(chan order)
		go orders(strings.NewReader(input), received, nil)
		var got []order
		for next := range received {
			got = append(got, next)
		}
		if !slices.Equal(got, want) {
			t.Errorf("read %q as %v", input, got)
		}
	}
}
