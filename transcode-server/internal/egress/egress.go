// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

// Package egress is the door ffmpeg reads web streams through.
//
// /play?stream=… lets a paired TV name any http(s) address, and the playlist
// behind it names more: variants, segments, keys, redirects. Checking the one
// address the TV sent would say nothing about those, nor about a name that
// resolves somewhere else the second time it is looked up. So ffmpeg is given
// an HTTP proxy on loopback, this one, and every connection it makes is
// checked here at the moment it is dialled, against the address actually
// dialled. What is refused: this machine itself (loopback), link-local
// addresses (where cloud metadata services live) and multicast. The LAN is
// allowed: a tuner or a media server on it is a fair source for a stream.
//
// The proxy asks for a password that only this process and the ffmpeg it
// starts know, so another program on the same machine (another app on a
// phone, say) cannot borrow it to reach the network.
//
// It can also speak https for an ffmpeg that cannot (TerminateTLS): the
// ffmpeg in the Android app is built without a TLS library. ffmpeg is then
// only ever given http addresses, and this proxy fetches them over https,
// checking the certificate as any Go client does. See PlainURL for how an
// address says which of the two it is.
package egress

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Allowed reports whether a web stream may be read from ip.
func Allowed(ip net.IP) bool {
	if ip == nil {
		return false
	}
	return !(ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsInterfaceLocalMulticast() || ip.IsMulticast())
}

// ErrRefused is what a dial to an address that is not Allowed fails with.
var ErrRefused = errors.New("not an address a web stream may be read from")

// Proxy is a running proxy. The zero value is not usable; call Start.
type Proxy struct {
	ln     net.Listener
	srv    *http.Server
	secret string
	dialer *net.Dialer
	rp     *httputil.ReverseProxy
	tr     *http.Transport

	terminate atomic.Bool // speak https for ffmpeg (TerminateTLS)
	mu        sync.Mutex
	tlsPorts  map[string]bool // "host:port" that is https on a port other than 443
}

// Start listens on a free loopback port and serves until Close.
func Start() (*Proxy, error) { return StartWith(Allowed) }

// StartWith is Start with another rule for what may be dialled. Tests use it
// to reach a test server on loopback; nothing else should.
func StartWith(allow func(net.IP) bool) (*Proxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		ln.Close()
		return nil, err
	}
	p := &Proxy{ln: ln, secret: hex.EncodeToString(raw), tlsPorts: map[string]bool{}}
	p.dialer = &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
		// Control runs after the name is resolved, once per address tried:
		// it sees what is really being connected to.
		Control: func(network, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return err
			}
			if ip := net.ParseIP(host); !allow(ip) {
				return fmt.Errorf("%s: %w", host, ErrRefused)
			}
			return nil
		},
	}
	p.tr = &http.Transport{
		Proxy:                 nil, // straight out: the check is on our own dial
		DialContext:           p.dialer.DialContext,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConnsPerHost:   4,
		DisableCompression:    true, // ffmpeg gets the bytes the origin sent
	}
	p.rp = &httputil.ReverseProxy{
		// The request already names its destination in full, as a proxy
		// request does. Our own header must not travel on, and neither may
		// the header a reverse proxy adds to say who asked: the origin is to
		// see a client, not a proxy on 127.0.0.1.
		Director: func(r *http.Request) {
			r.Header.Del("Proxy-Authorization")
			r.Header.Del("Proxy-Connection")
			r.Header["X-Forwarded-For"] = nil
			if p.terminate.Load() {
				p.toTLS(r)
			}
		},
		Transport: p.tr,
		ModifyResponse: func(res *http.Response) error {
			if p.terminate.Load() {
				p.plainResponse(res)
			}
			return nil
		},
		FlushInterval: -1, // a live stream is passed on as it arrives
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			status := http.StatusBadGateway
			if errors.Is(err, ErrRefused) {
				status = http.StatusForbidden
			}
			http.Error(w, err.Error(), status)
		},
	}
	p.srv = &http.Server{Handler: p, ReadHeaderTimeout: 10 * time.Second}
	go p.srv.Serve(ln)
	return p, nil
}

// URL is what ffmpeg's http_proxy is set to.
func (p *Proxy) URL() string {
	return "http://tessel:" + p.secret + "@" + p.ln.Addr().String()
}

// ── https for an ffmpeg without TLS ─────────────────────────────────────────

// TerminateTLS has the proxy speak https on ffmpeg's behalf. From then on
// the stream address has to be given to ffmpeg through PlainURL.
func (p *Proxy) TerminateTLS() { p.terminate.Store(true) }

// Trust replaces the certificate authorities https origins are checked
// against. Tests use it for a test server's own certificate.
func (p *Proxy) Trust(pool *x509.CertPool) {
	p.tr.TLSClientConfig = &tls.Config{RootCAs: pool}
}

// PlainURL is the http address ffmpeg is given for an https one, when the
// proxy terminates TLS. The port carries the meaning: https://host/x becomes
// http://host:443/x, and nothing speaks plain http on 443, so a request for
// port 443 is one to make over https. An https address on another port keeps
// its port and is remembered. Any other address comes back as it was.
func (p *Proxy) PlainURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Hostname() == "" {
		return raw
	}
	u.Scheme = "http"
	u.Host = p.plainAuthority(u.Hostname(), u.Port())
	return u.String()
}

