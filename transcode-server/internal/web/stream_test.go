// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package web

import (
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/config"
)

func TestValidateStreamURL(t *testing.T) {
	for addr, ok := range map[string]bool{
		"https://live.example.com/out/v1/a/index.m3u8?token=x": true,
		"http://192.168.1.50:8080/channel/5.m3u8":              true, // a tuner on the LAN
		"https://93.184.216.34/a.m3u8":                         true,
		"ftp://example.com/a.m3u8":                             false,
		"file:///etc/passwd":                                   false,
		"/etc/passwd":                                          false,
		"https:///a.m3u8":                                      false,
		"http://127.0.0.1:8200/api/config":                     false,
		"http://localhost:8200/api/config":                     false,
		"http://LOCALHOST/a.m3u8":                              false,
		"http://[::1]/a.m3u8":                                  false,
		"http://169.254.169.254/latest/meta-data/":             false,
		"http://0.0.0.0/a.m3u8":                                false,
		"https://example.com/" + strings.Repeat("a", 5000):     false,
	} {
		if err := validateStreamURL(addr); (err == nil) != ok {
			t.Errorf("validateStreamURL(%.60q) = %v, want ok=%v", addr, err, ok)
		}
	}
}

func TestSourceForAWebStream(t *testing.T) {
	s := &Server{cfg: &config.Config{}}
	q := url.Values{
		"stream": {"https://live.example.com/a/index.m3u8?token=x&y=1"},
		"ua":     {"Mozilla/5.0 (SMART-TV; Tizen 5.0)\r\nX-Injected: 1"},
		"maxh":   {"1080"},
		"v":      {"h264"},
	}
	src, err := s.sourceFor(httptest.NewRequest("GET", "/play?"+q.Encode(), nil))
	if err != nil {
		t.Fatal(err)
	}
	if src.Stream != "https://live.example.com/a/index.m3u8?token=x&y=1" || src.MaxHeight != 1080 || !src.H264 {
		t.Errorf("source %+v", src)
	}
	if src.UA != "Mozilla/5.0 (SMART-TV; Tizen 5.0)X-Injected: 1" {
		t.Errorf("User-Agent %q: line breaks must not survive", src.UA)
	}
	if src.URL != "" || src.SMBPath != "" || src.DAVPath != "" {
		t.Errorf("a web stream is no other kind of source: %+v", src)
	}

	plain, err := s.sourceFor(httptest.NewRequest("GET", "/play?stream="+url.QueryEscape("http://192.168.1.50/5.m3u8")+"&maxh=99999", nil))
	if err != nil || plain.MaxHeight != 0 || plain.H264 || plain.UA != "" {
		t.Errorf("defaults: %+v, %v", plain, err)
	}
	if _, err := s.sourceFor(httptest.NewRequest("GET", "/play?stream="+url.QueryEscape("http://127.0.0.1:8200/api/config"), nil)); err == nil {
		t.Error("this server itself is not a stream")
	}
}
