// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

// tessel-transcode — a tiny self-hosted companion for the Tessel Tizen TV app.
//
// It reads media from your SMB share, transcodes only what the TV can't decode
// (DTS/TrueHD audio, unsupported video) into a TV-friendly HLS stream, and hands
// the TV a URL to play. Everything is configured from an embedded web page, and
// the ffmpeg encoder is auto-detected at startup so the same build runs on a
// Rockchip board, an Intel mini-PC, a Pi, or a plain VM.
package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/config"
	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/egress"
	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/smb"
	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/transcode"
	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/web"
)

func main() {
	log.SetFlags(log.LstdFlags)

	// Native installs bundle ffmpeg/ffprobe in the same directory as this
	// binary — prepend that directory to PATH so exec.LookPath finds them
	// without the user having to add anything to their system PATH.  On
	// Docker / system installs this is a no-op (ffmpeg is already on PATH
	// and the lookup just finds the system one first if our dir doesn't
	// contain a binary by that name).
	if exe, err := os.Executable(); err == nil {
		os.Setenv("PATH", filepath.Dir(exe)+string(os.PathListSeparator)+os.Getenv("PATH"))
	}

	// The Android app starts this binary as a child process. If Android kills
	// the app without running its shutdown path, we'd keep port 8200 bound
	// and the next start would fail, so leave when our parent does.
	if os.Getenv("TESSEL_EXIT_WITH_PARENT") == "1" {
		go exitWithParent()
	}

	port := envInt("PORT", 8200)
	dataDir := envStr("DATA_DIR", "/data")
	workDir := envStr("WORK_DIR", filepath.Join(os.TempDir(), "tessel-transcode"))

	// Config (web-editable; created on first save).
	cfg, err := config.Load(filepath.Join(dataDir, "config.json"))
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	if err := cfg.EnsureToken(); err != nil {
		log.Fatalf("token: %v", err)
	}

	// Auto-detect ffmpeg + the best available H.264 encoder.
	caps, err := transcode.Probe(cfg.Encoder)
	if err != nil {
		log.Fatalf("ffmpeg not found: install ffmpeg (the Docker image bundles it), or point FFMPEG / FFPROBE at it: %v", err)
	}
	log.Printf("ffmpeg=%s encoder=%s (%s)", caps.FFmpeg, caps.VideoEncoder, caps.HWAccel)

	pool := smb.NewPool(cfg.Share)

	// The manager needs to know how to build the localhost raw-bridge URL, which
	// lives in the web layer — wire it after constructing the server.
	srv := web.New(cfg, pool, nil, port)
	mgr, err := transcode.NewManager(caps, workDir, srv.RawURL, func() string { return cfg.Surround })
	if err != nil {
		log.Fatalf("manager: %v", err)
	}
	srv.SetManager(mgr)

	// Web streams are read through a proxy of our own that checks every
	// address ffmpeg connects to. Without it they are refused.
	if px, err := egress.Start(); err != nil {
		log.Printf("web streams are off: the egress proxy did not start: %v", err)
	} else {
		mgr.SetEgress(px.URL())
		// An ffmpeg without TLS (the Android app's) gets https read for it.
		// TESSEL_PROXY_TLS=1 asks for the same with any ffmpeg.
		if caps.NoHTTPS || os.Getenv("TESSEL_PROXY_TLS") == "1" {
			px.TerminateTLS()
			mgr.SetPlainHTTP(px.PlainURL)
			log.Printf("https for web streams is read by the server itself (ffmpeg has no https: %v)", caps.NoHTTPS)
		}
	}

	addr := fmt.Sprintf(":%d", port)
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	if cfg.Configured() {
		for _, sh := range cfg.Shares() {
			log.Printf("SMB share: %s/%s", sh.Host, sh.Share)
		}
	} else {
		log.Printf("not configured yet — open http://<this-box>%s to set your SMB share", addr)
	}
	log.Printf("listening on %s", addr)
	if err := httpSrv.ListenAndServe(); err != nil {
		log.Fatalf("http: %v", err)
	}
}

// exitWithParent polls for reparenting: once the process that started us is
// gone, Getppid changes (to init or a subreaper) and we exit.
func exitWithParent() {
	start := os.Getppid()
	for range time.Tick(2 * time.Second) {
		if os.Getppid() != start {
			log.Printf("parent process gone, exiting")
			os.Exit(0)
		}
	}
}

func envStr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		var n int
		if _, err := fmt.Sscanf(v, "%d", &n); err == nil {
			return n
		}
	}
	return def
}
