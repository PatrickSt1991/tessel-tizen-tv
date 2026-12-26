// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package egress

import (
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// An ffmpeg without TLS only ever asks for http. The proxy fetches over
// https for it, and makes what comes back fit: the playlist's own https
// addresses, and redirects.

func plainClient(t *testing.T, p *Proxy) *http.Client {
	t.Helper()
	u, _ := url.Parse(p.URL())
	// No TLS config and no redirects followed: what ffmpeg would see.
	return &http.Client{
		Transport:     &http.Transport{Proxy: http.ProxyURL(u)},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func get(t *testing.T, c *http.Client, addr string) (int, string, http.Header) {
	t.Helper()
	if !strings.HasPrefix(addr, "http://") {
		t.Fatalf("ffmpeg would be asked to open %q", addr)
	}
	res, err := c.Get(addr)
	if err != nil {
		t.Fatalf("GET %s: %v", addr, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body), res.Header
}

func TestPlainURL(t *testing.T) {
	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for in, want := range map[string]string{
		"https://live.example.com/a/index.m3u8?token=x&y=1": "http://live.example.com:443/a/index.m3u8?token=x&y=1",
		"https://live.example.com:8443/a.m3u8":              "http://live.example.com:8443/a.m3u8",
		"HTTPS://Live.Example.com/a.m3u8":                   "http://Live.Example.com:443/a.m3u8",
		"https://[2001:db8::1]/a.m3u8":                      "http://[2001:db8::1]:443/a.m3u8",
		"https://user:pw@example.com/a.m3u8":                "http://user:pw@example.com:443/a.m3u8",
		"http://192.168.1.50:8080/5.m3u8":                   "http://192.168.1.50:8080/5.m3u8",
		"http://example.com/a.m3u8":                         "http://example.com/a.m3u8",
		"not an address":                                    "not an address",
	} {
		if got := p.PlainURL(in); got != want {
			t.Errorf("PlainURL(%q) = %q, want %q", in, got, want)
		}
	}
	pl := "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://keys.example.com/k?id=1\"\n" +
		"#EXT-X-MAP:URI=\"https://cdn.example.com:8443/init.mp4\"\n#EXTINF:4,\nhttps://cdn.example.com/seg1.m4s?t=https\n" +
		"#EXTINF:4,\nseg2.m4s\n#EXTINF:4,\nhttp://plain.example.com/seg3.m4s\n"
	want := "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"http://keys.example.com:443/k?id=1\"\n" +
		"#EXT-X-MAP:URI=\"http://cdn.example.com:8443/init.mp4\"\n#EXTINF:4,\nhttp://cdn.example.com:443/seg1.m4s?t=https\n" +
		"#EXTINF:4,\nseg2.m4s\n#EXTINF:4,\nhttp://plain.example.com/seg3.m4s\n"
	if got := string(p.plainText([]byte(pl))); got != want {
		t.Errorf("playlist rewritten to:\n%s\nwant:\n%s", got, want)
	}
}

func TestProxyReadsHTTPSForAnFFmpegWithoutTLS(t *testing.T) {
	var origin *httptest.Server
	sawForwarded := false
	origin = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Forwarded-For") != "" || r.Header.Get("Proxy-Authorization") != "" {
			sawForwarded = true
		}
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
			fmt.Fprintf(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n%s/v/index.m3u8\n", origin.URL)
		case "/v/index.m3u8":
			// No playlist content type, as some origins send it.
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprintf(w, "#EXTM3U\n#EXT-X-MAP:URI=\"%s/v/init.mp4\"\n#EXTINF:4,\nseg1.m4s\n", origin.URL)
		case "/v/seg1.m4s":
			w.Header().Set("Content-Type", "video/mp4")
			io.WriteString(w, "media bytes with https://not-a-playlist.example.com/ inside")
		case "/moved":
			http.Redirect(w, r, origin.URL+"/master.m3u8", http.StatusFound)
		case "/host":
			io.WriteString(w, r.Host)
		default:
			http.NotFound(w, r)
		}
	}))
	defer origin.Close()

	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	pool := x509.NewCertPool()
	pool.AddCert(origin.Certificate())
	p.Trust(pool)
	p.TerminateTLS()
	c := plainClient(t, p)

	plainOrigin := p.PlainURL(origin.URL) // http://127.0.0.1:<port>, remembered as https
	status, body, _ := get(t, c, plainOrigin+"/master.m3u8")
	if status != 200 || !strings.Contains(body, plainOrigin+"/v/index.m3u8") || strings.Contains(body, "https://") {
		t.Fatalf("master: %d\n%s", status, body)
	}
	status, body, hdr := get(t, c, plainOrigin+"/v/index.m3u8")
	if status != 200 || !strings.Contains(body, `URI="`+plainOrigin+`/v/init.mp4"`) || strings.Contains(body, "https://") {
		t.Errorf("media playlist: %d\n%s", status, body)
	}
	if hdr.Get("Content-Length") != fmt.Sprint(len(body)) {
		t.Errorf("Content-Length %q for %d bytes", hdr.Get("Content-Length"), len(body))
	}
	status, body, _ = get(t, c, plainOrigin+"/v/seg1.m4s")
	if status != 200 || body != "media bytes with https://not-a-playlist.example.com/ inside" {
		t.Errorf("a segment must pass untouched: %d %q", status, body)
	}
	status, _, hdr = get(t, c, plainOrigin+"/moved")
	if status != http.StatusFound || hdr.Get("Location") != plainOrigin+"/master.m3u8" {
		t.Errorf("redirect: %d to %q, want one ffmpeg can follow", status, hdr.Get("Location"))
	}
	if _, host, _ := get(t, c, plainOrigin+"/host"); host != strings.TrimPrefix(origin.URL, "https://") {
		t.Errorf("the origin saw Host %q", host)
	}
	if sawForwarded {
		t.Error("the origin was told a proxy was asking")
	}
}

