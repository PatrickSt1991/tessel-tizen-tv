# HLS.js 1.7.5

Used by `js/hls-fallback.js` and `js/player.js` to play an HLS stream through
the TV's browser engine (Media Source Extensions) when the TV's own player
refuses it (issue #255). Nothing here is loaded until that happens.

Tessel itself is under the GNU GPL, version 3 or later (see `LICENSE` and
`NOTICE` at the top of the repository). The files in this folder are
third-party work under their own licence, shipped unmodified.

| File | What it is | Licence |
| --- | --- | --- |
| `hls.min.js` | `dist/hls.min.js` from the npm package `hls.js` 1.7.5 | Apache-2.0 |
| `LICENSE` | the copyright notices of HLS.js, as the package ships them | |
| `Apache-2.0.txt` | the text of the Apache License, Version 2.0 | |

Source: https://github.com/video-dev/hls.js, tag `v1.7.5`.

To update: take `dist/hls.min.js` and `LICENSE` from the new package, and
change the version here, in `NOTICE` and in `tests/tizen-app/hls-fallback.test.js`
(which holds the SHA-256 of `hls.min.js`).
