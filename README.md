# Tessel

A media player for Samsung Tizen TVs. It plays what is on your USB drive, your NAS and your network, with the TV's own remote and the TV's own hardware decoder.

![Home screen](docs/screenshots/home.png)

| | |
|---|---|
| ![A folder on an SMB share](docs/screenshots/share.png) | ![Film info beside the list](docs/screenshots/film-info.png) |
| Browse a share, pin folders, play or shuffle everything below | Posters and details from the files your library manager saved |

<details>
<summary>Settings</summary>

![Settings](docs/screenshots/settings.png)

</details>

## Features

- **Sources:** USB and internal storage, SMB shares, WebDAV servers, DLNA media servers, and any HTTP / HLS / DASH / RTSP / RTMP address
- **Video and music:** whatever the TV decodes (H.264, HEVC, VP9, AAC, MP3, AC3, EAC3), with resume, auto-play of the next file, repeat and shuffle
- **Subtitles:** SRT, VTT, ASS, SAMI and `.txt` files next to the video, and every embedded MP4 / MKV track, with adjustable size, font, colour and position
- **Music plays on while you browse**, with tags and cover art
- **Pictures, text files and playlists:** a photo viewer with slideshow, a text viewer, and M3U / PLS lists including IPTV
- **Film and episode info:** posters and details from JRiver, Kodi, Jellyfin or Emby files next to a video. No library to scan. With your own free TMDB API key (Settings → Browsing), videos without such files are looked up by file name, and a folder on USB or SMB shows the poster of the film or series in it. A film on a DLNA server can take TMDB's picture instead of the server's own, which is often just a frame of the film (Settings → Browsing → Pictures for films on a media server). The TMDB and OpenSubtitles keys can be typed on a phone or PC in the home network instead of with the remote: the TV shows an address and a code, and the key goes straight to the TV
- **Favorites and Recently Played:** the next episode is one step from the home screen
- **Cast a link from your phone:** scan a QR code once, paste a link, it plays
- **INFO:** codec, resolution, HDR type, audio and subtitle tracks of what is playing
- **Network access is yours to limit:** everything, only your own servers (the default), or none
- **[Transcode server](transcode-server/)** for what the TV can't decode (DivX, DTS, TrueHD) and for real 5.1 to a soundbar

Every feature, with the fine print: [docs/FEATURES.md](docs/FEATURES.md).

## Install

