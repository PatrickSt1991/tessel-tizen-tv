// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// A web stream (issue #255): an HLS address out on the network that the TV's
// own player refuses, most often because it is HEVC in fragmented MP4. ffmpeg
// reads it and writes the MPEG-TS HLS the TV does take. Unlike a file it may
// be live: no duration, no beginning to seek back to, and a source that can
// drop for a moment. That is what the rest of this file is about.

// StreamSource is the constructor for a web stream. ua is the User-Agent the
// stream is asked for with ("" leaves ffmpeg's own); maxHeight keeps the
// picture at or under that many lines when the stream has more than one
// quality (0 is no limit); h264 has the video re-encoded even when the TV
// should be able to decode it, the last resort for a TV that turns the copy
// down too.
func StreamSource(addr, ua string, maxHeight int, h264 bool) Source {
	return Source{Stream: addr, UA: ua, MaxHeight: maxHeight, H264: h264}
}

// redactURL drops what an address may carry as a secret (the query, and any
// user:password) so that it can go in a log line.
func redactURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "(unreadable address)"
	}
	u.User, u.RawQuery, u.Fragment = nil, "", ""
	return u.String()
}

// streamInputArgs are the input options for a web stream, shared by ffprobe
// and ffmpeg so that both see the same stream.
//
// The protocol list is what an HLS stream over http(s) needs and nothing
// more: a playlist cannot send ffmpeg to a file on this machine. rw_timeout
// turns a connection that went silent into an error after 20 s; without it a
// dead source hangs ffmpeg for ever.
func streamInputArgs(ua string) []string {
	a := []string{
		"-protocol_whitelist", "http,https,tcp,tls,crypto,httpproxy",
		"-rw_timeout", "20000000",
	}
	if ua != "" {
		a = append(a, "-user_agent", ua)
	}
	return a
}