func (p *Proxy) plainAuthority(host, port string) string {
	if port == "" {
		port = "443"
	}
	if port != "443" {
		p.mu.Lock()
		if len(p.tlsPorts) < 4096 { // a bound, not a cache: playlists name few hosts
			p.tlsPorts[strings.ToLower(net.JoinHostPort(host, port))] = true
		}
		p.mu.Unlock()
	}
	return net.JoinHostPort(host, port)
}

// toTLS turns a request ffmpeg made over http into the https one it stands
// for, if it does stand for one. The stream is asked for uncompressed, so a
// playlist can be read on its way back.
func (p *Proxy) toTLS(r *http.Request) {
	r.Header.Del("Accept-Encoding")
	host, port := r.URL.Hostname(), r.URL.Port()
	if port == "" {
		return // http on its usual port: plain http
	}
	if port != "443" {
		p.mu.Lock()
		known := p.tlsPorts[strings.ToLower(net.JoinHostPort(host, port))]
		p.mu.Unlock()
		if !known {
			return
		}
	}
	r.URL.Scheme = "https"
	if port == "443" {
		// As a browser would write it: no port in the Host header.
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		r.URL.Host = host
	}
	r.Host = r.URL.Host
}

// httpsRef finds an https address by its start: the scheme and the
// authority, which is all that has to change.
var httpsRef = regexp.MustCompile(`(?i)https://([^/?#\s"'<>,]+)`)

// plainText rewrites every https address in a playlist to its PlainURL form.
func (p *Proxy) plainText(body []byte) []byte {
	return httpsRef.ReplaceAllFunc(body, func(m []byte) []byte {
		auth := string(m[len("https://"):])
		userinfo := ""
		if i := strings.LastIndex(auth, "@"); i >= 0 {
			userinfo, auth = auth[:i+1], auth[i+1:]
		}
		host, port := auth, ""
		if h, pt, err := net.SplitHostPort(auth); err == nil {
			host, port = h, pt
		} else {
			host = strings.Trim(host, "[]")
		}
		if host == "" {
			return m
		}
		if port != "" {
			if _, err := strconv.Atoi(port); err != nil {
				return m
			}
		}
		return []byte("http://" + userinfo + p.plainAuthority(host, port))
	})
}

// maxPlaylist is the most of a playlist that is read to be rewritten. A
// playlist of a day-long recording is a few megabytes.
const maxPlaylist = 16 << 20

// plainResponse makes what comes back fit an ffmpeg that only knows http: a
// redirect to https, and the https addresses a playlist lists for its
// variants, segments and keys.
func (p *Proxy) plainResponse(res *http.Response) {
	if loc := res.Header.Get("Location"); loc != "" {
		res.Header.Set("Location", p.PlainURL(loc))
	}
	if res.Body == nil || res.Request == nil || res.Request.Method != http.MethodGet {
		return
	}
	br := bufio.NewReader(res.Body)
	head, _ := br.Peek(7)
	ct := strings.ToLower(res.Header.Get("Content-Type"))
	path := strings.ToLower(res.Request.URL.Path)
	isPlaylist := bytes.HasPrefix(head, []byte("#EXTM3U")) || strings.Contains(ct, "mpegurl") ||
		strings.HasSuffix(path, ".m3u8") || strings.HasSuffix(path, ".m3u")
	if !isPlaylist || res.Header.Get("Content-Encoding") != "" {
		// Media, or something we cannot read: passed on as it comes.
		res.Body = struct {
			io.Reader
			io.Closer
		}{br, res.Body}
		return
	}
	body, err := io.ReadAll(io.LimitReader(br, maxPlaylist))
	res.Body.Close()
	if err != nil {
		body = nil
	}
	body = p.plainText(body)
	res.Body = io.NopCloser(bytes.NewReader(body))
	res.ContentLength = int64(len(body))
	res.Header.Set("Content-Length", strconv.Itoa(len(body)))
	res.Header.Del("ETag") // not the bytes the origin sent any more
}

// Close stops the proxy and the connections going through it.
func (p *Proxy) Close() error { return p.srv.Close() }

func (p *Proxy) authorised(r *http.Request) bool {
	h := r.Header.Get("Proxy-Authorization")
	const prefix = "Basic "
	if len(h) < len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(h[len(prefix):]))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(raw, []byte("tessel:"+p.secret)) == 1
}

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !p.authorised(r) {
		w.Header().Set("Proxy-Authenticate", `Basic realm="tessel"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	if r.Method == http.MethodConnect {
		p.tunnel(w, r)
		return
	}
	if !r.URL.IsAbs() || r.URL.Scheme != "http" || r.URL.Host == "" {
		http.Error(w, "this proxy takes http requests and CONNECT only", http.StatusBadRequest)
		return
	}
	p.rp.ServeHTTP(w, r)
}

// tunnel serves CONNECT, which is how ffmpeg reaches an https address: bytes
// are passed both ways untouched once the far end is connected.
func (p *Proxy) tunnel(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	far, err := p.dialer.DialContext(ctx, "tcp", r.Host)
	cancel()
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, ErrRefused) {
			status = http.StatusForbidden
		}
		http.Error(w, err.Error(), status)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		far.Close()
		http.Error(w, "cannot tunnel", http.StatusInternalServerError)
		return
	}
	near, buf, err := hj.Hijack()
	if err != nil {
		far.Close()
		return
	}
	if _, err := near.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n")); err != nil {
		near.Close()
		far.Close()
		return
	}
	var once sync.Once
	closeBoth := func() { once.Do(func() { near.Close(); far.Close() }) }
	go func() {
		io.Copy(far, buf) // buf first: it may hold bytes read ahead of the hijack
		closeBoth()
	}()
	io.Copy(near, far)
	closeBoth()
}
