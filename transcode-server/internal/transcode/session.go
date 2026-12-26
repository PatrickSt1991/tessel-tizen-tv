// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

// A session is one running ffmpeg producing an HLS stream for one source file.
// Segments land in Dir; index.m3u8 is the playlist AVPlay loads.
type session struct {
	ID       string
	SrcPath  string // source label (SMB path or relay URL), for logs
	Dir      string
	Plan     Plan
	cmd      *exec.Cmd
	cancel   context.CancelFunc
	logTail  *ring

	// A live web stream (stream.go). ffmpeg stopping is then not the end of
	// the film but a source that dropped: it is started again, in the same
	// directory, until that keeps failing.
	live      bool
	startedAt time.Time
	shortRuns int // runs in a row that ended within shortRun

	mu         sync.Mutex
	lastAccess time.Time
	done       bool
	exitErr    error
	exitAt     time.Time
	ended      bool // live: the source is gone for good, the playlist is closed
}

// Ended reports that a live stream is over: /play then serves the playlist
// with its end marked, so the player stops instead of waiting for more.
func (s *session) Ended() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ended
}

// Touch records activity so the idle reaper leaves the session alive.
func (s *session) Touch() {
	s.mu.Lock()
	s.lastAccess = nowFn()
	s.mu.Unlock()
}

// playlistPath / firstSegmentReady let /play know when it's safe to redirect.
func (s *session) playlistPath() string { return filepath.Join(s.Dir, "index.m3u8") }

func (s *session) ready() bool {
	if !fileExists(s.playlistPath()) {
		return false
	}
	segs, _ := filepath.Glob(filepath.Join(s.Dir, "seg*.ts"))
	return len(segs) > 0
}

// stop kills ffmpeg and removes the working directory.
func (s *session) stop() {
	if s.cancel != nil {
		s.cancel()
	}
	if s.Dir != "" {
		os.RemoveAll(s.Dir)
	}
}