1. **Developer Mode** on the TV: Apps → press `1 2 3 4 5` → Developer Mode **ON** → enter your PC's IP → reboot.
2. **Easy:** install [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung/releases/latest), pick the *Tizen Community* channel and choose **Tessel**. It signs and sideloads for you.
3. **Manual:** download `tessel.wgt` from [Releases](https://github.com/PatrickSt1991/tessel-tizen-tv/releases), sign it with your own distributor certificate in Tizen Studio (the release file is not signed), then:

   ```bash
   sdb connect <tv-ip>
   sdb install tessel.wgt
   ```

Tessel needs Tizen 4.0 or later: a 2018 set or newer. Tested on a 2019 RU7020, a 2023 S90C and a 2024 QN90D (Tizen 9.0); nobody has reported on a 2018 set yet.

### Older TVs: Tessel Lite

Sets from 2015–2017 (Tizen 2.3, 2.4, 3.0) can't run Tessel. **Tessel Lite** is a separate small app for them that plays a stream address, typed on the TV or sent from your phone at [tessel.madebypatrick.nl](https://tessel.madebypatrick.nl/). No USB, no servers, no subtitles, English only.

Install `tessel-lite.wgt` from [Releases](https://github.com/PatrickSt1991/tessel-tizen-tv/releases) the manual way above. It sits next to Tessel, not over it. Lite is written from Samsung's documentation and has not been run on a TV that old; if you try it, an [issue](https://github.com/PatrickSt1991/tessel-tizen-tv/issues) with the model and what happened is welcome.

## Docs

- [Features in detail](docs/FEATURES.md)
- [Playback notes](docs/PLAYBACK-NOTES.md): files the TV can't decode, 5.1 that comes out as stereo
- [Transcode server](transcode-server/README.md): Docker or native binaries, pairing, surround
- [Cast from another device](docs/SEND-URL-FROM-DEVICE.md)
- [Files onto the USB stick from your PC](docs/REMOTE.md)
- [Reading the app's log](docs/DEBUG-LOG.md)
- [Why a web app and not native](docs/WHY-WEB-APP.md)

## Building

```bash
bash tizen-app/build.sh      # unsigned .wgt in dist/
```

Every merge to `main` publishes a release named after the `version` in `tizen-app/config.xml`. A pull request that touches `tizen-app/` has to raise that version (feature: minor, fix: patch); the *version-check* workflow blocks the merge until it does.

## Translations

The app follows the TV's language, or *Settings → App language*. Strings live in one flat JSON file per language:

- `tizen-app/i18n/<locale>.json`: the TV app
- `transcode-server/internal/web/static/i18n/<locale>.json`: the transcode server's setup page

`en.json` is the source; keys a translation leaves out show in English. Keep `{0}`, `{1}` … as they are. Fixes are welcome as a pull request, and editing the file on GitHub is enough.

## Support

If Tessel is useful to you, consider a coffee: [ko-fi.com/M4M71JOT9R](https://ko-fi.com/M4M71JOT9R)

## Credits

Built on Samsung's AVPlay API.

## Licence

Tessel is free software under the **GNU General Public License, version 3 or later** ([LICENSE](LICENSE)), with the additional terms in [NOTICE](NOTICE). In short:

- You may use, study, change and share it. If you pass it on, changed or not, it stays under the same licence and the source goes with it.
- A version that is based on Tessel says so: it keeps the notices and shows *Based on Tessel by Patrick, https://github.com/PatrickSt1991/tessel-tizen-tv* where the app shows its version and in its README. That line as it is, with the name Tessel in it: "a player by Patrick" does not stand in for it.
- A changed version that is published has a name and an icon of its own, and runs its own [send relay](send-relay/): the relay and the page at tessel.madebypatrick.nl are for the builds this project publishes.

This holds from Tessel 1.58.2, Tessel Lite 1.1.2 and transcode server 1.12.1 on. The versions before those were published under the MIT License, whose text is kept in [LICENSES/MIT.txt](LICENSES/MIT.txt).

## Third-party work

The optional full ASS typesetting is drawn by [JASSUB](https://github.com/ThaUnknown/jassub) (MIT), which is libass (ISC) compiled to WebAssembly together with FriBidi (LGPL-2.1-or-later), FreeType, HarfBuzz, Fontconfig, Expat and Brotli, and ships the Liberation Sans font (SIL OFL 1.1). For Japanese text in a script it uses Noto Sans JP (SIL OFL 1.1, cut down to Latin, kana and kanji). These files are third-party work under their own licences, in `tizen-app/vendor/jassub/`: the notices, licence texts and how to replace them are in [that folder's README](tizen-app/vendor/jassub/README.md), and their complete source is attached to every release as `jassub-1.8.8-source.tar.xz`.

An HLS stream that the TV's own player refuses is played with [HLS.js](https://github.com/video-dev/hls.js) (Apache-2.0); its notices are in [tizen-app/vendor/hls](tizen-app/vendor/hls).

The optional lookup of posters and details uses the TMDB API with a key you enter yourself. This product uses the TMDB API but is not endorsed or certified by TMDB.

Tessel was called **VLC TV** before version 1.7.0. It is an independent project, not affiliated with or endorsed by VideoLAN, and it doesn't use libVLC. VLC is a trademark of VideoLAN.

The films in the screenshots are [Blender Studio open movies](https://studio.blender.org/films/) (Big Buck Bunny, Elephants Dream, Sintel, Spring); their artwork is © Blender Foundation, used under Creative Commons Attribution.
