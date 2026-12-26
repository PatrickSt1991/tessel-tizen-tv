// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import (
	"context"
	"crypto/x509"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/egress"
)

// The real thing, with real ffmpeg: a live HLS stream of the kind in issue
// #255 (HEVC tagged hev1 in fragmented MP4, two qualities, audio as its own
// rendition) is made on the spot, and the server reads it through the egress
// proxy, over http and over https.
//
// It needs ffmpeg with libx265 and takes a minute, so it only runs when
// asked for:  TESSEL_FFMPEG_TEST=1 go test ./internal/transcode -run RealFFmpeg -v

func liveSource(t *testing.T) (dir string) {
	t.Helper()
	dir = t.TempDir()
	for _, d := range []string{"v0", "v1", "v2"} {
		os.MkdirAll(filepath.Join(dir, d), 0o755)
	}
	gen := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-re",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-filter_complex", "[0:v]split=2[hi][lo0];[lo0]scale=320:180[lo]",
		"-map", "[lo]", "-map", "[hi]", "-map", "1:a",
		"-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hev1",
		"-x265-params", "keyint=30:min-keyint=30:scenecut=0:log-level=error",
		"-b:v:0", "200k", "-b:v:1", "800k",
		"-c:a", "aac", "-b:a", "96k", "-ac", "2",
		"-f", "hls", "-hls_time", "2", "-hls_list_size", "6",
		"-hls_flags", "delete_segments+independent_segments",
		"-hls_segment_type", "fmp4",
		"-master_pl_name", "master.m3u8",
		"-var_stream_map", "v:0,agroup:aud v:1,agroup:aud a:0,agroup:aud,default:yes,language:ko",
		filepath.Join(dir, "v%v", "index.m3u8"))
	if err := gen.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { gen.Process.Kill(); gen.Wait() })
	deadline := time.Now().Add(40 * time.Second)
	for {
		segs, _ := filepath.Glob(filepath.Join(dir, "v1", "*.m4s"))
		if fileExists(filepath.Join(dir, "master.m3u8")) && len(segs) >= 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the test stream did not start")
		}
		time.Sleep(250 * time.Millisecond)
	}
	master, _ := os.ReadFile(filepath.Join(dir, "master.m3u8"))
	media, _ := os.ReadFile(filepath.Join(dir, "v1", "index.m3u8"))
	inits, _ := filepath.Glob(filepath.Join(dir, "v1", "init*.mp4"))
	var init []byte
	if len(inits) > 0 {
		init, _ = os.ReadFile(inits[0])
	}
	if !strings.Contains(string(master), "TYPE=AUDIO") || !strings.Contains(string(media), "#EXT-X-MAP") ||
		!strings.Contains(string(init), "hev1") {
		t.Fatalf("not the stream this test is about (hev1 in the init segment: %v):\n%s\n%s",
			strings.Contains(string(init), "hev1"), master, media)
	}
	return dir
}

// probeFile is ffprobe's one-line view of a segment the server wrote.
func probeFile(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("ffprobe", "-hide_banner", "-loglevel", "error",
		"-show_entries", "format=format_name:stream=codec_name,height", "-of", "compact", path).CombinedOutput()
	if err != nil {
		t.Fatalf("ffprobe %s: %v\n%s", path, err, out)
	}
	return strings.ReplaceAll(strings.TrimSpace(string(out)), "\n", " ")
}

func newestSegment(t *testing.T, s *session) string {
	t.Helper()
	segs, _ := filepath.Glob(filepath.Join(s.Dir, "seg*.ts"))
	if len(segs) == 0 {
		t.Fatal("no segments")
	}
	best := segs[0]
	for _, p := range segs {
		if segNumber(p) > segNumber(best) {
			best = p
		}
	}
	return best
}

