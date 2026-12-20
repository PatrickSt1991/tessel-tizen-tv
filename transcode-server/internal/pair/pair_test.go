// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package pair

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// place is a stand-in for the relay or for ntfy.sh: it answers with status and
// remembers what it was sent.
type place struct {
	*httptest.Server
	mu     sync.Mutex
	paths  []string
	bodies []string
}

func newPlace(t *testing.T, status int) *place {
	p := &place{}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.paths = append(p.paths, r.Method+" "+r.URL.Path)
		p.bodies = append(p.bodies, string(b))
		p.mu.Unlock()
		if r.Header.Get("Origin") != "" || r.Header.Get("Referer") != "" {
			t.Errorf("the announcement must not look like a web page's: %v", r.Header)
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(p.Close)
	return p
}

func use(t *testing.T, relay, ntfy *place) {
	oldRelay, oldNtfy := relayBase, ntfyBase
	relayBase, ntfyBase = relay.URL, ntfy.URL
	t.Cleanup(func() { relayBase, ntfyBase = oldRelay, oldNtfy })
}

func TestPublishReachesTheRelayAndNtfy(t *testing.T) {
	relay, ntfy := newPlace(t, 200), newPlace(t, 200)
	use(t, relay, ntfy)
	if err := Publish(context.Background(), " abc123defg ", "http://192.168.1.50:8200", "c0ffee"); err != nil {
		t.Fatal(err)
	}
	for name, p := range map[string]*place{"relay": relay, "ntfy": ntfy} {
		if len(p.paths) != 1 || p.paths[0] != "POST /vlctv-abc123defg-srv" {
			t.Fatalf("%s got %v", name, p.paths)
		}
		var ann Announce
		if err := json.Unmarshal([]byte(p.bodies[0]), &ann); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if ann.Type != "vlc-tv-transcode-server" || ann.URL != "http://192.168.1.50:8200" || ann.Token != "c0ffee" || ann.Name == "" {
			t.Fatalf("%s got %+v", name, ann)
		}
	}
}

// ntfy.sh closing to anonymous publishing must not end pairing by code, and
// the relay being away must not either: the TVs of before only read ntfy.sh.
func TestPublishNeedsOnlyOneOfTheTwo(t *testing.T) {
	relay, ntfy := newPlace(t, 200), newPlace(t, 403)
	use(t, relay, ntfy)
	if err := Publish(context.Background(), "abc123defg", "http://192.168.1.50:8200", "c0ffee"); err != nil {
		t.Fatalf("relay alone should do: %v", err)
	}
	relay, ntfy = newPlace(t, 503), newPlace(t, 200)
	use(t, relay, ntfy)
	if err := Publish(context.Background(), "abc123defg", "http://192.168.1.50:8200", "c0ffee"); err != nil {
		t.Fatalf("ntfy.sh alone should do: %v", err)
	}
}

func TestPublishSaysSoWhenNeitherTakesIt(t *testing.T) {
	relay, ntfy := newPlace(t, 503), newPlace(t, 403)
	use(t, relay, ntfy)
	err := Publish(context.Background(), "abc123defg", "http://192.168.1.50:8200", "c0ffee")
	if err == nil {
		t.Fatal("want an error")
	}
	if !strings.Contains(err.Error(), "the relay") || !strings.Contains(err.Error(), "ntfy.sh") {
		t.Fatalf("the error should name both: %v", err)
	}
	if err := Publish(context.Background(), "  ", "http://192.168.1.50:8200", "c0ffee"); err == nil {
		t.Fatal("an empty code is refused before anything is sent")
	}
}
