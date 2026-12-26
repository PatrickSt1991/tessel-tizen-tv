// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// ladderJSON is what ffprobe says about an HLS master playlist like the one
// in issue #255: three qualities, each a program of its own, sharing two
// audio renditions; plus one audio stream that belongs to no program shown.
const ladderJSON = `{
 "programs":[
  {"streams":[{"index":0},{"index":3},{"index":4}]},
  {"streams":[{"index":1},{"index":3},{"index":4}]},
  {"streams":[{"index":2},{"index":3},{"index":4}]}],
 "streams":[
  {"index":0,"codec_type":"video","codec_name":"hevc","width":640,"height":360,"tags":{"variant_bitrate":"486182"}},
  {"index":1,"codec_type":"video","codec_name":"hevc","width":1920,"height":1080,"tags":{"variant_bitrate":"7911200"}},
  {"index":2,"codec_type":"video","codec_name":"hevc","width":3840,"height":2160,"tags":{"variant_bitrate":"16711200"}},
  {"index":3,"codec_type":"audio","codec_name":"aac","channels":2,"tags":{"language":"en"}},
  {"index":4,"codec_type":"audio","codec_name":"aac","channels":2,"disposition":{"default":1},"tags":{"language":"ko"}},
  {"index":5,"codec_type":"audio","codec_name":"ac3","channels":6}],
 "format":{}}`

func ladder(t *testing.T, maxHeight int) *MediaInfo {
	t.Helper()
	var p ffProbeOut
	if err := json.Unmarshal([]byte(ladderJSON), &p); err != nil {
		t.Fatal(err)
	}
	return pickStreams(&p, maxHeight)
}

func TestPickStreamsTakesTheBestQualityThatFits(t *testing.T) {
	for _, c := range []struct{ max, stream, height int }{
		{0, 2, 2160},    // no limit
		{2160, 2, 2160}, //
		{1080, 1, 1080}, // a Full HD TV
		{720, 0, 360},   // the tallest under the limit
		{240, 0, 360},   // nothing fits: the smallest there is
	} {
		mi := ladder(t, c.max)
		if mi.VideoStream != c.stream || mi.Height != c.height || mi.VideoCodec != "hevc" {
			t.Errorf("max %d: stream %d at %dp, want stream %d at %dp", c.max, mi.VideoStream, mi.Height, c.stream, c.height)
		}
		if !mi.Mapped || !mi.Live {
			t.Errorf("max %d: Mapped=%v Live=%v, want both", c.max, mi.Mapped, mi.Live)
		}
	}
}

func TestPickStreamsOffersTheAudioOfTheChosenProgram(t *testing.T) {
	mi := ladder(t, 1080)
	if len(mi.Audio) != 2 {
		t.Fatalf("%d audio tracks, want the 2 of the program", len(mi.Audio))
	}
	if mi.Audio[0].Lang != "en" || mi.Audio[0].stream != 3 || mi.Audio[1].Lang != "ko" || mi.Audio[1].stream != 4 {
		t.Errorf("tracks %+v", mi.Audio)
	}
	if mi.AudioIndex != 1 || mi.AudioCodec != "aac" {
		t.Errorf("default track %d (%s), want the Korean one the playlist marks", mi.AudioIndex, mi.AudioCodec)
	}
}

func TestPickStreamsWithoutProgramsOrVideo(t *testing.T) {
	var p ffProbeOut
	json.Unmarshal([]byte(`{"streams":[
	 {"index":0,"codec_type":"video","codec_name":"h264","height":720,"bit_rate":"3000000"},
	 {"index":1,"codec_type":"video","codec_name":"h264","height":720,"bit_rate":"5000000"},
	 {"index":2,"codec_type":"audio","codec_name":"aac","channels":2}],"format":{"duration":"120.5"}}`), &p)
	mi := pickStreams(&p, 0)
	if mi.VideoStream != 1 {
		t.Errorf("stream %d, want the higher bitrate of two equal pictures", mi.VideoStream)
	}
	if len(mi.Audio) != 1 || mi.Audio[0].stream != 2 {
		t.Errorf("audio %+v", mi.Audio)
	}
	if mi.Live || mi.Duration != 120.5 {
		t.Errorf("Live=%v Duration=%v: a stream with a duration is a recording", mi.Live, mi.Duration)
	}

	var radio ffProbeOut
	json.Unmarshal([]byte(`{"streams":[{"index":0,"codec_type":"audio","codec_name":"aac","channels":2}],"format":{}}`), &radio)
	mi = pickStreams(&radio, 1080)
	if mi.VideoStream != -1 || mi.VideoCodec != "" || len(mi.Audio) != 1 {
		t.Errorf("radio: %+v", mi)
	}
}

