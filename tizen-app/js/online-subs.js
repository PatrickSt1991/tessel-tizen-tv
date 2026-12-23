/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Subtitles from OpenSubtitles.com for the video that is playing: "Find
 * subtitles online" in the CC menu.  Only with an API key the viewer
 * entered (Settings → Subtitles), like the TMDB lookup: Tessel ships none,
 * and without one there is no row and nothing is asked of anybody.
 *
 * A search sends two things at once: the video's fingerprint (its size and
 * 128 KB of it, see movieHash) and what its name says it is.  A result
 * uploaded for exactly this file comes back marked, and is in sync; the
 * others are for the same film, and the release name tells how close.
 *
 * This file asks and shapes the answers.  The menu, showing the subtitle
 * and saving it next to the video are app.js, player.js and smb.js.
 * ES5 + XMLHttpRequest, like the rest of the app. */

var OnlineSubs = (function () {
    'use strict';

    var API        = 'https://api.opensubtitles.com/api/v1';
    var TIMEOUT_MS = 15000;
    var HASH_BLOCK = 65536;
    var MAX_ROWS   = 60;
    var MAX_OTHERS = 12;                  // per language, when none is for this film
    var MAX_BYTES  = 1024 * 1024;         // a film's SRT is a few hundred KB at most
    // What the service calls the languages Tessel has one code for.
    var API_LANGS  = { pt: ['pt-br', 'pt-pt'], zh: ['zh-cn', 'zh-tw'] };

    function key() {
        return typeof Settings !== 'undefined' ? String(Settings.get('openSubtitlesKey') || '').trim() : '';
    }
    function enabled() {
        return !!key() && (typeof NetworkAccess === 'undefined' || NetworkAccess.allows(API));
    }
    function log(m) { if (typeof Debug !== 'undefined' && Debug.net) Debug.net('[opensubtitles] ' + m); }

    /* ── The fingerprint ──────────────────────────────────────────────── */

    /* The file's size plus its first and last 64 KB read as little-endian
     * 64-bit numbers, all added up and cut to 64 bits.  Added in 16-bit
     * columns: a double can't hold the sum.  Returns 16 hex digits. */
    function movieHash(size, head, tail) {
        var col = [size % 65536, Math.floor(size / 65536) % 65536,
                   Math.floor(size / 4294967296) % 65536, Math.floor(size / 281474976710656) % 65536];
        [head, tail].forEach(function (buf) {
            var v = new DataView(buf);
            for (var i = 0; i + 8 <= v.byteLength; i += 8)
                for (var c = 0; c < 4; c++) col[c] += v.getUint16(i + c * 2, true);
        });
        var out = '', carry = 0;
        for (var c = 0; c < 4; c++) {
            var n = col[c] + carry;
            carry = Math.floor(n / 65536);
            out = ('000' + (n % 65536).toString(16)).slice(-4) + out;
        }
        return out;
    }
    /* cb(hash | ''): '' when the source can't be read in pieces or is too
     * small; the search then goes by name.  source: a URL or a Tizen File. */
    function hashOf(source, cb) {
        if (!source || typeof Mp4Subs === 'undefined' || !Mp4Subs.openReader) { cb(''); return; }
        Mp4Subs.openReader(source, function (err, reader) {
            if (err || !reader) { cb(''); return; }
            function done(h) { try { reader.close(); } catch (e) {} cb(h); }
            reader.getSize(function (e1, size) {
                if (e1 || !(size >= 2 * HASH_BLOCK)) { done(''); return; }
                reader.readRange(0, HASH_BLOCK, function (e2, head) {
                    if (e2) { done(''); return; }
                    reader.readRange(size - HASH_BLOCK, HASH_BLOCK, function (e3, tail) {
                        done(e3 ? '' : movieHash(size, head, tail));
                    });
                });
            });
        });
    }

    /* ── What to ask ──────────────────────────────────────────────────── */

    // The extension has a letter in it: ".2019" ends a title, not a file name.
    function stem(name) { return String(name || '').replace(/\.(?=[a-z0-9]*[a-z])[a-z0-9]{2,4}$/i, ''); }
    function apiLangs(codes) {
        var out = [];
        (codes || []).forEach(function (c) {
            (API_LANGS[c] || [c]).forEach(function (a) { if (a && out.indexOf(a) < 0) out.push(a); });
        });
        return out;
    }
    /* Tessel's code for one of the service's, as it goes in a file name. */
    function ownLang(apiCode) { return String(apiCode || '').toLowerCase().split('-')[0]; }

    function guessOf(name, folder) {
        if (typeof Tmdb === 'undefined') return null;
        // "(2017) Film": the year belongs behind the title.
        return Tmdb.guess(stem(name).replace(/^\s*[(\[]((?:19|20)\d\d)[)\]][\s._-]*(.+)$/, '$2 ($1)') + '.mkv', folder);
    }
    /* The parameters of a search, by the title read out of the name.
     * how: 'year' with the year the name gives, 'title' without it (files
     * carry wrong ones), 'name' by the whole name as it is. */
    function paramsFor(name, folder, hash, codes, how) {
        var p = { languages: apiLangs(codes).sort().join(',') };
        if (hash) p.moviehash = hash;
        var g = how === 'name' ? null : guessOf(name, folder);
        if (g && g.kind === 'tv') {
            p.query = g.title;
            p.season_number  = g.season;
            p.episode_number = g.episode;
        } else if (g) {
            p.query = g.title + (g.year && how !== 'title' ? ' ' + g.year : '');
        } else {
            p.query = stem(name).replace(/[._]+/g, ' ');
        }
        return p;
    }
    /* The one spelling of a search the service answers without a redirect:
     * names in order, lower case, spaces as +. */
    function queryString(p) {
        return Object.keys(p).sort().filter(function (k) {
            return p[k] !== '' && p[k] !== null && p[k] !== undefined;
        }).map(function (k) {
            var v = String(p[k]).toLowerCase().replace(/\s+/g, ' ').replace(/^ | $/g, '');
            return k + '=' + encodeURIComponent(v).replace(/%20/g, '+').replace(/%2C/g, ',');
        }).join('&');
    }

    /* ── The answers ──────────────────────────────────────────────────── */

    function words(s) {
        return stem(s).toLowerCase().split(/[^a-z0-9]+/).filter(function (w) { return !!w; });
    }
    /* How much of the video's name a release name shares, 0 to 1: the same
     * source and group mean the same cut. */
    function likeness(name, release) {
        var a = words(name), b = words(release), hit = 0;
        if (!a.length || !b.length) return 0;
        a.forEach(function (w) { if (b.indexOf(w) >= 0) hit++; });
        return hit / Math.max(a.length, b.length);
    }
    function plainTitle(s) {
        s = String(s || '').replace(/&amp;/g, '&').toLowerCase();
        if (s.normalize) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return s.replace(/&/g, ' and ').replace(/['\u2019]/g, '').replace(/[^a-z0-9\u0400-\uffff]+/g, ' ').replace(/^ | $/g, '');
    }
    /* Whether a result is for the film the name says: 2 it is, 1 the title
     * is but the year is another, 0 it is some other film.  A search by
     * words finds "The Grey" for "In the Grey". */
    function fitOf(f, g) {
        if (!g || plainTitle(g.kind === 'tv' ? f.parent_title : f.title) !== plainTitle(g.title)) return 0;
        return g.kind === 'tv' || !g.year || !f.year || Math.abs(f.year - g.year) <= 1 ? 2 : 1;
    }
    function filmOf(f) {
        var t = String((f.parent_title || f.title) || '').replace(/&amp;/g, '&');
        return t ? t + (f.year && !f.parent_title ? ' (' + f.year + ')' : '') : '';
    }
    /* Rows for the picker, best first: the languages in the order asked
     * for; in one language those made for this very file, then those for
     * the film the name says, then people's work before a machine's, then
     * the closest release name, then the most downloaded.  A subtitle cut
     * in two (CD1, CD2) is left out.  g: what the name was read as. */
    function rowsFrom(json, name, codes, g) {
        var seen = {}, rows = [];
        ((json && json.data) || []).forEach(function (d) {
            var a = (d && d.attributes) || {}, f = a.files || [];
            var lang = ownLang(a.language);
            if (f.length !== 1 || !f[0].file_id || seen[f[0].file_id] || !/^[a-z]{2,3}$/.test(lang)) return;
            seen[f[0].file_id] = true;
            var film = a.feature_details || {};
            var release = String(a.release || f[0].file_name || '').replace(/\s+/g, ' ').trim();
            rows.push({
                id: f[0].file_id, lang: lang, apiLang: String(a.language).toLowerCase(),
                release: release, exact: a.moviehash_match === true,
                downloads: a.download_count > 0 ? a.download_count : 0,
                sdh: !!a.hearing_impaired, forced: !!a.foreign_parts_only,
                machine: !!(a.ai_translated || a.machine_translated),
                fit: fitOf(film, g), film: filmOf(film),
                like: likeness(name, release)
            });
        });
        function rank(l) { var i = (codes || []).indexOf(l); return i < 0 ? 99 : i; }
        rows.sort(function (x, y) {
            return (rank(x.lang) - rank(y.lang)) || (y.exact - x.exact) || (y.fit - x.fit) || (x.machine - y.machine) ||
                   (y.like - x.like) || (y.downloads - x.downloads) || (x.id - y.id);
        });
        return rows.slice(0, MAX_ROWS);
    }

    /* ── Asking ───────────────────────────────────────────────────────── */

    /* err.kind, for what to tell the viewer: 'key' refused, 'login' the key
     * may not download without an account, 'quota' used up (err.reset: when
     * it starts again), 'busy' asked too fast, else 'net'. */
    function failure(status, json) {
        var e = new Error((json && (json.message || (json.errors || [])[0])) || 'HTTP ' + status);
        e.status = status;
        e.kind = status === 403 ? 'key' : status === 401 ? 'login' : status === 429 ? 'busy' : 'net';
        if (json && json.reset_time_utc && status !== 403) {
            e.kind = 'quota';
            e.reset = json.reset_time_utc;
        }
        return e;
    }
    /* Returns { cancel }: ends the request, and cb is not called. */
    function request(method, path, body, cb, useKey) {
        var x = new XMLHttpRequest(), done = false;
        function finish(err, json) { if (done) return; done = true; if (err) log(method + ' ' + path.split('?')[0] + ': ' + err.message); cb(err, json); }
        try {
            x.open(method, API + path, true);
            x.timeout = TIMEOUT_MS;
            x.setRequestHeader('Accept', 'application/json');
            x.setRequestHeader('Api-Key', useKey || key());
            // A page can't set User-Agent; this is the service's stand-in for it.
            x.setRequestHeader('X-User-Agent', userAgent());
            if (body) x.setRequestHeader('Content-Type', 'application/json');
            x.onload = function () {
                var json = null;
                try { json = JSON.parse(x.responseText); } catch (e) {}
                if (x.status >= 200 && x.status < 300 && json) finish(null, json);
                else finish(failure(x.status, json));
            };
            x.onerror   = function () { finish(failure(0, { message: 'network' })); };
            x.ontimeout = function () { finish(failure(0, { message: 'timeout' })); };
            x.send(body ? JSON.stringify(body) : null);
        } catch (e) { finish(failure(0, { message: e.message })); }
        return { cancel: function () { if (done) return; done = true; try { x.abort(); } catch (e) {} } };
    }
    function userAgent() {
        var v = '';
        try { v = tizen.application.getAppInfo().version; } catch (e) {}
        return 'Tessel v' + (v || '1');
    }

    /* cb(err, rows).  src: { name, folder, source }, source being what
     * hashOf reads; codes: Tessel's language codes, the wanted one first.
     * Returns { cancel }: its requests end there and cb is not called. */
    function search(src, codes, cb) {
        var cancelled = false, running = [];
        hashOf(src.source, function (hash) {
            if (cancelled) return;
            log('search ' + codes.join(',') + (hash ? ' with' : ' without') + ' a fingerprint');
            // A language at a time: an answer holds fifty, and the English
            // ones would leave no room for the others.
            var left = codes.length, lists = [], failed = null, answered = false;
            codes.forEach(function (code, i) {
                running[i] = inLanguage(src, hash, code, function (err, rows) {
                    lists[i] = rows || [];
                    if (err) failed = failed || err; else answered = true;
                    // "Nothing found" is an answer; only when none came is it a failure.
                    if (!--left) cb(answered ? null : failed, [].concat.apply([], lists));
                });
            });
        });
        return { cancel: function () {
            cancelled = true;
            running.forEach(function (r) { r.cancel(); });
        } };
    }
    /* cb(err, rows) for one language: by title and year, then by the title
     * alone, then by the whole name, until something is for this film.
     * Other films are shown only when that is all there is: the name may
     * be a translated title, which the service knows and Tessel does not. */
    function inLanguage(src, hash, code, cb) {
        var g = guessOf(src.name, src.folder), tried = {}, others = [];
        var ways = ['year', 'title', 'name'], now = null;
        (function next() {
            var q = null;
            while (ways.length && (!q || tried[q])) q = queryString(paramsFor(src.name, src.folder, hash, [code], ways.shift()));
            if (!q || tried[q]) { cb(null, others); return; }
            tried[q] = true;
            now = request('GET', '/subtitles?' + q, null, function (err, json) {
                if (err) { cb(others.length ? null : err, others); return; }
                var rows = rowsFrom(json, src.name, [code], g);
                var ours = rows.filter(function (r) { return r.exact || r.fit; });
                if (ours.length) { cb(null, ours); return; }
                if (!others.length) others = rows.slice(0, MAX_OTHERS);
                next();
            });
        })();
        return { cancel: function () { if (now) now.cancel(); } };
    }

    /* cb(err, { text, remaining }): one subtitle as SRT text.  This is what
     * counts against the day's allowance. */
    function download(id, cb) {
        request('POST', '/download', { file_id: id, sub_format: 'srt' }, function (err, json) {
            if (err) { cb(err); return; }
            if (!/^https:\/\//i.test(json.link || '')) { cb(failure(0, { message: json.message || 'no link' })); return; }
            fetchText(json.link, function (e2, text) {
                if (e2) { cb(e2); return; }
                if (text.indexOf('-->') < 0) { cb(failure(0, { message: 'not a subtitle' })); return; }
                cb(null, { text: text, remaining: typeof json.remaining === 'number' ? json.remaining : null });
            });
        });
    }
    function fetchText(url, cb) {
        try {
            var x = new XMLHttpRequest();
            x.open('GET', url, true);
            x.timeout = TIMEOUT_MS;
            x.responseType = 'arraybuffer';
            x.onload = function () {
                var b = x.response && new Uint8Array(x.response);
                if (x.status !== 200 || !b || !b.length || b.length > MAX_BYTES) { cb(failure(x.status === 200 ? 0 : x.status, null)); return; }
                var d = TextDecode.decode(b);
                if (d.binary) { cb(failure(0, { message: 'not a subtitle' })); return; }
                cb(null, d.text);
            };
            x.onerror   = function () { cb(failure(0, { message: 'network' })); };
            x.ontimeout = function () { cb(failure(0, { message: 'timeout' })); };
            x.send(null);
        } catch (e) { cb(failure(0, { message: e.message })); }
    }

    /* What a saved subtitle is called: Film.OpenSubtitles.pl.srt, and
     * Film.OpenSubtitles-2.pl.srt when that is taken.  The language comes
     * last, where it is looked for the next time the folder is read. */
    function fileName(video, lang, nth) {
        return stem(video) + '.OpenSubtitles' + (nth > 1 ? '-' + nth : '') + '.' + lang + '.srt';
    }

    /* cb(err): whether a key is taken, by a search that costs nothing. */
    function test(k, cb) { request('GET', '/subtitles?languages=en&query=heat+1995', null, function (err) { cb(err || null); }, k); }

    return { enabled: enabled, search: search, download: download, fileName: fileName, test: test,
             // For the tests.
             movieHash: movieHash, hashOf: hashOf, paramsFor: paramsFor, queryString: queryString, rowsFrom: rowsFrom };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = OnlineSubs;