// buildArgs assembles the ffmpeg command line from the box's capabilities and
// the per-file plan. Software decode + (optional) hardware encode keeps the
// device handling simple while still offloading the expensive encode step.
func (c *Caps) buildArgs(in string, p Plan, dir string) []string {
	// loglevel "info" keeps the lines we actually need for diagnosis (input
	// format, stream count, codec mapping, "Output #0" / "Stream mapping",
	// demuxer warnings) — without flooding the ring buffer like "verbose"
	// would.  When ffmpeg dies, tailAll() dumps all of these to the failure
	// message so we can see the cause rather than just "Nothing was written".
	a := []string{"-hide_banner", "-loglevel", "info", "-y"}

	// Robustness on the internal HTTP raw bridge.
	a = append(a, "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "2")

	// VAAPI needs its device declared before the input.
	if !p.CopyVideo && c.HWAccel == "vaapi" && c.VAAPIDevice != "" {
		a = append(a, "-vaapi_device", c.VAAPIDevice)
	}

	stream := p.mi != nil && p.mi.Mapped
	if stream {
		a = append(a, streamInputArgs(p.ua)...)
	}
	if p.live {
		// The source's own clock is kept. When ffmpeg is started again after
		// a drop, time then goes on where it was instead of starting at zero
		// in the middle of a playlist.
		a = append(a, "-copyts")
	}

	a = append(a, "-i", in)

	// One video + one audio track; subtitles are handled by the app, not muxed.
	// Capital V skips cover art: mapped, its single frame would be the only
	// keyframe, and the HLS muxer would cut the whole file into one segment.
	// The audio track is the one the plan was made for: the file's default
	// track, or the one the viewer picked on the TV.
	audio := 0
	if p.mi != nil {
		audio = p.mi.AudioIndex
	}
	if stream {
		// By number: the quality and the track pickStreams chose.
		if p.mi.VideoStream >= 0 {
			a = append(a, "-map", fmt.Sprintf("0:%d", p.mi.VideoStream))
		}
		if audio >= 0 && audio < len(p.mi.Audio) {
			a = append(a, "-map", fmt.Sprintf("0:%d", p.mi.Audio[audio].stream))
		}
		a = append(a, "-sn", "-dn")
	} else {
		a = append(a, "-map", "0:V:0?", "-map", fmt.Sprintf("0:a:%d?", audio), "-sn")
	}

	// ── video ──────────────────────────────────────────────────────────
	if p.CopyVideo {
		a = append(a, "-c:v", "copy")
	} else {
		a = append(a, c.videoEncodeArgs()...)
	}

	// ── audio ──────────────────────────────────────────────────────────
	if p.CopyAudio {
		a = append(a, "-c:a", "copy")
	} else if p.AudioEnc == "aac" {
		a = append(a, "-c:a", "aac", "-b:a", "256k")
	} else { // ac3 / eac3 — the two the TV can bitstream to a soundbar
		ch := p.mi.AudioChans
		if ch <= 0 || ch > 6 {
			ch = 6 // both encoders top out at 5.1; 7.1 sources fold down
		}
		// AC-3's ceiling is 640k. E-AC-3 has headroom above that and is only
		// ever chosen here for multichannel, so spend it.
		br := "640k"
		if p.AudioEnc == "eac3" {
			br = "768k"
		}
		a = append(a, "-c:a", p.AudioEnc, "-b:a", br, "-ac", fmt.Sprintf("%d", ch))
	}

	// ── HLS muxer: growing ("event") VOD playlist, keep every segment so the
	// user can seek back across the whole transcoded range. ENDLIST is written
	// when ffmpeg finishes. ────────────────────────────────────────────────
	if p.live {
		// A broadcast: a window that slides, old segments deleted as it goes,
		// and no end written when ffmpeg stops. Whether the stream is over is
		// for the manager to say (see restartLive), not for an ffmpeg that
		// may only have lost its connection.
		flags := "independent_segments+delete_segments+omit_endlist"
		if p.startSeg > 0 {
			flags += "+discont_start" // a new encoder run: the player resets
		}
		return append(a,
			"-f", "hls",
			"-hls_time", "4",
			"-hls_list_size", fmt.Sprintf("%d", liveWindow),
			"-hls_delete_threshold", fmt.Sprintf("%d", liveKeep),
			"-hls_flags", flags,
			"-hls_segment_type", "mpegts",
			"-hls_segment_filename", filepath.Join(dir, "seg%05d.ts"),
			"-start_number", fmt.Sprintf("%d", p.startSeg),
			filepath.Join(dir, "index.m3u8"),
		)
	}
	a = append(a,
		"-f", "hls",
		"-hls_time", "4",
		"-hls_list_size", "0",
		"-hls_flags", "independent_segments+append_list",
		"-hls_playlist_type", "event",
		"-hls_segment_type", "mpegts",
		"-hls_segment_filename", filepath.Join(dir, "seg%05d.ts"),
		"-start_number", "0",
		filepath.Join(dir, "index.m3u8"),
	)
	return a
}

func (c *Caps) videoEncodeArgs() []string {
	switch c.HWAccel {
	case "vaapi":
		return []string{"-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-b:v", "8M", "-maxrate", "10M"}
	case "nvenc":
		return []string{"-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "21", "-pix_fmt", "yuv420p"}
	case "qsv":
		return []string{"-c:v", "h264_qsv", "-global_quality", "21", "-pix_fmt", "nv12"}
	case "rkmpp":
		return []string{"-c:v", "h264_rkmpp", "-b:v", "8M", "-pix_fmt", "yuv420p"}
	case "mediacodec":
		// MediaCodec takes its keyframe interval in seconds, derived from -g
		// and the frame rate; 48 frames keeps it at about two seconds for
		// 24-30 fps sources, well inside the 4 s HLS segment.
		return []string{"-c:v", "h264_mediacodec", "-b:v", "8M", "-g", "48", "-pix_fmt", "nv12"}
	case "v4l2m2m":
		return []string{"-c:v", "h264_v4l2m2m", "-b:v", "8M", "-pix_fmt", "yuv420p"}
	default: // software
		return []string{"-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"}
	}
}

// idFor derives a stable session id from the source and the audio policy that
// produced it. The policy is part of the key because it is web-editable at
// runtime: without it, flipping surround on would keep serving the stereo
// session already sitting in the work dir for that file. The audio track is
// part of it for the same reason: another track is another stream. A negative
// track is "the file's default", and keeps the id it always had.
func idFor(src, surround string, audio int) string {
	if audio >= 0 {
		surround += fmt.Sprintf("\x00a%d", audio)
	}
	h := sha1.Sum([]byte(src + "\x00" + surround))
	return hex.EncodeToString(h[:])[:16]
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
