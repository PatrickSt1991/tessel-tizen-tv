# Tessel Transcode Server

A tiny self-hosted companion for the [Tessel TV app](../). It runs on a small
always-on box (e.g. an AM6b+), reads your media from an **SMB share**, and
**transcodes only what the TV can't decode** — DTS / TrueHD audio, or an
unsupported video codec — into a TV-friendly **HLS** stream. Files the TV can
already play are remuxed untouched (near-zero CPU).

The TV keeps browsing the share exactly as before; the only thing that changes
is *where the bytes come from* when you press play.

## Why it exists

Samsung Tizen TVs can't decode DTS or TrueHD in-app (a hardware/licensing wall —
even Plex plays those files silent). This box does the decode the TV can't, and
hands the TV an HLS URL it *can* play.

## Run it

You need Docker on the box. The image bundles ffmpeg — nothing else to install,
nothing to clone or build.

**One-liner:**

```bash
docker run -d --name tessel-transcode --restart unless-stopped \
  -p 8200:8200 -v "$PWD/tessel-data:/data" --device /dev/dri \
  ghcr.io/patrickst1991/tessel-transcode:latest
```

**Or with Compose** (grab `docker-compose.yml` from this folder):

```bash
docker compose up -d
```

(`--device /dev/dri` exposes the hardware encoder; it's harmless if the box
doesn't have one — the server falls back to software.)

Then open **`http://<box-ip>:8200`** in any browser and fill in your SMB share
(host, share name, username/password — or toggle Guest). Use **Test connection**
and **Browse share** to confirm it can see your files.

Media on more than one NAS or server? Pick **+ Add another share** in the
*Share to edit* list and fill that one in the same way. A paired TV copies every
share, and plays each file through the box from the share it came from (Tessel
1.10.0 or later; older TV apps only use the first share).

## Run it natively (Windows / macOS / no-Docker Linux)

Docker is the recommended path on a server / NAS / Proxmox box that's going to
stay up. For Windows and macOS — or any machine where installing Docker is more
effort than the transcoder itself — there are static binaries you can run
straight, no container. They're built from the same Go source as the image and
go through the same encoder auto-detection at startup.

**1. Grab the binary** for your platform from the
[Releases page](https://github.com/PatrickSt1991/tessel-tizen-tv/releases),
under the latest `transcode-v*` tag:

| OS | Asset | Bundled ffmpeg? |
|---|---|---|
| Windows x64 | `tessel-transcode-windows-amd64.zip` | ✅ included (BtbN GPL build) |
| Linux x64 | `tessel-transcode-linux-amd64.zip` | ✅ included (BtbN GPL build) |
| Linux ARM64 (Raspberry Pi 4/5, generic ARM) | `tessel-transcode-linux-arm64.zip` | ✅ included |
| macOS Apple Silicon | `tessel-transcode-darwin-arm64.zip` | ❌ run `brew install ffmpeg` |
| macOS Intel | `tessel-transcode-darwin-amd64.zip` | ❌ run `brew install ffmpeg` |

Unzip anywhere. On Windows + Linux that gets you `tessel-transcode(.exe)` plus
`ffmpeg(.exe)` and `ffprobe(.exe)` in the same folder — the server picks them
up automatically (the binary prepends its own directory to `PATH` at
startup), so there's nothing to install. On macOS, `brew install ffmpeg` once
and it's permanently on `PATH`.

**2. Run it.** It listens on `:8200` on all interfaces, so it's reachable
from the TV out of the box. You only need to point it at a writable data
directory (where the config + pairing token live):

```bash
# Linux / macOS
DATA_DIR=./tessel-data ./tessel-transcode

# Windows (cmd.exe / PowerShell)
set DATA_DIR=%CD%\tessel-data
tessel-transcode.exe
```

**Upgrading from VLC TV Transcode Server?** The binary is now called
`tessel-transcode`, but keep `DATA_DIR` pointing at your existing folder (e.g.
`./vlc-data`) — that's where your share settings and pairing token live, so the
TV stays paired.

If you'd rather use a different port, set `PORT=8201` (etc.) in the same
env. The default `/data` is fine inside Docker but won't exist on a native
install — `./tessel-data` next to the binary is the easiest choice.

On first start, the binary prints something like:

```
ffmpeg=/usr/bin/ffmpeg encoder=h264_qsv (qsv)
listening on :8200
```

If it instead exits with `ffmpeg not found — install ffmpeg`, your `ffmpeg`
isn't on `PATH`. Either install it (see the table above) or put `ffmpeg(.exe)`
and `ffprobe(.exe)` in the same folder as `tessel-transcode(.exe)`.

Then open `http://<this-machine's-LAN-IP>:8200` and continue with [Pair with the
TV](#pair-with-the-tv) below.

### Why native sometimes beats Docker

For Windows users specifically, the native binary unlocks GPU encoding that
Docker can't reach:

| GPU | Docker on Windows | Native Windows |
|---|---|---|
| Intel iGPU (QuickSync) | ❌ no path — `--device /dev/dri` doesn't exist on WSL2 | ✅ `h264_qsv` auto-detected |
| NVIDIA | ⚠️ works with Docker Desktop + NVIDIA Container Toolkit + `--gpus all` (fiddly) | ✅ `h264_nvenc` auto-detected |
| AMD | ❌ no path | ✅ `h264_amf` auto-detected |
| None / unsupported | software (`libx264`), slow | software (`libx264`), slow |

On macOS, native always wins — Docker Desktop on macOS runs a Linux VM with no
GPU passthrough, so the container is forced into software encoding; the native
binary uses `h264_videotoolbox` via macOS's hardware encoder.

## Run it on an Android phone

No box at all? An Android phone (or tablet) can be the server. The
`tessel-transcode-android-arm64.apk` on the
[Releases page](https://github.com/PatrickSt1991/tessel-tizen-tv/releases)
is this same server with ffmpeg built in, wrapped in a small app. It isn't on
the Play Store: sideload it (open the APK on the phone and allow installing
from your browser or file manager when Android asks).

1. Open **Tessel Transcode**. The server starts right away and shows the
   address the TV should use, e.g. `http://192.168.1.42:8200`.
2. Allow notifications, and tap **Allow running in the background** if the
   button shows. Without that, Android's battery saver stops the server once
   the screen goes off.
3. Fill in your SMB share in the setup page shown below the status; it is the
   same page a browser shows on port 8200.
4. On the TV, continue with [Pair with the TV](#pair-with-the-tv).

Turn on **Start when the phone boots** if the phone is a dedicated box.

Things to know:

- **Keep it on the charger and on the same Wi-Fi as the TV.** A notification
  with a **Stop** button stays up while the server runs.
- **Audio-only jobs are easy** (DTS / TrueHD to AAC or AC-3 with the video
  copied), which is most of what the TV needs. A real video re-encode uses the
  phone's hardware encoder (`h264_mediacodec`) when it accepts the job and
  software x264 otherwise; long 4K encodes make a phone warm and it may slow
  itself down.
- **The address can change.** Phones get their IP from the router; when it
  changes, the TV loses the server. Give the phone a fixed address (DHCP
  reservation) in your router, or run **Find server on my network** on the
  TV again.
- 64-bit ARM only (`arm64-v8a`), Android 8 or newer.

## Pair with the TV

Fill in your SMB share on this page first (host, share, credentials — **Test
connection** to confirm). Then, on the TV:

**Settings → Transcode server → Find server on my network**

That's the whole flow. The TV sweeps its own subnet, finds this box, stores the
pairing, and settles the share settings between the two of you — whichever end
already knows them tells the other:

| Situation | What happens |
|---|---|
| This box has a share configured | The TV copies it down (needs **Let a paired TV copy these settings**, on by default, and the pairing window open — see below) |
| This box is fresh, the TV already had SMB working | The TV sends its settings up here |
| Neither has one | Fill the share in on either end; **Send my share settings to the server** on the TV pushes it up later |

So if your TV already browses your NAS, you can skip this page entirely: install
the box, press *Find server on my network*, done. There is no code to read off
one screen and into another, and nothing leaves your LAN.

From then on the TV browses your share exactly as before; the only change is
that pressing play streams through this box, transcoded as needed. If the server
is ever unpaired or offline the TV falls back to playing directly.

> Because the TV copies the share settings from here, both ends point at the
> **same share** automatically — which is what makes the relative paths line up.
> If you turn credential copying off, make sure they match by hand.

### If the scan finds nothing

The sweep only covers the TV's own subnet, and only when that subnet is /22 or
narrower (a wider one would mean thousands of probes). It also needs the TV and
this box to be able to reach each other — guest Wi-Fi and AP/client isolation
routinely block that.

Two fallbacks, in order of preference:

1. **Enter the address by hand.** On the TV, type this box's address into
   **Settings → Transcode server → Server address** (the Status card above shows
   it) and press **Connect to this address**. Same result as the scan, no
   discovery needed — this also covers the case where the box is on a different
   subnet but still routable.
2. **Pair with a code.** The original method, under *Pair with a code instead*
   on this page. It relays through Tessel's send relay and ntfy.sh, so both ends need working internet,
   and the order matters: enter the TV's code here and press **Pair** *before*
   pressing **Pair with a code** on the TV.

### The pairing window

The share **password** is the one genuinely sensitive thing this box holds, so
it isn't simply on offer to anything that asks. `/api/adopt` only answers during
a ten-minute window, which opens when:

- the box starts,
- you save the share on this page, or
- you press **Allow pairing for 10 minutes**.

Every legitimate flow happens inside one of those — you pair the TV minutes
after installing the box or setting the share up. Outside the window the
password isn't handed out at all, token or no token. If a TV pairs late, the
setup page tells you the window is closed; press the button and use **Settings →
Transcode server → Get share settings from the server** on the TV.

Already-paired TVs are unaffected: they stored the settings when they paired and
never ask again.

> Why a window rather than "only the first TV to pair gets in"? Because the
> setup page needs the pairing token for every write it makes — including the
> button that would let a second device in. Locking the token to one device
> bricks the page and leaves no way back except editing `config.json` by hand. A
> window has no such dead end.

### What's exposed on your LAN

Worth being explicit, because the scan-based flow makes it visible: **this box
treats your LAN as trusted.**

Every `/api` endpoint except `/api/hello` and `/api/status` requires the pairing
token — but `/api/status` is exactly where a TV reads that token from, so
anything on your network can read it too. The token check stops accidents
(another tool poking a URL it found, a stray script, a forgotten browser tab),
not a determined device on your network. That is why the password sits behind
the window as well as behind the token, and why you can switch credential
copying off entirely.

Being able to *play* your own media over your own LAN is the risk the token
covers, and that's the posture the box has always had. Nothing here is reachable
from outside your network unless you deliberately forward the port — don't.

## Verify transcoding (before the TV is involved)

The setup page shows a ready-made **Test transcoding** link (it includes the
token). Open it in VLC on a laptop, swapping in a real file path:

```
http://<box-ip>:8200/play?path=/Movies/SomeMovie.mkv&token=<token>
```

The server probes the file, decides remux-vs-transcode, starts ffmpeg, and
serves the live HLS manifest. A DTS/TrueHD file should now play **with sound**.

## How it decides

| Source | Treatment |
|---|---|
| Video + audio both TV-friendly | **Remux only** (copy/copy) |
| Only audio is DTS/TrueHD | Copy video, transcode audio → AC3 (5.1) / AAC (stereo) |
| Video codec unsupported | Hardware-transcode video → H.264, fix audio |
| Multichannel audio, surround on | Copy video, transcode audio → E-AC-3 / AC-3 5.1 |

## Smart routing: skip the server when it wouldn't do anything

Without it, a paired TV plays **every** share file through this box (and every
USB file, with the USB setting below on) — including
the ones it would only remux. That works, but the HLS stream it produces carries
one audio track and no subtitle streams, and seeks in HLS segments rather than
in the file. A film with English and Dutch audio keeps the choice (see
[Audio tracks](#audio-tracks) below), but changing it opens the file again.

Turn on **Settings → Transcode server → Smart routing** on the TV and it asks
first. Before each file it calls `/api/probe` — with the same `path=` or `src=`
it would hand `/play` — which runs the same
decision as `/play` (the table above, with your surround setting applied)
without starting ffmpeg:

```
GET /api/probe?path=/Movies/SomeMovie.mkv&token=<token>
{"direct":true,"reason":"remux only — both streams TV-compatible","video":"h264","audio":"aac","audioChannels":2}
```

`"direct": true` — a pure remux — means the TV plays the original itself,
exactly like an unpaired TV, with all its tracks: a share file straight from the
share, a USB file straight off the drive. Anything else goes
through the box as before. The probe result is cached here for 10 minutes, so
when the answer is "through the server" `/play` doesn't run ffprobe again.

It is off by default, and it can only ever fall back to the server route: a
probe that fails or times out, a server too old to have `/api/probe`, or a
direct open that doesn't start playing all end up here. A file whose direct
open failed is remembered on the TV and goes through the server from then on.

## Audio tracks

The stream carries one audio track: the file's default track, or its first
when none is flagged. `/api/probe` lists all of them, and `/play` takes
`audio=N` to play another, N being the `index` from that list:

```
GET /api/probe?path=/Movies/SomeMovie.mkv&token=<token>
{"direct":false, ..., "audioIndex":0,
 "audioTracks":[{"index":0,"codec":"dts","channels":6,"lang":"ita","title":"","default":false},
                {"index":1,"codec":"dts","channels":6,"lang":"eng","title":"","default":false}]}

GET /play?path=/Movies/SomeMovie.mkv&audio=1&token=<token>
```

The TV (app 1.56.0 and later) picks the track in its preferred audio language
before it opens the file, and shows the list in the Tracks menu. Picking
another track there opens the file again with that track, as a new stream.
The decision in the table above is made for the track that plays, so a file
whose commentary is AAC and whose main track is DTS only re-encodes the latter.

## Surround sound (5.1 to a soundbar)

A 5.1 FLAC, AAC or PCM track plays on the TV and still arrives at the soundbar
as **stereo**. That isn't the TV app downmixing — it's the link. HDMI-ARC and
optical carry either LPCM or an IEC 61937-framed bitstream, and only Dolby
Digital and Dolby Digital Plus have that framing. Everything else the TV decodes
itself, and plain ARC can only carry two channels of the resulting LPCM. FLAC in
particular has no bitstream form at all, on any device — an external player that
"sends FLAC 5.1 to the soundbar" is really decoding it and sending multichannel
LPCM over a link that can carry it.

Nothing in a Tizen app can change that: AVPlay has no channel-layout or
passthrough control. What *can* change it is re-encoding upstream, here, into a
format the TV will pass straight through.

Set it on the TV, under **Settings → Transcode server → Surround sound** — the
setting lives on this box but you change it from the sofa, which is where you
are when you notice the soundbar is doing stereo. This page shows the current
value under *Playback*.

| Setting | What happens |
|---|---|
| **Off** (default) | Only audio the TV can't decode is touched. 5.1 FLAC/AAC still reaches the soundbar as stereo. |
| **Dolby Digital Plus 5.1** | Any multichannel track that isn't already AC-3/E-AC-3 is re-encoded to E-AC-3 at 768 kbps. Best quality; needs a DD+ capable soundbar. |
| **Dolby Digital 5.1** | Same, targeting AC-3 at 640 kbps. Use this if your receiver won't take DD+. |

Tracks that are *already* AC-3 or E-AC-3 are copied untouched either way, and
stereo sources are never re-encoded just because the setting is on.

Two things worth knowing:

- This is a lossy re-encode. A lossless FLAC 5.1 track becomes Dolby 5.1 — you
  keep the channels, not the bit-exactness. There is no route that keeps both;
  the TV cannot pass lossless multichannel to a soundbar.
- Set your TV's **Sound → Expert Settings → Digital Output Audio Format** to
  *Pass-through* (or Auto), or it will decode the Dolby stream and downmix it
  again on the way out.

## USB and internal-storage files

Files on a USB stick are physically at the TV, so this box can't read them the
way it reads the share — which is why they used to miss out on both the
surround handling and the unsupported-codec handling.

Turn on **Settings → Transcode server → Play USB files through the server** on
the TV and the direction reverses for those files: the TV app's background
service opens a small read-only listener on your LAN, and hands this box a URL
pointing at it. The box fetches, transcodes, and streams HLS back exactly as it
does for share files.

The TV asks this box for permission as part of that switch, so there's nothing to
do here — the *Allow the TV to send USB / internal files* toggle on this page is
how you **revoke** it. It's off until a TV turns it on. The TV's listener is
armed only while the app is running, only serves paths under the drives
`tizen.filesystem` itself reported, and requires a random per-TV key that the
box receives in the URL. On this side, a `src=` URL is only accepted from a
paired TV, and only when it names a private LAN address — the pairing token
can't be used to make the box fetch from somewhere else.

If either side is off, USB files simply play the way they always did.

## WebDAV servers

A WebDAV server the TV has in **Settings → WebDAV server** (Nextcloud, a NAS's
WebDAV server, a cloud drive) gets the same treatment as a share: when a box is
paired, the TV plays those files through it, and with smart routing on, only
the files the box would do more than remux.

This box keeps no WebDAV settings of its own. Right before it plays or probes a
file there, the TV posts the server's address and credentials to `/api/dav`
(pairing token required), and names the file by that server's id:

```
GET /play?dav=<id>&path=/Films/SomeMovie.mkv&token=<token>
GET /api/probe?dav=<id>&path=/Films/SomeMovie.mkv&token=<token>
```

What the TV registers lives in memory for this run only — nothing is written
to disk, and the TV registers again after the box restarts. The box fetches the
file itself over HTTP(S) with Range requests, answering a Basic or Digest
challenge the way the TV does, and accepting a self-signed certificate only
when that server's toggle on the TV says so. An address that points at this
box itself is refused: the TV has to be able to reach the same server to
browse it. Needs the TV app 1.27.0 or later and a box reporting API 4 on
`/api/hello`; an older box plays nothing from WebDAV and the TV streams those
files off its own background service instead.

## Streams from the web

Some HLS streams (`.m3u8` addresses) are refused by the TV's own player. The
case this was built for: a 2019 Samsung set turns down a stream that is HEVC
in fragmented MP4, even at its lowest quality (issue #255). The server can
read such a stream and hand the TV the same video and audio as MPEG-TS,
which the TV's player takes. Nothing is re-encoded, so a 2160p stream stays
2160p and it costs next to no CPU.

There is nothing to set up. When the TV's player refuses an HLS stream from
the web and a server is paired, Tessel asks the server for it
(`/play?stream=<address>`, from server API 6). The way that worked is
remembered per host, so the next channel from the same source starts there.

What the server does with a stream:

- It picks the best quality (the TV can ask for a limit) and the audio
  tracks that belong to it. The audio menu on the TV lists those tracks.
- A broadcast gets a playlist that slides along: 40 seconds on disk, old
  segments deleted, for as long as the TV keeps asking.
- If ffmpeg loses the source it is started again where the playlist left
  off. Three starts in a row that fail within 20 seconds, or a source that
  turns out to have ended, close the stream, and the TV stops cleanly.
- As a last resort the TV can ask for the video re-encoded to H.264
  (`v=h264`, 1080p at most). That is heavy, and only tried when the copy and
  the TV's browser engine both failed.

The stream is fetched by the server, not by the TV. A stream that only
answers in one country has to be reachable from where the server is.

**Where the server may connect to.** A paired TV can name any address here,
and the playlist behind it names more. So ffmpeg does not connect by itself:
it goes through a small proxy inside the server that checks every connection
at the moment it is made. Refused are the machine the server runs on
(loopback), link-local addresses and multicast. Your LAN is allowed, so a
tuner or a media server on it works as a source. ffmpeg is also limited to
http and https: a playlist cannot make it read a file.

**On an Android phone** the bundled ffmpeg is built without TLS, so it
cannot read `https://` itself. The server notices that at startup and reads
https for it: ffmpeg is handed plain `http://` addresses that only reach the
proxy on the same machine, the proxy fetches them over https (checking the
certificate), and rewrites the `https://` addresses inside playlists and
redirects on their way back. Everything on the network stays https. Setting
`TESSEL_PROXY_TLS=1` asks for the same with any ffmpeg.

## Hardware acceleration

The encoder is **auto-detected at startup** — it picks the fastest H.264 encoder
ffmpeg reports and falls back to software (`libx264`). Detection order:
`rkmpp → vaapi → nvenc → qsv → v4l2m2m → libx264`, with `videotoolbox` on
macOS and `mediacodec` in the Android app.

- **Intel / AMD (VAAPI):** works out of the box if `/dev/dri` is passed in
  (it is, in the compose file).
- **Nvidia / Jetson (NVENC):** needs the NVIDIA container runtime + drivers.
- **Rockchip (rkmpp):** stock Debian ffmpeg has no rkmpp; the server falls back
  to V4L2/software. Swap in an rkmpp-enabled ffmpeg build to enable it.
- Force a specific encoder by setting `"encoder": "libx264"` in
  `data/config.json` if auto-pick misbehaves.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8200` | HTTP port |
| `DATA_DIR` | `/data` | where `config.json` is persisted |
| `WORK_DIR` | `/tmp/tessel-transcode` | scratch for HLS segments |
| `FFMPEG`, `FFPROBE` | found on `PATH` | full path to ffmpeg / ffprobe, when they aren't on `PATH` under those names |
| `TESSEL_NAME` | the host name | name the TV shows for this server |

## Known limitations (Phase 1)

- **Seeking** works within the already-transcoded range; jumping far ahead waits
  for the encode to reach that point (seek-restart is a planned improvement).
- **Subtitles** are not muxed into the HLS stream yet (the TV app handles subs
  separately).
- One active stream per file; the box transcodes in real time, so a weak CPU may
  not keep up with software encoding of heavy 4K video.
- Surround targets 5.1. A 7.1 source is folded down to 5.1 (both AC-3 and E-AC-3
  encoders top out there), and lossless formats stay lossy after the re-encode.
- USB relay needs the TV app to be open — it's the app's background service that
  serves the file, so the box can't pull from a TV sitting in standby.

## Licence

The transcode server is part of Tessel: GNU General Public License, version 3
or later, with the additional terms in [NOTICE](../NOTICE). The text is in
[LICENSE](../LICENSE); both files are in every zip. A version that is based on
it says so, has a name of its own and runs its own send relay.

The ffmpeg and ffprobe in the Windows and Linux zips are BtbN's GPL builds;
their licence text is `FFMPEG_LICENSE.txt` in the zip. The Docker image uses
Debian's ffmpeg package.
