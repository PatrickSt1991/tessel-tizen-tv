// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// lastLine is the final non-empty line of ffprobe's stderr, trimmed to a
// length that still fits a log line.
func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	l := strings.TrimSpace(lines[len(lines)-1])
	if len(l) > 300 {
		l = l[:300]
	}
	return l
}

// MediaInfo is the slice of ffprobe output we care about.
type MediaInfo struct {
	VideoCodec string // "h264", "hevc", "vp9", ... ("" = no video)
	AudioCodec string // "dts", "truehd", "aac", "ac3", ... of the chosen track
	AudioChans int    // channel count of that track
	AudioIndex int    // which audio track that is, counted among the audio streams
	Audio      []AudioTrack
	Duration   float64 // seconds (0 if unknown)

	// Set for a web stream only (see stream.go). There the streams to play
	// are named to ffmpeg by their own number, because "the first video
	// stream" of an HLS master playlist is merely the first quality listed.
	Mapped      bool // VideoStream and each track's stream number are to be used
	VideoStream int  // ffprobe's index of the chosen video stream, -1 for none
	Height      int  // lines of the chosen video, 0 if unknown
	Live        bool // no duration: a broadcast, not a recording
}

// AudioTrack is one audio stream of the file, as the TV lists it for the
// viewer to choose from. Index counts audio streams only, from 0: it is the N
// of ffmpeg's "0:a:N".
type AudioTrack struct {
	Index    int    `json:"index"`
	Codec    string `json:"codec"`
	Channels int    `json:"channels"`
	Lang     string `json:"lang"`
	Title    string `json:"title"`
	Default  bool   `json:"default"`

	stream int // ffprobe's index of this stream in the input (web streams)
}

// WithAudio is the same file with audio track n chosen instead of the default
// one. A track the file does not have (or n < 0) leaves the default in place,
// so a stale choice plays the file rather than failing it.
func (mi *MediaInfo) WithAudio(n int) *MediaInfo {
	if n < 0 || n >= len(mi.Audio) || n == mi.AudioIndex {
		return mi
	}
	c := *mi
	c.AudioIndex, c.AudioCodec, c.AudioChans = n, mi.Audio[n].Codec, mi.Audio[n].Channels
	return &c
}

// ffprobe JSON shapes (only the fields we read).
type ffStream struct {
	Index       int    `json:"index"`
	CodecType   string `json:"codec_type"`
	CodecName   string `json:"codec_name"`
	Channels    int    `json:"channels"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	BitRate     string `json:"bit_rate"`
	Disposition struct {
		Default     int `json:"default"`
		AttachedPic int `json:"attached_pic"`
	} `json:"disposition"`
	Tags map[string]string `json:"tags"`
}

// tag reads a stream tag whatever its case: Matroska writes "language" and
// "title", some MPEG-TS and AVI files "LANGUAGE".
func (s *ffStream) tag(name string) string {
	for k, v := range s.Tags {
		if strings.EqualFold(k, name) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

type ffFormat struct {
	Duration string `json:"duration"`
}
type ffProgram struct {
	Streams []struct {
		Index int `json:"index"`
	} `json:"streams"`
}
type ffProbeOut struct {
	Streams  []ffStream  `json:"streams"`
	Programs []ffProgram `json:"programs"`
	Format   ffFormat    `json:"format"`
}

// Inspect runs ffprobe against a (local raw-bridge) URL and summarises it. We
// pick the *default* audio track if the container flags one, else the first —
// that's the track AVPlay would default to, so it's the one whose codec decides
// whether the TV can play the file as-is. Every audio track is listed, so the
// TV can offer the others (see MediaInfo.WithAudio).
func (c *Caps) Inspect(ctx context.Context, url string) (*MediaInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, c.FFprobe,
		"-hide_banner", "-loglevel", "error",
		"-print_format", "json",
		"-show_streams", "-show_format",
		url,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		// "exit status 1" on its own says nothing. ffprobe's own last line
		// does: connection refused, 403 Forbidden, 404 Not Found, invalid data.
		if why := lastLine(stderr.String()); why != "" {
			return nil, fmt.Errorf("%w: %s", err, why)
		}
		return nil, err
	}
	return parseProbe(out)
}

// InspectStream is Inspect for a web stream: ffprobe reads it through the
// egress proxy with the stream's input options, lists the programs as well,
// and pickStreams chooses what is played. in is the address ffprobe opens,
// which is the stream's own unless the proxy reads https for it. A live HLS
// stream with many qualities takes ffprobe a while, hence the longer limit.
func (c *Caps) InspectStream(ctx context.Context, in string, src Source, proxy string) (*MediaInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	args := []string{"-hide_banner", "-loglevel", "error"}
	args = append(args, streamInputArgs(src.UA)...)
	args = append(args, "-print_format", "json", "-show_streams", "-show_programs", "-show_format", in)
	cmd := exec.CommandContext(ctx, c.FFprobe, args...)
	cmd.Env = streamEnv(proxy)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if why := lastLine(stderr.String()); why != "" {
			return nil, fmt.Errorf("%w: %s", err, why)
		}
		return nil, err
	}
	var probe ffProbeOut
	if err := json.Unmarshal(out, &probe); err != nil {
		return nil, err
	}
	mi := pickStreams(&probe, src.MaxHeight)
	if mi.VideoCodec == "" && len(mi.Audio) == 0 {
		return nil, fmt.Errorf("nothing to play was found at that address")
	}
	return mi, nil
}

// parseProbe summarises ffprobe's JSON. Embedded cover art (an MP3's ID3
// picture, a FLAC's PICTURE block) shows up as a one-frame png/mjpeg "video"
// stream flagged attached_pic; it isn't video, and counting it as such sends a
// plain music file through a full video transcode of a single frame.
func parseProbe(out []byte) (*MediaInfo, error) {
	var probe ffProbeOut
	if err := json.Unmarshal(out, &probe); err != nil {
		return nil, err
	}

	mi := &MediaInfo{}
	defAudio := -1
	for i := range probe.Streams {
		s := &probe.Streams[i]
		switch s.CodecType {
		case "video":
			if mi.VideoCodec == "" && s.Disposition.AttachedPic == 0 {
				mi.VideoCodec = s.CodecName
			}
		case "audio":
			n := len(mi.Audio)
			isDef := s.Disposition.Default == 1
			if defAudio < 0 && isDef {
				defAudio = n
			}
			mi.Audio = append(mi.Audio, AudioTrack{
				Index: n, Codec: s.CodecName, Channels: s.Channels,
				Lang: s.tag("language"), Title: s.tag("title"), Default: isDef,
			})
		}
	}
	if len(mi.Audio) > 0 {
		if defAudio < 0 {
			defAudio = 0
		}
		a := mi.Audio[defAudio]
		mi.AudioIndex, mi.AudioCodec, mi.AudioChans = defAudio, a.Codec, a.Channels
	}
	if d, err := strconv.ParseFloat(probe.Format.Duration, 64); err == nil {
		mi.Duration = d
	}
	return mi, nil
}
