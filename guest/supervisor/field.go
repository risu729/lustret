package main

import (
	_ "embed"
	"encoding/json"
	"strings"
)

//go:embed field.js
var fieldScript string

// field is a list or a picker of the page. Chrome draws these in windows of
// their own, which no frame contains. An empty type means that it is gone.
type field struct {
	// Which click it belongs to.
	Turn    int      `json:"turn"`
	Type    string   `json:"type"`
	Value   string   `json:"value"`
	Min     string   `json:"min"`
	Max     string   `json:"max"`
	Step    string   `json:"step"`
	Options []choice `json:"options"`
}

type choice struct {
	Value string `json:"value"`
	Text  string `json:"text"`
	Group string `json:"group"`
	Off   bool   `json:"off"`
}

// finder looks for a field where the owner has clicked and keeps the one found.
type finder struct {
	// Counts the clicks. A reply about an earlier one is out of date.
	turn int
	// Frames of another site need a session of their own.
	session  string
	entering int
	// The element, the session that knows it and whether Chrome shows its popup.
	object string
	owner  string
	popup  bool
}

// about sends a command whose reply counts only until the next click. Then gets
// no reply that is an error.
func (v *viewer) about(session, method string, given params, into any, then func() bool) bool {
	turn := v.found.turn
	return v.tell(session, method, given, func(result json.RawMessage) bool {
		return v.found.turn != turn || json.Unmarshal(result, into) != nil || then()
	})
}

// forsake gives up the field and the search for one.
func (v *viewer) forsake() bool {
	v.found.turn++
	if v.found.object != "" {
		v.send(news{Field: &field{Options: []choice{}}})
	}
	session := v.found.session
	v.found.session, v.found.object, v.found.owner, v.found.popup = "", "", "", false
	v.forget(session)
	return session == "" || v.tell("", "Target.detachFromTarget", params{"sessionId": session}, nil)
}

// find looks at a point of the picture, in the tab or in a frame of another site.
func (v *viewer) find(session string, x, y float64) bool {
	var metrics struct {
		View struct{ PageX, PageY float64 } `json:"cssVisualViewport"`
	}
	return v.about(session, "Page.getLayoutMetrics", nil, &metrics, func() bool {
		var place struct {
			BackendNodeID int
			FrameID       string
		}
		at := params{"x": int(x + metrics.View.PageX), "y": int(y + metrics.View.PageY)}
		return v.about(session, "DOM.getNodeForLocation", at, &place, func() bool {
			var found struct {
				Node struct{ NodeName, FrameID string }
			}
			node := params{"backendNodeId": place.BackendNodeID}
			return v.about(session, "DOM.describeNode", node, &found, func() bool {
				switch strings.ToUpper(found.Node.NodeName) {
				case "IFRAME":
					return v.descend(session, node, found.Node.FrameID, x, y)
				case "SELECT", "INPUT":
					return v.read(session, node, place.FrameID)
				}
				return true
			})
		})
	})
}

func (v *viewer) descend(session string, node params, frame string, x, y float64) bool {
	var box struct {
		Model struct{ Content []float64 }
	}
	return v.about(session, "DOM.getBoxModel", node, &box, func() bool {
		corner := box.Model.Content
		if len(corner) < 2 {
			return true
		}
		turn := v.found.turn
		v.found.entering++
		// Chrome attaches only to a frame that it has listed.
		if !v.tell("", "Target.getTargets", onlyPages, nil) {
			return false
		}
		return v.tell("", "Target.attachToTarget", params{"targetId": frame, "flatten": true}, func(result json.RawMessage) bool {
			v.found.entering--
			var inner struct{ SessionID string }
			if json.Unmarshal(result, &inner) != nil {
				return true
			}
			// The reply can come after another click. Only the innermost session stays.
			left := inner.SessionID
			if v.found.turn == turn {
				left, v.found.session = v.found.session, left
			}
			v.forget(left)
			if left != "" && !v.tell("", "Target.detachFromTarget", params{"sessionId": left}, nil) {
				return false
			}
			return v.found.turn != turn || v.find(inner.SessionID, x-corner[0], y-corner[1])
		})
	})
}

func (v *viewer) read(session string, node params, frame string) bool {
	var world struct{ ExecutionContextID int }
	return v.about(session, "Page.createIsolatedWorld", params{"frameId": frame}, &world, func() bool {
		var element struct{ Object struct{ ObjectID string } }
		define := params{"expression": fieldScript, "contextId": world.ExecutionContextID}
		if !v.tell(session, "Runtime.evaluate", define, nil) {
			return false
		}
		node["executionContextId"] = world.ExecutionContextID
		return v.about(session, "DOM.resolveNode", node, &element, func() bool {
			var reply struct {
				Result struct {
					Value *struct {
						field
						Popup bool
					}
				}
			}
			call := params{
				"objectId": element.Object.ObjectID, "returnByValue": true,
				"functionDeclaration": "function () { return offer(this); }",
			}
			return v.about(session, "Runtime.callFunctionOn", call, &reply, func() bool {
				if got := reply.Result.Value; got != nil {
					v.found.object, v.found.owner, v.found.popup = element.Object.ObjectID, session, got.Popup
					got.Turn = v.found.turn
					v.send(news{Field: &got.field})
				}
				return true
			})
		})
	})
}

// close closes a popup that is still open. The tab changes right after this, so
// it cannot wait for a reply before a key.
func (v *viewer) close() bool {
	return !v.found.popup || v.tell(v.found.owner, "Runtime.callFunctionOn", params{
		"objectId": v.found.object, "functionDeclaration": "function () { if (this.matches(':open')) this.blur(); }",
	}, nil)
}

// escape closes a popup, which takes the key. The site would get the release of
// the key, so there is none.
func (v *viewer) escape(then func() bool) bool {
	v.found.popup = false
	event := params{"key": "Escape", "code": "Escape", "windowsVirtualKeyCode": keys["Escape"], "type": "rawKeyDown"}
	return v.input("Input.dispatchKeyEvent", event, then)
}

// pick sets the field of a turn to a value that the owner chose, or leaves it.
func (v *viewer) pick(turn int, value *string) bool {
	owner, object := v.found.owner, v.found.object
	if object == "" || v.found.turn != turn {
		return true
	}
	leave := func(json.RawMessage) bool { return v.found.turn != turn || v.forsake() }
	choose := func() bool {
		if v.found.turn != turn {
			return true
		}
		if value == nil {
			return v.forsake()
		}
		return v.tell(owner, "Runtime.callFunctionOn", params{
			"objectId": object, "arguments": []params{{"value": *value}},
			"functionDeclaration": "function (value) { choose(this, value); }",
		}, leave)
	}
	// The site can have closed the popup. It must not get the key then.
	open := params{
		"objectId": object, "returnByValue": true,
		"functionDeclaration": "function () { return this.matches(':open'); }",
	}
	return v.tell(owner, "Runtime.callFunctionOn", open, func(result json.RawMessage) bool {
		var popup struct{ Result struct{ Value bool } }
		if v.found.turn != turn || json.Unmarshal(result, &popup) != nil || !popup.Result.Value {
			return choose()
		}
		return v.escape(choose)
	})
}