func argsOf(t *testing.T, mi *MediaInfo, mod func(*Plan)) string {
	t.Helper()
	p := Decide(mi, SurroundOff)
	p.ua, p.live = "TV/1.0 (Tizen 5.0)", mi.Live
	if mod != nil {
		mod(&p)
	}
	return " " + strings.Join((&Caps{}).buildArgs("https://example.com/a/index.m3u8?token=s3cret", p, "/tmp/x"), " ") + " "
}

func TestLiveStreamArgs(t *testing.T) {
	a := argsOf(t, ladder(t, 1080), nil)
	for _, want := range []string{
		" -protocol_whitelist http,https,tcp,tls,crypto,httpproxy ",
		" -rw_timeout 20000000 ",
		" -user_agent TV/1.0 (Tizen 5.0) ",
		" -copyts -i https://example.com/a/index.m3u8?token=s3cret ",
		" -map 0:1 -map 0:4 -sn -dn ", // the 1080p quality, the Korean track, by number
		" -c:v copy ", " -c:a copy ",
		" -hls_list_size 10 ", " -hls_delete_threshold 3 ",
		" -hls_flags independent_segments+delete_segments+omit_endlist ",
		" -hls_segment_type mpegts ", " -start_number 0 ",
	} {
		if !strings.Contains(a, want) {
			t.Errorf("missing %q in:%s", want, a)
		}
	}
	for _, not := range []string{"-hls_playlist_type", "0:V:0", "discont_start", "file,", ",file"} {
		if strings.Contains(a, not) {
			t.Errorf("%q has no place in a live stream's args:%s", not, a)
		}
	}

	again := argsOf(t, ladder(t, 1080), func(p *Plan) { p.startSeg = 42 })
	if !strings.Contains(again, "omit_endlist+discont_start ") || !strings.Contains(again, " -start_number 42 ") {
		t.Errorf("a restart goes on at its segment and marks the break:%s", again)
	}

	other := ladder(t, 1080).WithAudio(0)
	if a := argsOf(t, other, nil); !strings.Contains(a, " -map 0:1 -map 0:3 ") {
		t.Errorf("the other audio track is stream 3:%s", a)
	}
}

func TestRecordedStreamKeepsTheWholePlaylist(t *testing.T) {
	mi := ladder(t, 0)
	mi.Live, mi.Duration = false, 600
	a := argsOf(t, mi, nil)
	if !strings.Contains(a, " -hls_playlist_type event ") || !strings.Contains(a, " -hls_list_size 0 ") {
		t.Errorf("a recording is played like a file:%s", a)
	}
	if strings.Contains(a, "-copyts") || strings.Contains(a, "delete_segments") {
		t.Errorf("live options on a recording:%s", a)
	}
	if !strings.Contains(a, " -map 0:2 -map 0:4 ") || !strings.Contains(a, " -protocol_whitelist ") {
		t.Errorf("it is still a web stream:%s", a)
	}
}

func TestForceH264(t *testing.T) {
	mi := ladder(t, 1080)
	p := Decide(mi, SurroundOff)
	if !p.CopyVideo {
		t.Fatal("HEVC is copied by default")
	}
	f := p.ForceH264()
	if f.CopyVideo || !f.CopyAudio || !strings.Contains(f.Reason, "hevc→h264") {
		t.Errorf("forced plan %+v", f)
	}
	a := argsOf(t, mi, func(p *Plan) { *p = p.ForceH264(); p.live = true })
	if !strings.Contains(a, " -c:v libx264 ") {
		t.Errorf("no encoder in:%s", a)
	}
	radio := &MediaInfo{AudioCodec: "aac", Audio: []AudioTrack{{Codec: "aac"}}}
	if r := Decide(radio, SurroundOff).ForceH264(); !r.CopyVideo {
		t.Error("nothing to encode where there is no video")
	}
}