func TestTerminatingProxyChecksCertificatesAndLeavesHTTPAlone(t *testing.T) {
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "secret") }))
	defer secure.Close()
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		io.WriteString(w, "#EXTM3U\n#EXTINF:4,\nhttps://cdn.example.com/seg1.ts\n")
	}))
	defer plain.Close()

	p, err := StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	p.TerminateTLS() // no Trust: the test server's certificate is unknown
	c := plainClient(t, p)

	if status, body, _ := get(t, c, p.PlainURL(secure.URL)+"/"); status != http.StatusBadGateway || strings.Contains(body, "secret") {
		t.Errorf("a certificate nobody vouches for: %d %q, want 502", status, body)
	}
	// An http origin stays http, and its playlist still gets rewritten.
	status, body, _ := get(t, c, plain.URL+"/index.m3u8")
	if status != 200 || !strings.Contains(body, "http://cdn.example.com:443/seg1.ts") {
		t.Errorf("http origin: %d\n%s", status, body)
	}
	// A port that was never named as https is not guessed to be.
	if status, _, _ := get(t, c, "http://"+strings.TrimPrefix(secure.URL, "https://")+"/"); status == 200 {
		t.Error("plain http to an https port answered 200")
	}

	// Without TerminateTLS nothing is rewritten.
	q, _ := StartWith(func(net.IP) bool { return true })
	defer q.Close()
	if _, body, _ := get(t, plainClient(t, q), plain.URL+"/index.m3u8"); !strings.Contains(body, "https://cdn.example.com/seg1.ts") {
		t.Errorf("a proxy that does not terminate TLS changed the playlist:\n%s", body)
	}
}

func TestTerminatingProxyStillRefusesLoopback(t *testing.T) {
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "secret") }))
	defer secure.Close()
	p, err := Start()
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	pool := x509.NewCertPool()
	pool.AddCert(secure.Certificate())
	p.Trust(pool)
	p.TerminateTLS()
	if status, body, _ := get(t, plainClient(t, p), p.PlainURL(secure.URL)+"/"); status != http.StatusForbidden || strings.Contains(body, "secret") {
		t.Errorf("https to loopback through the terminating proxy: %d %q, want 403", status, body)
	}
}
