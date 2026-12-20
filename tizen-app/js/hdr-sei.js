/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* hdr-sei.js — what the first HEVC frame says about dynamic range.
 *
 * A container header only carries part of the story (issue #200): HDR10+
 * lives in the frames, and a file muxed without a Colour element (MKV) or
 * colr box (MP4) declares nothing at all, so an HDR10+ film read as SDR.
 * The frames themselves always say: every HDR10+ picture carries its
 * dynamic metadata as an SEI message, and HDR10 keyframes carry the
 * mastering display and light level ones.
 *
 * scan() reads the SEI messages in front of the first slice:
 *   4    user data registered by ITU-T T.35, with Samsung's HDR10+ header
 *   137  mastering display colour volume      → HDR10
 *   144  content light level                  → HDR10
 *   147  alternative transfer characteristics → HLG when it names 18
 *
 * ES5 on purpose, like the rest of the app. */

var HdrSei = (function () {
    'use strict';

    var NAL_PREFIX_SEI = 39;
    var MAX_NALS = 32;                // SEI comes before the slices; stop looking after this many units

    var SEI_T35             = 4;
    var SEI_MASTERING       = 137;
    var SEI_LIGHT_LEVEL     = 144;
    var SEI_ALT_TRANSFER    = 147;
    var TRANSFER_HLG        = 18;
    /* country United States, provider Samsung, provider-oriented code 1,
     * application identifier 4: SMPTE ST 2094-40, which is HDR10+. */
    var T35_HDR10_PLUS = [0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04];

    /* Copy bytes[off, end) without the emulation prevention bytes an
     * encoder inserts (00 00 03 → 00 00). */
    function unescape(bytes, off, end) {
        var out = [], zeros = 0;
        for (var i = off; i < end; i++) {
            var b = bytes[i];
            if (zeros >= 2 && b === 3) { zeros = 0; continue; }
            zeros = b === 0 ? zeros + 1 : 0;
            out.push(b);
        }
        return out;
    }

    /* Note what one SEI NAL unit's messages say in found. */
    function readSei(bytes, off, end, found) {
        var p = unescape(bytes, off + 2, end), i = 0;   // 2-byte NAL unit header
        // The last byte is the RBSP trailing bits, never a message.
        while (i + 2 < p.length) {
            var type = 0, size = 0;
            while (i < p.length && p[i] === 0xFF) { type += 255; i++; }
            type += p[i++] || 0;
            while (i < p.length && p[i] === 0xFF) { size += 255; i++; }
            size += p[i++] || 0;
            if (i + size > p.length) return;
            if (type === SEI_MASTERING || type === SEI_LIGHT_LEVEL) found.hdr10 = true;
            else if (type === SEI_ALT_TRANSFER && size >= 1 && p[i] === TRANSFER_HLG) found.hlg = true;
            else if (type === SEI_T35 && size >= T35_HDR10_PLUS.length) {
                var match = true;
                for (var k = 0; k < T35_HDR10_PLUS.length; k++)
                    if (p[i + k] !== T35_HDR10_PLUS[k]) { match = false; break; }
                if (match) found.hdr10plus = true;
            }
            i += size;
        }
    }

    /* The dynamic range the SEI messages at the start of a frame declare:
     * 'HDR10+', 'HLG', 'HDR10', or '' when they say nothing.  bytes is the
     * start of one HEVC sample as MKV and MP4 store it, each NAL unit
     * behind a big-endian length of nalLengthSize bytes (4 unless the
     * hvcC says otherwise); it may be cut short. */
    function scan(bytes, nalLengthSize) {
        var n = nalLengthSize >= 1 && nalLengthSize <= 4 ? nalLengthSize : 4;
        var found = { hdr10plus: false, hdr10: false, hlg: false };
        var off = 0, len = bytes ? bytes.length : 0;
        for (var count = 0; count < MAX_NALS && off + n + 2 <= len; count++) {
            var size = 0;
            for (var b = 0; b < n; b++) size = size * 256 + bytes[off + b];
            off += n;
            if (size < 2) break;
            var end = off + size;
            if (end > len) break;                       // the slice the window cut off
            if (((bytes[off] >> 1) & 0x3F) === NAL_PREFIX_SEI) readSei(bytes, off, end, found);
            off = end;
        }
        return found.hdr10plus ? 'HDR10+' : found.hlg ? 'HLG' : found.hdr10 ? 'HDR10' : '';
    }

    /* Combine what the container header declares ({ kind, profile } or
     * null) with what scan() found in the first frame.  The frame wins
     * where it says more: HDR10+ over anything, and HDR10 or HLG over a
     * header that declared nothing.  Dolby Vision stays Dolby Vision, but
     * such a file can carry HDR10+ as well, and a TV without Dolby Vision
     * then plays that instead of plain HDR10: base says so (issue #200). */
    function refine(header, frameKind) {
        if (!header || !frameKind) return header;
        if (header.kind === 'DV')
            return frameKind === 'HDR10+' && header.profile !== 5
                ? { kind: 'DV', profile: header.profile, base: 'HDR10+' } : header;
        if (frameKind === 'HDR10+' || header.kind === 'SDR') return { kind: frameKind, profile: 0 };
        return header;
    }

    /* The short tag for the playback overlay, next to the title: what the
     * TV is showing.  '' for SDR; a Dolby Vision file plays as its HDR10
     * layer here, or as HDR10+ when it carries that too, and profile 5
     * has neither. */
    function badge(hdr) {
        if (!hdr || hdr.kind === 'SDR') return '';
        if (hdr.kind === 'DV') return hdr.profile === 5 ? '' : (hdr.base || 'HDR10');
        return hdr.kind;
    }

    return { scan: scan, refine: refine, badge: badge };
})();

// Ignored by the Tizen/browser build; lets Node tests require these helpers.
if (typeof module !== 'undefined' && module.exports) module.exports = HdrSei;