func TestStreamSourceIsKeyedAndLabelledApart(t *testing.T) {
	addr := "https://user:pw@example.com/live/index.m3u8?token=s3cret"
	a := StreamSource(addr, "ua", 0, false)
	if a.key() == StreamSource(addr, "ua", 1080, false).key() || a.key() == StreamSource(addr, "ua", 0, true).key() {
		t.Error("another quality limit or treatment must be another session")
	}
	if a.key() == HTTPSource(addr).key() {
		t.Error("a web stream is not a relay file")
	}
	l := a.Label()
	if strings.Contains(l, "s3cret") || strings.Contains(l, "pw") || !strings.Contains(l, "example.com/live/index.m3u8") {
		t.Errorf("label %q: tokens stay out of the log", l)
	}
	env := streamEnv("http://tessel:x@127.0.0.1:9")
	n := 0
	for _, kv := range env {
		low := strings.ToLower(kv)
		if strings.HasPrefix(low, "no_proxy=") || strings.HasPrefix(low, "https_proxy=") {
			t.Errorf("%q would let a connection past the proxy", kv)
		}
		if kv == "http_proxy=http://tessel:x@127.0.0.1:9" {
			n++
		}
	}
	if n != 1 {
		t.Errorf("http_proxy set %d times", n)
	}
}

func TestNextSegmentGoesOnCountingAndTidies(t *testing.T) {
	dir := t.TempDir()
	if n := nextSegment(dir); n != 0 {
		t.Errorf("empty directory: %d", n)
	}
	for _, n := range []string{"00000", "00007", "00020", "00021"} {
		os.WriteFile(filepath.Join(dir, "seg"+n+".ts"), []byte("x"), 0o644)
	}
	os.WriteFile(filepath.Join(dir, "index.m3u8"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(dir, "segment.ts"), []byte("x"), 0o644) // not one of ours
	if n := nextSegment(dir); n != 22 {
		t.Errorf("next = %d, want 22", n)
	}
	if fileExists(filepath.Join(dir, "seg00000.ts")) || fileExists(filepath.Join(dir, "seg00007.ts")) {
		t.Error("segments far behind the playlist are removed")
	}
	if !fileExists(filepath.Join(dir, "seg00020.ts")) || !fileExists(filepath.Join(dir, "index.m3u8")) || !fileExists(filepath.Join(dir, "segment.ts")) {
		t.Error("recent segments and other files stay")
	}
}

func TestEndedPlaylist(t *testing.T) {
	got := string(EndedPlaylist([]byte("#EXTM3U\n#EXTINF:4,\nseg1.ts\n")))
	if got != "#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n" {
		t.Errorf("%q", got)
	}
	if again := string(EndedPlaylist([]byte(got))); again != got {
		t.Errorf("marked twice: %q", again)
	}
}

// fakeLive is an ffprobe that reports a broadcast and an ffmpeg that writes
// one segment and a playlist where it is told to, then stops at once: a
// source that drops every time.
func fakeLive(t *testing.T) *Caps {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fakes are shell scripts")
	}
	dir := t.TempDir()
	probe := filepath.Join(dir, "ffprobe")
	os.WriteFile(probe, []byte("#!/bin/sh\necho '{\"streams\":[{\"index\":0,\"codec_type\":\"video\",\"codec_name\":\"hevc\",\"height\":1080},"+
		"{\"index\":1,\"codec_type\":\"audio\",\"codec_name\":\"aac\",\"channels\":2}],\"format\":{}}'\n"), 0o755)
	ffmpeg := filepath.Join(dir, "ffmpeg")
	os.WriteFile(ffmpeg, []byte(`#!/bin/sh
n=0
while [ $# -gt 1 ]; do
  [ "$1" = "-start_number" ] && n=$2
  shift
done
d=$(dirname "$1")
echo "$http_proxy" > "$d/proxy"
printf 'x' > "$d/$(printf 'seg%05d.ts' "$n")"
printf '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:%s\n#EXTINF:4,\n%s\n' "$n" "$(printf 'seg%05d.ts' "$n")" > "$1"
echo "Connection reset by peer" >&2
`), 0o755)
	return &Caps{FFmpeg: ffmpeg, FFprobe: probe}
}

func waitDone(t *testing.T, s *session) {
	t.Helper()
	for i := 0; i < 200 && !s.isDone(); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if !s.isDone() {
		t.Fatal("the fake ffmpeg did not stop")
	}
}

