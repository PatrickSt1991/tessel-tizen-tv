/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* osd-format.js — what the player's bars say about the file, worked out
 * apart from the page so it can be tested (issue #226).
 *
 * ES5 on purpose, like the rest of the app.
 */
var OsdFormat = (function () {
    'use strict';

    /* "4K", "1080p" or "720p" for a picture of this size; '' below that or
     * when the size is not known.  By width as well as height: a 2.39:1
     * film is 1920×800 and still a 1080p file. */
    function resolution(width, height) {
        var w = Number(width) || 0, h = Number(height) || 0;
        if (w >= 3800 || h >= 2000) return '4K';
        if (w >= 1900 || h >= 1000) return '1080p';
        if (w >= 1260 || h >= 700)  return '720p';
        return '';
    }

    /* How long until the end, in ms of the clock on the wall: at 2× half
     * of what is left of the file.  0 for a stream without a length. */
    function remaining(timeMs, durMs, speed) {
        var t = Number(timeMs) || 0, d = Number(durMs) || 0, s = Number(speed);
        if (!(d > 0)) return 0;
        if (!(s > 0)) s = 1;
        return Math.max(0, d - t) / s;
    }

    /* Where the playhead is, 0 to 100; 0 when the length is unknown. */
    function percent(timeMs, durMs) {
        if (!(durMs > 0)) return 0;
        return Math.max(0, Math.min(100, ((Number(timeMs) || 0) / durMs) * 100));
    }

    /* A short name for the audio codec AVPlay reports.  Newer firmware
     * gives a MIME type ("audio/mpeg", "audio/x-eac3") where older ones
     * gave a fourCC ("AAC").  "audio/mpeg" is both MP3 and AAC and does
     * not say which; mpegIsMp3 is what the caller knows about it.  A name
     * not listed here is returned as it came, less the "audio/" in front. */
    var AUDIO_CODECS = { AAC: 'AAC', MP4A: 'AAC', MP4ALATM: 'AAC', MP3: 'MP3', MPA: 'MP3',
                         AC3: 'AC-3', EAC3: 'E-AC-3', EC3: 'E-AC-3', DTS: 'DTS', DCA: 'DTS',
                         DTSHD: 'DTS-HD', TRUEHD: 'TrueHD', MLP: 'TrueHD', FLAC: 'FLAC',
                         OPUS: 'Opus', VORBIS: 'Vorbis', ALAC: 'ALAC', WMA: 'WMA',
                         PCM: 'PCM', LPCM: 'PCM', RAW: 'PCM' };
    function audioCodec(raw, mpegIsMp3) {
        var bare = String(raw || '').replace(/^\s+|\s+$/g, '').replace(/^audio\/(x-)?/i, '');
        var key = bare.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        if (key === 'MPEG') return mpegIsMp3 ? 'MP3' : 'AAC';
        return AUDIO_CODECS[key] || bare;
    }

    /* The speaker layout for a channel count: 6 is "5.1".  A count with
     * no usual layout stays a count ("4ch"); '' when it is not known. */
    var LAYOUTS = { 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' };
    function channels(count) {
        var n = parseInt(count, 10) || 0;
        if (n < 1) return '';
        return LAYOUTS[n] || n + 'ch';
    }

    /* What is left of a started file, for a list: { minutes } under an
     * hour and { hours: "2:12" } from there on, the way the length beside
     * it is written.  Never less than a minute. */
    function left(ms) {
        var m = Math.max(1, Math.round((Number(ms) || 0) / 60000));
        if (m < 60) return { minutes: m };
        return { hours: Math.floor(m / 60) + ':' + (m % 60 < 10 ? '0' : '') + (m % 60) };
    }

    /* A track's language as the badges and the track menu write it.  Some
     * languages have two three-letter codes, an older one from the English
     * name and one from the language's own ("ger" and "deu"), and files
     * use either: both are written the second way, so that one language
     * does not show as GER in one file and DEU in the next.  Anything else
     * is only put in capitals. */
    var LANG_CODES = { alb: 'sqi', arm: 'hye', baq: 'eus', bur: 'mya', chi: 'zho', cze: 'ces',
                       dut: 'nld', fre: 'fra', geo: 'kat', ger: 'deu', gre: 'ell', ice: 'isl',
                       mac: 'mkd', mao: 'mri', may: 'msa', per: 'fas', rum: 'ron', slo: 'slk',
                       tib: 'bod', wel: 'cym' };
    function langCode(lang) {
        var l = String(lang || '').replace(/^\s+|\s+$/g, '').toLowerCase();
        return (Object.prototype.hasOwnProperty.call(LANG_CODES, l) ? LANG_CODES[l] : l).toUpperCase();
    }

    /* The subtitle badge: the language when the track has one, as short
     * as the audio beside it.  Without one, the track's name less the
     * folder and the extension of a subtitle file, cut at 24 characters. */
    var SUB_BADGE_MAX = 24;
    function subtitle(lang, name) {
        var code = langCode(lang);
        if (code && code !== 'UND') return code;
        var n = String(name || '').replace(/^.*\//, '').replace(/\.[A-Za-z0-9]{2,4}$/, '');
        n = n.replace(/^\s+|\s+$/g, '');
        return n.length > SUB_BADGE_MAX ? n.slice(0, SUB_BADGE_MAX - 1) + '\u2026' : n;
    }

    /* A film named "(Genre) Title (Year)" or "Title (Year)", with or
     * without a file ending: { genre, title, year }, for the line under
     * the title (issue #226); genre is '' when the name has none.  Any
     * other name: null, and it is shown whole. */
    function nameParts(name) {
        var m = /^\s*(?:\(([^()]+)\)\s*)?([^()]*[^()\s])\s*\(((?:19|20)\d\d)\)\s*(?:\.[A-Za-z0-9]{2,5})?\s*$/.exec(String(name || ''));
        if (!m) return null;
        // "(2017) Film (2019)" has no genre in front, and is left alone.
        if (m[1] && /^\s*(?:19|20)\d\d\s*$/.test(m[1])) return null;
        return { genre: (m[1] || '').replace(/^\s+|\s+$/g, ''), title: m[2], year: m[3] };
    }

    /* A short name for the video codec AVPlay reports: a fourCC on older
     * firmware ("HEVC"), a MIME type on newer ("video/x-h265").  A name
     * not listed is returned as it came, less the "video/" in front. */
    var VIDEO_CODECS = { H264: 'H.264', AVC: 'H.264', AVC1: 'H.264', HEVC: 'HEVC', H265: 'HEVC',
                         HVC1: 'HEVC', HEV1: 'HEVC', AV1: 'AV1', AV01: 'AV1', VP9: 'VP9', VP09: 'VP9',
                         VP8: 'VP8', MPEG2: 'MPEG-2', MPEG4: 'MPEG-4', DIVX: 'MPEG-4', XVID: 'MPEG-4',
                         VC1: 'VC-1', WMV: 'WMV', MJPEG: 'MJPEG', THEORA: 'Theora',
                         EAC3: 'E-AC-3', AC3: 'AC-3', DTSHD: 'DTS-HD', TRUEHD: 'TrueHD' };
    function videoCodec(raw) {
        var bare = String(raw || '').replace(/^\s+|\s+$/g, '').replace(/^(?:video|audio)\/(?:x-)?/i, '');
        return VIDEO_CODECS[bare.replace(/[^A-Za-z0-9]/g, '').toUpperCase()] || bare;
    }

    /* Entry i of n in a row that goes round: one past the last is the
     * first, one before the first the last. */
    function wrap(i, n) {
        if (!(n > 0)) return -1;
        return ((i % n) + n) % n;
    }

    return { resolution: resolution, remaining: remaining, percent: percent,
             audioCodec: audioCodec, channels: channels, left: left,
             langCode: langCode, subtitle: subtitle, nameParts: nameParts,
             videoCodec: videoCodec, wrap: wrap };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = OsdFormat;
