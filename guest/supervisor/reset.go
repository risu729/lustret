package main

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

const (
	settings = "chrome://settings/content/all"
	// How long closed tabs may take to disappear.
	closeLimit = 10 * time.Second
	// Longer than the deletion script waits for Chrome.
	resetLimit = 45 * time.Second
)

//go:embed reset.js
var reset string

// under reports whether an address belongs to the domain or a host under it. Go's
// own parser rejects some paths that Chrome accepts, so look at the host only.
func under(address, domain string) bool {
	scheme, rest, _ := strings.Cut(strings.TrimPrefix(address, "blob:"), "://")
	if scheme != "http" && scheme != "https" {
		return false
	}
	if end := strings.IndexAny(rest, "/?#"); end >= 0 {
		rest = rest[:end]
	}
	host, _, _ := strings.Cut(rest[strings.LastIndex(rest, "@")+1:], ":")
	return host == domain || strings.HasSuffix(host, "."+domain)
}

// closeSite closes the site's tabs. A page that still runs could write again or
// keep its sessionStorage.
func (b *browser) closeSite(domain string, wait time.Duration) (closed, ok bool) {
	asked := map[string]bool{}
	for end := time.Now().Add(wait); ; {
		// Chrome must still answer after the last wait.
		answer := time.Now().Add(closeLimit)
		pages, ok := b.pages(answer)
		if !ok {
			return false, false
		}
		pages = slices.DeleteFunc(pages, func(t target) bool { return !under(t.URL, domain) })
		if len(pages) == 0 || time.Now().After(end) {
			return len(pages) == 0, true
		}
		for _, t := range pages {
			if asked[t.TargetID] {
				continue
			}
			asked[t.TargetID] = true
			// The page can also have closed itself since the list.
			if _, ok := b.exchange("Target.closeTarget", map[string]string{"targetId": t.TargetID}, answer); !ok {
				return false, false
			}
		}
		time.Sleep(poll)
	}
}

// evaluate returns whether an expression resolved to true in the open session.
func (b *browser) evaluate(expression string, end time.Time) (value, ok bool) {
	result, ok := b.exchange("Runtime.evaluate", map[string]any{
		"expression": expression, "awaitPromise": true, "returnByValue": true,
	}, end)
	var answer struct{ Result struct{ Value any } }
	return result != nil && json.Unmarshal(result, &answer) == nil && answer.Result.Value == true, ok
}

// clear deletes one site's data as Chrome's own settings page does. It returns
// whether Chrome confirmed the deletion. Without ok nothing is known about the
// browser any more.
func (b *browser) clear(domain string) (gone, ok bool) {
	if closed, ok := b.closeSite(domain, closeLimit); !closed {
		return false, ok
	}
	end := time.Now().Add(resetLimit)
	var page struct{ TargetID string }
	if !b.call("Target.createTarget", map[string]any{"url": settings, "background": true}, &page, end) {
		return false, false
	}
	b.event = "Target.attachedToTarget"
	var session struct{ SessionID string }
	if !b.call("Target.attachToTarget", map[string]any{"targetId": page.TargetID, "flatten": true}, &session, end) {
		return false, false
	}
	b.session = session.SessionID
	for ready := false; !ready; {
		if ready, ok = b.evaluate("location.href === '"+settings+"' && document.readyState === 'complete'", end); !ok {
			return false, false
		}
		if !ready {
			time.Sleep(poll)
		}
	}
	name, err := json.Marshal(domain)
	if err != nil {
		return false, false
	}
	gone, ok = b.evaluate(reset+"clearSite("+string(name)+")", end)
	b.session = ""
	if !ok {
		return false, false
	}
	b.event = "Target.detachedFromTarget"
	return gone, b.call("Target.detachFromTarget", map[string]string{"sessionId": session.SessionID}, &struct{}{}, end) &&
		b.call("Target.closeTarget", map[string]string{"targetId": page.TargetID}, &struct{}{}, end)
}
