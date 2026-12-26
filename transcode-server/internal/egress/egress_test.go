// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package egress

import (
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestAllowedKeepsOutThisMachineAndLinkLocal(t *testing.T) {
	for addr, want := range map[string]bool{
		"93.184.216.34":      true,
		"192.168.1.20":       true, // a tuner or media server on the LAN
		"10.0.0.5":           true,
		"2606:2800:220:1::1": true,
		"127.0.0.1":          false,
		"127.8.8.8":          false,
		"::1":                false,
		"::ffff:127.0.0.1":   false, // loopback in IPv6 clothes
		"0.0.0.0":            false,
		"::":                 false,
		"169.254.169.254":    false, // cloud metadata
		"fe80::1":            false,
		"224.0.0.1":          false,
		"ff02::1":            false,
	} {
		if got := Allowed(net.ParseIP(addr)); got != want {
			t.Errorf("Allowed(%s) = %v, want %v", addr, got, want)
		}
	}
	if Allowed(nil) {
		t.Error("an address that is not one must not be allowed")
	}
}

// through returns a client that sends everything via p, with or without the
// proxy's password.
func through(t *testing.T, p *Proxy, withAuth bool) *http.Client {
	t.Helper()
	u, err := url.Parse(p.URL())
	if err != nil {
		t.Fatal(err)
	}
	if !withAuth {
		u.User = nil
	}
	return &http.Client{Transport: &http.Transport{
		Proxy:           http.ProxyURL(u),
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}}
}

func origin(t *testing.T) (plain, secure *httptest.Server) {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("the proxy's password travelled on to the origin")
		}
		io.WriteString(w, "segment "+r.URL.Path)
	})
	plain, secure = httptest.NewServer(h), httptest.NewTLSServer(h)
	t.Cleanup(plain.Close)
	t.Cleanup(secure.Close)
	return
}

func TestProxyPassesHTTPAndTunnelsHTTPS(t *testing.T) {
	plain, secure := origin(t)
	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	c := through(t, p, true)
	for _, base := range []string{plain.URL, secure.URL} {
		res, err := c.Get(base + "/a.ts")
		if err != nil {
			t.Fatalf("%s: %v", base, err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || string(body) != "segment /a.ts" {
			t.Errorf("%s: %d %q", base, res.StatusCode, body)
		}
	}
}

func TestProxyRefusesLoopbackOnEveryConnection(t *testing.T) {
	plain, secure := origin(t) // both on 127.0.0.1
	p, err := Start()
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	c := through(t, p, true)

	res, err := c.Get(plain.URL + "/a.ts")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden || strings.Contains(string(body), "segment") {
		t.Errorf("http to loopback: %d %q, want 403", res.StatusCode, body)
	}
	// CONNECT is refused before any byte reaches the far end.
	if res, err := c.Get(secure.URL + "/a.ts"); err == nil {
		res.Body.Close()
		t.Errorf("https to loopback went through: %d", res.StatusCode)
	}
	// A name is judged by what it resolves to, not by how it is spelled.
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(plain.URL, "http://"))
	res, err = c.Get("http://localhost:" + port + "/a.ts")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode == 200 {
		t.Error("localhost by name went through")
	}
}

func TestProxyWantsItsPassword(t *testing.T) {
	plain, secure := origin(t)
	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	c := through(t, p, false)
	res, err := c.Get(plain.URL + "/a.ts")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusProxyAuthRequired || res.Header.Get("Proxy-Authenticate") == "" {
		t.Errorf("without the password: %d, want 407 with a challenge", res.StatusCode)
	}
	if res, err := c.Get(secure.URL + "/a.ts"); err == nil {
		res.Body.Close()
		t.Error("a tunnel was opened without the password")
	}
	if !strings.HasPrefix(p.URL(), "http://tessel:") || !strings.Contains(p.URL(), "@127.0.0.1:") {
		t.Errorf("URL() = %q", p.URL())
	}
}

func TestProxyIsNotAWebServer(t *testing.T) {
	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	u, _ := url.Parse(p.URL())
	req, _ := http.NewRequest("GET", "http://"+u.Host+"/", nil)
	pass, _ := u.User.Password()
	req.SetBasicAuth(u.User.Username(), pass)
	req.Header.Set("Proxy-Authorization", req.Header.Get("Authorization"))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Errorf("a plain request to the proxy itself: %d, want 400", res.StatusCode)
	}
}
