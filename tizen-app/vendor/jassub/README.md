# JASSUB 1.8.8 (libass in WebAssembly)

Used by `js/ass-render.js` for *Settings → Subtitles → ASS subtitles → Full
typesetting* (issue #241). Nothing here is loaded unless that setting is on.

Tessel itself is under the GNU GPL, version 3 or later (see `LICENSE` and
`NOTICE` at the top of the repository). The files in this folder are third-party work
under their own licences, shipped unmodified. Tessel's code does not link
with them: it starts the worker and exchanges messages with it.

## What is here

| File | What it is | Licence |
| --- | --- | --- |
| `jassub.umd.js`, `jassub-worker.js` | JASSUB's JavaScript | MIT |
| `jassub-worker.wasm`, `jassub-worker-modern.wasm` (the SIMD build) | libass and the libraries it is built with, see below | several, see below |
| `default.woff2` | Liberation Sans 2.00.5, the font for lines whose own font is missing | SIL OFL 1.1, text in `OFL.txt` |
| `cjk.woff2` | Noto Sans JP 2.004 Regular, cut down to Latin, kana, kanji and CJK punctuation; the fallback font instead of Liberation Sans when a script has Japanese text (issue #241). Not taken from the JASSUB package, see below | SIL OFL 1.1, text in `OFL-NotoSansJP.txt` |
| `COPYRIGHT` | every copyright notice and licence text of the `.wasm` files, as upstream ships it | |
| `tessel-worker.js` | Tessel's own, see below | GPL-3.0-or-later |

The `.wasm` files are built from:

| Library | Licence |
| --- | --- |
| libass | ISC |
| FriBidi | LGPL-2.1-or-later |
| FreeType | FreeType License (FTL) |
| HarfBuzz | MIT (old style) |
| Fontconfig | MIT-style (NTP) |
| Expat | MIT |
| Brotli | MIT |
| zlib and parts of the above | Zlib, BSL-1.0, public domain |

Portions of this software are copyright © The FreeType Project
(www.freetype.org). All rights reserved.

## FriBidi and the LGPL

The `.wasm` files contain GNU FriBidi, which is covered by the GNU Lesser
General Public License, version 2.1 or later. Its text is in `COPYRIGHT`.
You may replace FriBidi, or all of libass, with a version of your own: build
JASSUB from its source and put your `jassub-worker.wasm` and
`jassub-worker-modern.wasm` in place of the ones here (in the unpacked
`.wgt`, under `vendor/jassub/`). Nothing in Tessel checks these files.

## Source

The complete source of these files, build scripts included, is attached to
every Tessel release that contains them as `jassub-1.8.8-source.tar.xz`
(https://github.com/PatrickSt1991/tessel-tizen-tv/releases), and kept at
https://github.com/PatrickSt1991/tessel-tizen-tv/releases/tag/sources-jassub-1.8.8.
`TESSEL-SOURCE.txt` inside it lists the commits below.

The files are the `dist/` of the npm package `jassub@1.8.8`, without the
asm.js build for engines that have no WebAssembly. Upstream is
https://github.com/ThaUnknown/jassub at tag `1.8.8` (`npm run docker:build`
rebuilds the `.wasm` files). That tag pins the libraries as git submodules:

| Library | Repository | Commit |
| --- | --- | --- |
| libass | https://github.com/libass/libass | `695509365f15` |
| FriBidi | https://github.com/fribidi/fribidi | `247fddc3599e` |
| FreeType | https://gitlab.freedesktop.org/freetype/freetype | `801cd842e27c` |
| HarfBuzz | https://github.com/harfbuzz/harfbuzz | `afcae83a0648` |
| Fontconfig | https://gitlab.freedesktop.org/fontconfig/fontconfig | `d37f97223a47` |
| Expat | https://github.com/libexpat/libexpat | `27d5b8ba1771` |
| Brotli | https://github.com/google/brotli | `e61745a6b7ad` |

SHA-256 of the files as taken from the package:

```
ec8f992cfc9b69a435f8cd0fb7a060745184c5dfc5aac68ae3807cb7532c875d  jassub.umd.js
0fb9a83f96fc39426e733a94f3e7fe4e37099324c08328450ba032b653e85707  jassub-worker.js
b6e9d3b1a6318ecfb9728c03a763b1e60796ca59d454820913deec62eebb8927  jassub-worker.wasm
465401b1b406e4f010dd2494a9cee47d78a1725b8adc3f381437fd32f0c1e9c2  jassub-worker-modern.wasm
886929903707c5bb28b07cd2eed69921b3d5ef5c49c73a0dd1e187ebf6546a4c  default.woff2
420f27cc7703563bb12842b10244f4a4951dc8bbcc5456050e696db96533edfb  COPYRIGHT
```

## cjk.woff2

Made from `Sans/SubsetOTF/JP/NotoSansJP-Regular.otf` of
https://github.com/notofonts/noto-cjk (SHA-256
`dff723ba59d57d136764a04b9b2d03205544f7cd785a711442d6d2d085ac5073`) with
fontTools 4.69.1:

```
pyftsubset NotoSansJP-Regular.otf --layout-features='*' --flavor=woff2 \
  --output-file=cjk.woff2 --unicodes='U+0020-007E,U+00A0-00FF,U+0100-017F,
  U+2000-206F,U+2190-21FF,U+2460-24FF,U+25A0-25FF,U+2600-26FF,U+3000-303F,
  U+3040-309F,U+30A0-30FF,U+31F0-31FF,U+3200-32FF,U+3300-33FF,U+3400-4DBF,
  U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF'
```

```
522c9e4469cf61876807a6eab9e32fe40665df1e84f76f0ef5b4de0126990967  cjk.woff2
```

## tessel-worker.js

Tessel's own: it loads `jassub-worker.js` with `fetch()` and
`WebAssembly.instantiateStreaming` replaced by ones that read the `.wasm`
through an XMLHttpRequest, because `fetch()` can't read the files of an
installed TV app.