// streamEnv is the environment ffprobe and ffmpeg run in for a web stream:
// the server's own, with every connection sent through the egress proxy.
// no_proxy is taken out so that nothing can be exempted from the check.
func streamEnv(proxy string) []string {
	var env []string
	for _, kv := range os.Environ() {
		name := strings.ToLower(strings.SplitN(kv, "=", 2)[0])
		if name == "http_proxy" || name == "https_proxy" || name == "no_proxy" || name == "all_proxy" {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "http_proxy="+proxy)
}

// pickStreams chooses, for a web stream, which of the streams ffprobe found
// are played. An HLS master playlist shows up as one video stream per
// quality, grouped in programs with the audio that belongs to each.
//
// Video: the tallest picture that fits maxHeight, the higher bitrate among
// equals; when nothing fits, the smallest there is. Audio: the tracks of the
// program the chosen video is in, or every track when the stream has no
// programs.
func pickStreams(probe *ffProbeOut, maxHeight int) *MediaInfo {
	mi := &MediaInfo{VideoStream: -1, Mapped: true}

	best := -1
	better := func(a, b *ffStream) bool { // is a a better pick than b?
		aFits := maxHeight <= 0 || a.Height <= maxHeight
		bFits := maxHeight <= 0 || b.Height <= maxHeight
		if aFits != bFits {
			return aFits
		}
		if a.Height != b.Height {
			if aFits {
				return a.Height > b.Height
			}
			return a.Height < b.Height
		}
		return a.bitrate() > b.bitrate()
	}
	for i := range probe.Streams {
		s := &probe.Streams[i]
		if s.CodecType != "video" || s.Disposition.AttachedPic != 0 {
			continue
		}
		if best < 0 || better(s, &probe.Streams[best]) {
			best = i
		}
	}
	inProgram := map[int]bool{}
	if best >= 0 {
		v := &probe.Streams[best]
		mi.VideoCodec, mi.VideoStream, mi.Height = v.CodecName, v.Index, v.Height
		for _, p := range probe.Programs {
			has := false
			for _, ps := range p.Streams {
				if ps.Index == v.Index {
					has = true
				}
			}
			if has {
				for _, ps := range p.Streams {
					inProgram[ps.Index] = true
				}
			}
		}
	}
	hasAudioInProgram := false
	for i := range probe.Streams {
		s := &probe.Streams[i]
		if s.CodecType == "audio" && inProgram[s.Index] {
			hasAudioInProgram = true
		}
	}

	defAudio := -1
	for i := range probe.Streams {
		s := &probe.Streams[i]
		if s.CodecType != "audio" || (hasAudioInProgram && !inProgram[s.Index]) {
			continue
		}
		n := len(mi.Audio)
		isDef := s.Disposition.Default == 1
		if defAudio < 0 && isDef {
			defAudio = n
		}
		mi.Audio = append(mi.Audio, AudioTrack{
			Index: n, Codec: s.CodecName, Channels: s.Channels,
			Lang: s.tag("language"), Title: s.tag("title"), Default: isDef,
			stream: s.Index,
		})
	}
	if len(mi.Audio) > 0 {
		if defAudio < 0 {
			defAudio = 0
		}
		a := mi.Audio[defAudio]
		mi.AudioIndex, mi.AudioCodec, mi.AudioChans = defAudio, a.Codec, a.Channels
	}
	if d, err := strconv.ParseFloat(probe.Format.Duration, 64); err == nil && d > 0 {
		mi.Duration = d
	}
	mi.Live = mi.Duration == 0
	return mi
}

// bitrate is the stream's own bitrate, or the one its HLS variant declares.
func (s *ffStream) bitrate() int64 {
	for _, v := range []string{s.BitRate, s.tag("variant_bitrate")} {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return 0
}

// ── a live stream's playlist ────────────────────────────────────────────────

const (
	// liveWindow is how many segments the playlist of a live stream lists.
	// At 4 s each that is 40 s: room for the player to buffer, and a bound on
	// what a stream that runs all day keeps on disk.
	liveWindow = 10
	// liveKeep is how many segments older than the playlist stay on disk for
	// a player that is still fetching them.
	liveKeep = 3
	// shortRun is a run of ffmpeg too short to count as having worked.
	shortRun = 20 * time.Second
	// maxShortRuns is how many of those in a row end the stream: the source
	// is gone, and the player is told so rather than left to wait.
	maxShortRuns = 3
)

// segNumber reads N out of ".../seg00042.ts"; -1 when the name is not one.
func segNumber(path string) int {
	name := filepath.Base(path)
	if !strings.HasPrefix(name, "seg") || !strings.HasSuffix(name, ".ts") {
		return -1
	}
	n, err := strconv.Atoi(name[3 : len(name)-3])
	if err != nil {
		return -1
	}
	return n
}

// nextSegment is the number the next run of ffmpeg starts at so that the
// playlist goes on counting where the last one stopped, and it removes the
// segments no player can still want. A playlist whose numbers start over is
// one a player reads as the same segments again.
func nextSegment(dir string) int {
	segs, _ := filepath.Glob(filepath.Join(dir, "seg*.ts"))
	top := -1
	for _, s := range segs {
		if n := segNumber(s); n > top {
			top = n
		}
	}
	for _, s := range segs {
		if n := segNumber(s); n >= 0 && n < top-liveWindow-liveKeep {
			os.Remove(s)
		}
	}
	return top + 1
}

// EndedPlaylist is a live playlist with the line that tells the player the
// stream is over.
func EndedPlaylist(m3u8 []byte) []byte {
	if strings.Contains(string(m3u8), "#EXT-X-ENDLIST") {
		return m3u8
	}
	return []byte(strings.TrimRight(string(m3u8), "\r\n") + "\n#EXT-X-ENDLIST\n")
}

// errNoStreams is what a web stream is refused with before the egress proxy
// is running: without it nothing checks where ffmpeg connects to.
var errNoStreams = fmt.Errorf("web streams are not available on this server")