func TestLiveStreamIsStartedAgainThenGivenUp(t *testing.T) {
	m, err := NewManager(fakeLive(t), t.TempDir(), func(Source) string { return "" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	src := StreamSource("https://example.com/live/index.m3u8", "", 0, false)
	ctx := context.Background()

	if _, err := m.EnsureSession(ctx, src, -1); err == nil {
		t.Fatal("without the egress proxy a web stream must be refused")
	}
	m.SetEgress("http://tessel:pw@127.0.0.1:9")

	var last *session
	for run := 0; run < maxShortRuns; run++ {
		s, err := m.EnsureSession(ctx, src, -1)
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		if s.Ended() {
			t.Fatalf("run %d: given up too soon", run)
		}
		waitDone(t, s)
		pl, _ := os.ReadFile(s.playlistPath())
		if want := "#EXT-X-MEDIA-SEQUENCE:" + string(rune('0'+run)) + "\n"; !strings.Contains(string(pl), want) {
			t.Errorf("run %d: playlist %q does not go on counting", run, pl)
		}
		if px, _ := os.ReadFile(filepath.Join(s.Dir, "proxy")); strings.TrimSpace(string(px)) != "http://tessel:pw@127.0.0.1:9" {
			t.Errorf("run %d: ffmpeg ran with http_proxy=%q", run, px)
		}
		if last != nil && (s == last || s.Dir != last.Dir) {
			t.Errorf("run %d: a restart is a new run in the same directory", run)
		}
		last = s
	}

	// Three runs that each stopped at once: the source is gone.
	s, err := m.EnsureSession(ctx, src, -1)
	if err != nil {
		t.Fatal(err)
	}
	if !s.Ended() || s != last {
		t.Fatalf("after %d short runs the stream is over, on the last session", maxShortRuns)
	}
	again, _ := m.EnsureSession(ctx, src, -1)
	if again != s {
		t.Error("an ended stream stays ended while it is being asked for")
	}
	if got, ok := m.Session(s.ID); !ok || got != s {
		t.Error("its last segments can still be fetched")
	}
}

func TestRecordedStreamIsNotRestartedAsLive(t *testing.T) {
	bin, _ := fakeFFprobe(t, "hevc", "aac", 2) // has a duration
	m, err := NewManager(&Caps{FFprobe: bin}, t.TempDir(), func(Source) string { return "" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	m.SetEgress("http://tessel:pw@127.0.0.1:9")
	mi, plan, err := m.Probe(context.Background(), StreamSource("https://example.com/vod/index.m3u8", "", 0, true))
	if err != nil {
		t.Fatal(err)
	}
	if mi.Live || !mi.Mapped || plan.CopyVideo {
		t.Errorf("Live=%v Mapped=%v CopyVideo=%v", mi.Live, mi.Mapped, plan.CopyVideo)
	}
}

func TestFFmpegWithoutTLSIsNoticed(t *testing.T) {
	with := "Supported file protocols:\nInput:\n  crypto\n  file\n  http\n  https\n  tcp\n  tls\nOutput:\n  file\n  http\n  https\n"
	without := "Supported file protocols:\nInput:\n  crypto\n  file\n  http\n  httpproxy\n  tcp\nOutput:\n  file\n  https\n"
	if !protocolsHaveHTTPS(with) {
		t.Error("https is in the input list")
	}
	if protocolsHaveHTTPS(without) {
		t.Error("https as an output only, or as part of another name, is not reading https")
	}
	if protocolsHaveHTTPS("") {
		t.Error("an empty list has no https")
	}
}

func TestStreamAddressGoesThroughPlainHTTPWhenAsked(t *testing.T) {
	m, err := NewManager(&Caps{}, t.TempDir(), func(Source) string { return "raw" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	src := StreamSource("https://example.com/a.m3u8", "", 0, false)
	if got := m.input(src); got != "https://example.com/a.m3u8" {
		t.Errorf("input %q: an ffmpeg with TLS gets the address as it is", got)
	}
	m.SetPlainHTTP(func(s string) string { return strings.Replace(s, "https://example.com", "http://example.com:443", 1) })
	if got := m.input(src); got != "http://example.com:443/a.m3u8" {
		t.Errorf("input %q", got)
	}
	if got := m.input(SMBSource("", "Movies/x.mkv")); got != "raw" {
		t.Errorf("a share file is not a stream: %q", got)
	}
	if src.Label() != "[stream] https://example.com/a.m3u8" {
		t.Errorf("the log names the stream by its own address: %q", src.Label())
	}
}
