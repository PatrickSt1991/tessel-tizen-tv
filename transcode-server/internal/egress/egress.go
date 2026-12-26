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
package egress

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"strings"
	"sync"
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
	p := &Proxy{ln: ln, secret: hex.EncodeToString(raw)}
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
	p.rp = &httputil.ReverseProxy{
		// The request already names its destination in full, as a proxy
		// request does. Only our own header must not travel on.
		Director: func(r *http.Request) {
			r.Header.Del("Proxy-Authorization")
			r.Header.Del("Proxy-Connection")
		},
		Transport: &http.Transport{
			Proxy:                 nil, // straight out: the check is on our own dial
			DialContext:           p.dialer.DialContext,
			ResponseHeaderTimeout: 30 * time.Second,
			IdleConnTimeout:       60 * time.Second,
			MaxIdleConnsPerHost:   4,
			DisableCompression:    true, // ffmpeg gets the bytes the origin sent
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
