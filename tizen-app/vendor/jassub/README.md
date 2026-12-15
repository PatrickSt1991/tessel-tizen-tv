# JASSUB 1.8.8 (libass in WebAssembly)

Used by `js/ass-render.js` for *Settings → Subtitles → ASS subtitles → Full
typesetting* (issue #241). Nothing here is loaded unless that setting is on.

The files are the `dist/` of the npm package `jassub@1.8.8`
(https://github.com/ThaUnknown/jassub), unchanged, without the asm.js build
for engines that have no WebAssembly:

- `jassub.umd.js`, `jassub-worker.js`: MIT
- `jassub-worker.wasm`, `jassub-worker-modern.wasm` (the SIMD build): libass
  (ISC) with FreeType, HarfBuzz, FriBidi (LGPL-2.1-or-later), Fontconfig,
  Expat, Brotli and zlib
- `default.woff2`: Liberation Sans, the font for lines whose own font is
  missing (SIL OFL 1.1)
- `COPYRIGHT`: every notice and licence, as upstream ships it

`tessel-worker.js` is Tessel's own: it loads `jassub-worker.js` with `fetch()`
and `WebAssembly.instantiateStreaming` replaced by ones that read the `.wasm`
through an XMLHttpRequest, because `fetch()` can't read the files of an
installed TV app.

The source of the `.wasm` files is the repository above at tag `1.8.8`
(`npm run docker:build` rebuilds them).
