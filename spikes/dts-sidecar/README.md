# Spike for #189: DTS audio without the transcode server (AVPlay + FFmpeg WASM, plain JavaScript)

Proof of concept, **not wired into the app**. Nothing in `tizen-app/` changes.

It answers the goal of #189 (play files with DTS audio on the TV without the transcode server) with a different
route than the one the issue explores: no Samsung WASM Player (EMSS), no C++ and no second Emscripten SDK.

```
 USB file ──────────────────────────────► AVPlay (video, as today; HDR untouched)
    │                                          ▲ getCurrentTime() = master clock
    │ byte-range XHR on file://                │
    ▼                                          │
 cut the DTS blocks out of the MKV clusters    │
    ▼                                          │
 FFmpeg WASM core, one worker per ~15-30 s     │
 (DTS core -> AC-3, stereo)                    │
    ▼                                          │
 MSE SourceBuffer (audio/mp4; ac-3) ──► <audio> element, kept on AVPlay's clock
```

## What was tried, on which TV

Samsung TV on Tizen 6.5 (Chromium 85), files on a USB stick:

- a 5 minute H.264 + DTS 2.0 MKV (51 MB),
- a 23 minute UHD HEVC Dolby Vision REMUX with DTS-HD MA 5.1 (8.5 GB, about 50 Mbit/s). Only the DTS core is
  decoded (`-core_only 1`) and the sound is downmixed to AC-3 2.0,
- a 66 second 4K HEVC HDR sample with DTS-HD MA 7.1 and AC-3 tracks (AVPlay played its AC-3 tracks itself, see pitfalls).

## Findings

| Question from #189 | Result |
|---|---|
| Does it keep up in real time (DTS)? | Yes. About 30 s windows of the 50 Mbit/s remux take 12-17 s (1.7-2.5x real time) with AVPlay playing the same file. The small test file converts at 5-7x. Reading the file is the bottleneck, not FFmpeg. TrueHD: not tried. |
| A/V sync | The audio element follows `avplay.getCurrentTime()`. Measured against that clock the sound ended up between roughly 0 and 200 ms late, and the offset differs from start to start; `setOffsetMs()` shifts it. Corrections are hard jumps only, see "Pitfalls". |
| After seek / pause | Implemented (`seek`, `pause`, `resume`, `setTrack`); the picture is held until 5 s of sound is buffered. Exercised against a mock TV and a real MKV in Node, not yet on hardware. |
| HDR | The video never leaves AVPlay, so nothing changes for HDR10. |
| Which audio format gives 5.1 on a soundbar | **Not tested.** The PoC encodes AC-3 stereo (`-ac 2`). `-ac 6` is a one-word change but was not tried, nor ARC / eARC. |
| 2020 TV (Tizen 5.5), standby, app switch, playback speed | **Not tested.** |
| FFmpeg with Samsung's Emscripten 1.39.4.7 | Not applicable: the PoC uses a single-threaded `ffmpeg.wasm`-style core (24 MB) in ordinary Web Workers. |
| Size added to the `.wgt` | The core, about 24 MB, plus about 35 KB of JavaScript. The core is **not** part of this PR. |

## Pitfalls found (all measured on the TV)

- **`prepareAsync` fails when AVPlay can't decode any audio track** (`UNKNOWN_ERROR_EVENT_FROM_PLAYER`), but `play()` afterwards plays the picture normally.
- **A second media element paused AVPlay when AVPlay could decode an audio track itself.** With a file that also carried an AC-3 track, starting an `<audio>` element paused AVPlay about 100 ms later (probably because AVPlay had its audio decoder open). With a DTS-only file both ran side by side. So the sidecar is only used when `getTotalTrackInfo()` lists no `AUDIO` track; otherwise AVPlay's own sound is used.
- **`file://` XHR with a `Range` header works**, but the TV answers `200` without `Content-Range`. Check the bytes, don't trust the status. Measured on a cold cache: XHR range 28.8 MB/s, `FileStream.readBytes` 5.1 MB/s, `tizen.filesystem.openFile` + `readDataNonBlocking` 5.5 MB/s. Do not use the page cache for such a test (`echo 3 > /proc/sys/vm/drop_caches`).
- **A cold core start takes about 3.4 s, a warm one about 0.3 s.** It looks like V8 reuses the compiled module while another worker still holds it: starts were fast exactly when another core worker was alive. `keeper.js` compiles the module once and stays alive. (Later in a 5 minute run the starts crept back up to about 1.9 s; not understood.)
- **The core cannot be re-entered** after `main()` exits, so each window is a fresh worker.
- **Changing `playbackRate` by 1-3% to chase drift made the sound choppy.** Only hard `currentTime` jumps (when more than 300 ms off) are smooth enough.
- **Number keys need `tizen.tvinputdevice.registerKey('1')`** before they reach the app (Samsung's remote-control guide). Only the arrow keys, Enter and Back arrive without it.
- The audio is interleaved with the video, so the whole file has to be read once. On the remux the reader used 12-16 MB/s next to AVPlay's own reads from the same stick; much higher bitrates will hit the stick's limit.

## What it needs

- a Tizen `File` object for an MKV with cues (USB / local; SMB, WebDAV and HTTP would need an HTTP range reader instead of `makeReader`),
- `core/ffmpeg-core.js` + `core/ffmpeg-core.wasm`: an `ffmpeg.wasm`-style build (`createFFmpegCore({wasmBinary})`, `_main`, `FS`) with the Matroska demuxer, the DTS decoder, the AC-3 encoder and the MP4 muxer. **Not included.** The build script and an LGPL-only configuration are the open licence item from #189.
- `js/worker.js` and `js/keeper.js` next to the page.

```js
DtsSidecar.start({
  file: tizenFile,                       // from tizen.filesystem.resolve(...)
  avplay: webapis.avplay,
  loadWasm: function () { return getArrayBuffer('core/ffmpeg-core.wasm'); }, // a fresh ArrayBuffer every call (it is transferred)
  log: console.log,
  coreOnly: true, channels: 2, bitrate: '192k',
  rect: [40, 210, 640, 360]              // optional: where AVPlay draws; omit if the host app positions it
}).then(function (s) {
  // s.sidecar === false: AVPlay can decode a track itself and plays it; nothing else to do
  // s.pause(); s.resume(); s.seek(+30); s.setTrack(1); s.setOffsetMs(150); s.toggleFull(); s.stop();
  // s.done resolves when playback ends
});
```

## If this goes further

As in #189: only as an automatic fallback for files whose audio AVPlay can't decode, AVPlay stays the default, and the transcode server stays for TVs and files that need real 5.1. Open items before anything lands in `tizen-app/`: the FFmpeg licence and build script, 5.1 / eARC output, subtitles / resume / INFO on this second path, and a seek / pause / app-switch pass on hardware.

The code was written with an AI assistant (Perplexity) and run on a real TV in a separate test app; this folder is a cleaned-up consolidation of that code, checked against a mock TV and a real MKV in Node.
