// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package transcode

import "testing"

func TestParseProbeIgnoresCoverArt(t *testing.T) {
	cases := []struct {
		name, json string
		video      string
	}{
		{"flac with cover art",
			`{"streams":[{"codec_type":"audio","codec_name":"flac","channels":2},` +
				`{"codec_type":"video","codec_name":"png","disposition":{"attached_pic":1}}],"format":{"duration":"120.0"}}`,
			""},
		{"mp3 with cover art first",
			`{"streams":[{"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}},` +
				`{"codec_type":"audio","codec_name":"mp3","channels":2}],"format":{}}`,
			""},
		{"mkv with poster attachment keeps the real video",
			`{"streams":[{"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}},` +
				`{"codec_type":"video","codec_name":"hevc"},{"codec_type":"audio","codec_name":"aac","channels":2}],"format":{}}`,
			"hevc"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			mi, err := parseProbe([]byte(c.json))
			if err != nil {
				t.Fatal(err)
			}
			if mi.VideoCodec != c.video {
				t.Fatalf("VideoCodec = %q, want %q", mi.VideoCodec, c.video)
			}
		})
	}
}

func TestMP3WithCoverArtPlaysDirect(t *testing.T) {
	mi, err := parseProbe([]byte(`{"streams":[{"codec_type":"audio","codec_name":"mp3","channels":2},` +
		`{"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}}],"format":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if p := Decide(mi, SurroundOff); !p.DirectPlayable() {
		t.Fatalf("mp3 with cover art should play direct, got %q", p.Reason)
	}
}

// Two tracks the TV cannot decode, Italian first and English second, with
// neither flagged default: the TV has to be told about both, and the one the
// viewer picks is the one that is mapped and planned for.
const twoAudioJSON = `{"streams":[{"codec_type":"video","codec_name":"h264"},` +
	`{"codec_type":"audio","codec_name":"dts","channels":6,"tags":{"language":"ita","title":"Italiano"}},` +
	`{"codec_type":"subtitle","codec_name":"subrip"},` +
	`{"codec_type":"audio","codec_name":"truehd","channels":8,"tags":{"LANGUAGE":"eng"}},` +
	`{"codec_type":"audio","codec_name":"aac","channels":2,"tags":{"language":"eng","title":"Commentary"}}],"format":{}}`

func TestParseProbeListsEveryAudioTrack(t *testing.T) {
	mi, err := parseProbe([]byte(twoAudioJSON))
	if err != nil {
		t.Fatal(err)
	}
	if len(mi.Audio) != 3 {
		t.Fatalf("got %d audio tracks, want 3", len(mi.Audio))
	}
	want := []AudioTrack{
		{Index: 0, Codec: "dts", Channels: 6, Lang: "ita", Title: "Italiano"},
		{Index: 1, Codec: "truehd", Channels: 8, Lang: "eng"},
		{Index: 2, Codec: "aac", Channels: 2, Lang: "eng", Title: "Commentary"},
	}
	for i, w := range want {
		if mi.Audio[i] != w {
			t.Errorf("track %d = %+v, want %+v", i, mi.Audio[i], w)
		}
	}
	if mi.AudioIndex != 0 || mi.AudioCodec != "dts" || mi.AudioChans != 6 {
		t.Fatalf("default = track %d %s/%d, want track 0 dts/6", mi.AudioIndex, mi.AudioCodec, mi.AudioChans)
	}
}

func TestParseProbePicksTheDefaultTrack(t *testing.T) {
	mi, err := parseProbe([]byte(`{"streams":[{"codec_type":"audio","codec_name":"dts","channels":6},` +
		`{"codec_type":"audio","codec_name":"ac3","channels":6,"disposition":{"default":1}}],"format":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if mi.AudioIndex != 1 || mi.AudioCodec != "ac3" || !mi.Audio[1].Default {
		t.Fatalf("default = track %d %s, want track 1 ac3", mi.AudioIndex, mi.AudioCodec)
	}
}

func TestWithAudioPlansAndMapsThePickedTrack(t *testing.T) {
	mi, err := parseProbe([]byte(twoAudioJSON))
	if err != nil {
		t.Fatal(err)
	}
	mapped := func(m *MediaInfo) (string, Plan) {
		p := Decide(m, SurroundOff)
		args := (&Caps{}).buildArgs("in.mkv", p, "/tmp/x")
		for i, a := range args {
			if a == "-map" && i+1 < len(args) && len(args[i+1]) > 3 && args[i+1][:4] == "0:a:" {
				return args[i+1], p
			}
		}
		return "", p
	}

	if got, p := mapped(mi); got != "0:a:0?" || p.AudioEnc != "ac3" {
		t.Errorf("default: mapped %q enc %q, want 0:a:0? ac3", got, p.AudioEnc)
	}
	if got, p := mapped(mi.WithAudio(1)); got != "0:a:1?" || p.AudioEnc != "ac3" || p.CopyAudio {
		t.Errorf("track 1: mapped %q enc %q copy %v, want 0:a:1? ac3 re-encoded", got, p.AudioEnc, p.CopyAudio)
	}
	// The commentary is AAC: it needs no re-encode, though the default does.
	if got, p := mapped(mi.WithAudio(2)); got != "0:a:2?" || !p.CopyAudio {
		t.Errorf("track 2: mapped %q copy %v, want 0:a:2? copied", got, p.CopyAudio)
	}
	// A track the file does not have plays the default rather than nothing.
	for _, n := range []int{-1, 3, 99} {
		if got := mi.WithAudio(n); got.AudioIndex != 0 {
			t.Errorf("WithAudio(%d) chose track %d, want the default 0", n, got.AudioIndex)
		}
	}
	if mi.AudioIndex != 0 {
		t.Errorf("WithAudio changed the cached probe: default is now %d", mi.AudioIndex)
	}
}