func TestRealFFmpegPlaysALiveHevcFmp4Stream(t *testing.T) {
	if os.Getenv("TESSEL_FFMPEG_TEST") != "1" {
		t.Skip("set TESSEL_FFMPEG_TEST=1 to run this with real ffmpeg")
	}
	dir := liveSource(t)
	files := http.FileServer(http.Dir(dir))
	requests := 0
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.Header.Get("User-Agent") != "TesselTest/1.0" && !strings.HasPrefix(r.Header.Get("User-Agent"), "Lavf") {
			t.Errorf("%s asked for as %q", r.URL.Path, r.Header.Get("User-Agent"))
		}
		files.ServeHTTP(w, r)
	})
	plain, secure := httptest.NewServer(h), httptest.NewTLSServer(h)
	defer plain.Close()
	defer secure.Close()

	// The test stream is on loopback, which the real rule refuses.
	px, err := egress.StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer px.Close()
	caps := &Caps{FFmpeg: "ffmpeg", FFprobe: "ffprobe"}
	m, err := NewManager(caps, t.TempDir(), func(Source) string { return "" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	m.SetEgress(px.URL())
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()

	// ── over http: the best quality, copied ────────────────────────────────
	src := StreamSource(plain.URL+"/master.m3u8?token=s3cret", "TesselTest/1.0", 0, false)
	mi, plan, err := m.Probe(ctx, src)
	if err != nil {
		t.Fatalf("probe: %v", err)
	}
	t.Logf("probe: %+v, plan: %s", *mi, plan.Reason)
	if mi.VideoCodec != "hevc" || mi.Height != 360 || !mi.Live || len(mi.Audio) != 1 || mi.Audio[0].Lang != "ko" || mi.AudioCodec != "aac" {
		t.Fatalf("probe picked %+v", *mi)
	}
	if !plan.DirectPlayable() {
		t.Fatalf("HEVC and AAC are copied, plan: %s", plan.Reason)
	}
	s, err := m.EnsureSession(ctx, src, -1)
	if err != nil {
		t.Fatalf("play: %v", err)
	}
	seg := newestSegment(t, s)
	got := probeFile(t, seg)
	t.Logf("first segment %s: %s", filepath.Base(seg), got)
	if !strings.Contains(got, "format_name=mpegts") || !strings.Contains(got, "codec_name=hevc|height=360") || !strings.Contains(got, "codec_name=aac") {
		t.Errorf("segment is %s, want HEVC 360p and AAC in MPEG-TS", got)
	}
	pl, _ := os.ReadFile(s.playlistPath())
	if strings.Contains(string(pl), "ENDLIST") || strings.Contains(string(pl), "PLAYLIST-TYPE") {
		t.Errorf("a broadcast's playlist has no end and no type:\n%s", pl)
	}

	// It goes on, and the window slides instead of growing.
	first := segNumber(seg)
	time.Sleep(60 * time.Second)
	if s.isDone() {
		t.Fatalf("ffmpeg stopped by itself: %s", s.tailAll())
	}
	later := segNumber(newestSegment(t, s))
	segs, _ := filepath.Glob(filepath.Join(s.Dir, "seg*.ts"))
	t.Logf("after 60 s: segment %d → %d, %d on disk", first, later, len(segs))
	if later < first+8 {
		t.Errorf("only %d new segments in 60 s", later-first)
	}
	if len(segs) > liveWindow+liveKeep+2 {
		t.Errorf("%d segments on disk: old ones are not being deleted", len(segs))
	}
	pl, _ = os.ReadFile(s.playlistPath())
	if n := strings.Count(string(pl), ".ts"); n > liveWindow {
		t.Errorf("the playlist lists %d segments, want at most %d", n, liveWindow)
	}

	// ── ffmpeg dies (a dropped connection): the next request starts it again ─
	s.cmd.Process.Kill()
	for i := 0; i < 100 && !s.isDone(); i++ {
		time.Sleep(50 * time.Millisecond)
	}
	before := segNumber(newestSegment(t, s))
	s2, err := m.EnsureSession(ctx, src, -1)
	if err != nil {
		t.Fatalf("restart: %v", err)
	}
	if s2 == s || s2.Dir != s.Dir || s2.Ended() {
		t.Fatalf("a restart is a new run in the same directory (ended=%v)", s2.Ended())
	}
	deadline := time.Now().Add(40 * time.Second)
	for segNumber(newestSegment(t, s2)) <= before {
		if time.Now().After(deadline) || s2.isDone() {
			t.Fatalf("nothing new after the restart: %s", s2.tailAll())
		}
		time.Sleep(250 * time.Millisecond)
	}
	time.Sleep(time.Second) // let the playlist catch up with the segment
	pl, _ = os.ReadFile(s2.playlistPath())
	t.Logf("playlist after the restart:\n%s", pl)
	if !strings.Contains(string(pl), "#EXT-X-DISCONTINUITY") {
		t.Errorf("the break is not marked in the playlist")
	}
	if got := probeFile(t, newestSegment(t, s2)); !strings.Contains(got, "codec_name=hevc") {
		t.Errorf("after the restart: %s", got)
	}

	// ── over https, capped, and re-encoded: the last resort ────────────────
	low := StreamSource(secure.URL+"/master.m3u8", "TesselTest/1.0", 200, true)
	s3, err := m.EnsureSession(ctx, low, -1)
	if err != nil {
		t.Fatalf("https + h264: %v", err)
	}
	got = probeFile(t, newestSegment(t, s3))
	t.Logf("https, maxh=200, h264: %s", got)
	if !strings.Contains(got, "codec_name=h264|height=180") || !strings.Contains(got, "codec_name=aac") {
		t.Errorf("segment is %s, want H.264 180p and AAC", got)
	}
	if requests == 0 {
		t.Error("the stream was never asked for")
	}

	// ── an ffmpeg without TLS: the proxy reads https for it ────────────────
	// ffmpeg is handed an http address and never opens a TLS connection
	// itself; the origin only speaks https. The playlists it gets back name
	// their segments with https addresses of this same origin.
	abs := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, ".m3u8") {
			files.ServeHTTP(w, r)
			return
		}
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(r.URL.Path)))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		base := "https://" + r.Host + r.URL.Path[:strings.LastIndex(r.URL.Path, "/")+1]
		lines := strings.Split(string(raw), "\n")
		for i, ln := range lines {
			if t := strings.TrimSpace(ln); t != "" && !strings.HasPrefix(t, "#") {
				lines[i] = base + t // every reference absolute, and https
			} else if strings.HasPrefix(t, "#EXT-X-MAP:URI=\"") {
				lines[i] = strings.Replace(t, "URI=\"", "URI=\""+base, 1)
			} else if strings.HasPrefix(t, "#EXT-X-MEDIA:") {
				lines[i] = strings.Replace(t, "URI=\"", "URI=\""+base, 1)
			}
		}
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		w.Write([]byte(strings.Join(lines, "\n")))
	})
	tlsOnly := httptest.NewTLSServer(abs)
	defer tlsOnly.Close()
	term, err := egress.StartWith(func(net.IP) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer term.Close()
	pool := x509.NewCertPool()
	pool.AddCert(tlsOnly.Certificate())
	term.Trust(pool)
	term.TerminateTLS()
	m3, _ := NewManager(caps, t.TempDir(), func(Source) string { return "" }, nil)
	m3.SetEgress(term.URL())
	m3.SetPlainHTTP(term.PlainURL)
	viaProxyTLS := StreamSource(tlsOnly.URL+"/master.m3u8", "TesselTest/1.0", 0, false)
	if in := m3.input(viaProxyTLS); !strings.HasPrefix(in, "http://") {
		t.Fatalf("ffmpeg would be given %q", in)
	}
	s4, err := m3.EnsureSession(ctx, viaProxyTLS, -1)
	if err != nil {
		t.Fatalf("https read by the proxy: %v", err)
	}
	got = probeFile(t, newestSegment(t, s4))
	t.Logf("https read by the proxy for ffmpeg: %s", got)
	if !strings.Contains(got, "codec_name=hevc|height=360") || !strings.Contains(got, "codec_name=aac") {
		t.Errorf("segment is %s, want HEVC 360p and AAC", got)
	}
	for _, a := range strings.Fields(strings.Join(s4.cmd.Args, " ")) {
		if strings.HasPrefix(a, "https://") {
			t.Errorf("ffmpeg was started with an https address: %s", a)
		}
	}

	// ── and the real rule: loopback is refused ─────────────────────────────
	strict, err := egress.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer strict.Close()
	m2, _ := NewManager(caps, t.TempDir(), func(Source) string { return "" }, nil)
	m2.SetEgress(strict.URL())
	if _, _, err := m2.Probe(ctx, StreamSource(plain.URL+"/master.m3u8", "", 0, false)); err == nil {
		t.Error("a stream on this machine itself was read through the real proxy")
	} else {
		t.Logf("loopback refused: %v", err)
	}
}
