/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Film and series details from The Movie Database (issue #237), for videos
 * that have no poster or details file next to them (media-meta.js shows
 * those).  Behind Settings → Film and episode info in folders, and only with
 * a TMDB API key the viewer entered: Tessel ships none.
 *
 * What a file is, is guessed from its name: "Heat.1995.1080p.BluRay.mkv" is
 * the film Heat of 1995, "Dark.S01E03.mkv" episode 3 of season 1 of Dark,
 * and "S01E03.mkv" the same when it lies in "Dark/Season 1".  A row's
 * picture costs one search; the details beside the list are fetched when
 * the cursor rests on the row.  Answers, also "not found", are kept on the
 * TV so a folder is looked up once.
 *
 * This product uses the TMDB API but is not endorsed or certified by TMDB.
 *
 * The first half (guess, shaping answers) is plain data in, data out.
 * ES5 + XMLHttpRequest, like the rest of the app. */

var Tmdb = (function () {
    'use strict';

    var API    = 'https://api.themoviedb.org/3';
    var IMAGES = 'https://image.tmdb.org/t/p/';
    var THUMB_SIZE = 'w185', POSTER_SIZE = 'w342', WIDE_SIZE = 'w780';
    var STORE_KEY  = 'tessel_tmdb_v1';
    var MAX_KEPT   = 400;                       // answers kept on the TV
    var MISS_DAYS  = 7;                         // a "not found" is asked again after this
    var MAX_PLOT   = 900;
    var MAX_AT_ONCE = 2;
    var TIMEOUT_MS = 10000;

    /* ── What a file name says ────────────────────────────────────────── */

    // Where a release name stops being a title.
    var JUNK = new RegExp('\\b(' + [
        '2160p', '1080[pi]', '720p', '576p', '480p', '4k', 'uhd', 'hdr', 'hdr10', 'dv', 'sdr',
        'blu-?ray', 'b[dr]-?rip', 'bdremux', 'remux', 'web-?dl', 'web-?rip', 'webhd', 'hdtv', 'pdtv',
        'dvd-?rip', 'dvdscr', 'dvd', 'hd-?rip', 'cam', 'ts', 'telesync',
        'x26[45]', 'h\\.?26[45]', 'hevc', 'avc', 'xvid', 'divx', 'av1', '10bit', '8bit',
        'aac', 'ac3', 'e-?ac3', 'dts', 'truehd', 'atmos', 'flac', 'mp3', 'dd5\\.?1', 'ddp5\\.?1',
        'proper', 'repack', 'extended', 'unrated', 'remastered', 'directors\\.?cut', 'imax', 'limited',
        'multi', 'dubbed', 'subbed', 'nlsubs?', 'complete'
    ].join('|') + ')\\b', 'i');
    var EPISODE = [
        /\bs(\d{1,2})[ ._-]*e(\d{1,3})\b/i,                      // S01E02, s1.e2
        /\b(\d{1,2})x(\d{2,3})\b/i,                              // 1x02
        /\bseason[ ._-]*(\d{1,2})[ ._-]*episode[ ._-]*(\d{1,3})\b/i
    ];
    var SEASON_FOLDER = /^(season|series|staffel|seizoen|saison|temporada|stagione|s)[ ._-]*\d{1,2}$|^specials?$/i;

    function clean(s) {
        return String(s || '')
            .replace(/\[[^\]]*\]/g, ' ')                         // [group], [1080p]
            .replace(/\{[^}]*\}/g, ' ')
            .replace(/[._]+/g, ' ')
            .replace(/\s+-\s+/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/^[\s\-\u2013(]+|[\s\-\u2013(]+$/g, '');
    }
    function stem(name) {
        var dot = String(name).lastIndexOf('.');
        return dot > 0 ? name.slice(0, dot) : String(name);
    }
    /* The year in a name: the last one, not the name's first word ("2012",
     * "1917" and "2001 A Space Odyssey" are titles). */
    function splitYear(s) {
        var re = /(?:^|[\s(])((?:19|20)\d\d)(?=$|[\s)])/g, m, hit = null;
        // "Blade Runner 2049" is not a film of the year 2049.
        var latest = new Date().getFullYear() + 1;
        while ((m = re.exec(s))) if (m.index > 0 && parseInt(m[1], 10) <= latest) hit = m;
        if (!hit) return { title: s, year: null };
        return { title: s.slice(0, hit.index), year: parseInt(hit[1], 10) };
    }
    function titleOf(s) {
        var junk = JUNK.exec(s);
        if (junk) s = s.slice(0, junk.index);
        return clean(s.replace(/\([^)]*\)/g, ' '));
    }
    /* The show a folder path names: its last part, or the one above a
     * "Season 2". */
    function showFromFolder(folder) {
        var parts = String(folder || '').split(/[\/\\]+/).filter(function (p) { return !!p; });
        while (parts.length && SEASON_FOLDER.test(clean(parts[parts.length - 1]))) parts.pop();
        if (!parts.length) return { title: '', year: null };
        var y = splitYear(clean(parts[parts.length - 1]));
        return { title: titleOf(y.title), year: y.year };
    }

    /* "Saga - (01) Saga - The First Part (2001)": the films of a series,
     * numbered, with the series' name in front of the number and again
     * after it.  Searched for with the name twice TMDB finds nothing
     * (issue #294), so what stands before the number goes when the part
     * after it starts with the same words.  Only then: "Saga - (01) The
     * First Part" keeps its name, "The First Part" alone could be any
     * film.  Without a number in between nothing is taken for a repeat:
     * "Tora! Tora! Tora!" is a title. */
    function onceNamed(name) {
        var m = /^(.*?)[\s._-]*[(\[]\s*\d{1,3}\s*[)\]][\s._-]*(.*)$/.exec(name);
        if (!m) return name;
        var before = clean(m[1]).toLowerCase(), after = clean(m[2]).toLowerCase();
        if (before.length < 2 || after.length <= before.length) return name;
        return after.slice(0, before.length) === before && after.charAt(before.length) === ' ' ? m[2] : name;
    }

    /* { kind: 'movie' | 'tv', title, year, season, episode } for a video's
     * file name, or null when the name says nothing to search for.  folder
     * is the path of the folder it lies in. */
    function guess(fileName, folder) {
        // "(Action) Heat (1995)": the genre in front is no part of the
        // title (issue #226).  A year there is left for splitYear.
        var named = onceNamed(stem(fileName).replace(/^\s*\((?!\s*(?:19|20)\d\d\s*\))[^()]*\)\s*(?=\S)/, ''));
        var s = clean(named), m = null, i;
        for (i = 0; i < EPISODE.length && !m; i++) m = EPISODE[i].exec(s);
        if (m) {
            var y = splitYear(s.slice(0, m.index));
            var show = { title: titleOf(y.title), year: y.year };
            if (show.title.length < 2) show = showFromFolder(folder);
            if (show.title.length < 2) return null;
            return { kind: 'tv', title: show.title, year: show.year,
                     season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
        }
        var parts = splitYear(s);
        var title = titleOf(parts.title);
        // Without a year there is only the wording to go by: a name that is
        // all digits, or a single short word, finds anything.
        if (title.length < 2 || (!parts.year && (/^\d+$/.test(title) || title.length < 3))) return null;
        var g = { kind: 'movie', title: title, year: parts.year, season: null, episode: null };
        var once = unrepeated(title);
        if (once) g.alt = once;
        return g;
    }
    /* "Saga Saga The First Part", with no number between the two: it may
     * be the series' name twice, or a title ("Tora! Tora! Tora!").  The
     * name as it stands is searched first, and this one, with the words
     * it starts with taken off once, only when that finds nothing
     * (issue #294).  '' when the title does not start with a repeat. */
    function unrepeated(title) {
        var words = String(title).split(' '), low = words.map(function (w) { return w.toLowerCase(); });
        for (var n = Math.floor((words.length - 1) / 2); n >= 1; n--) {
            if (low.slice(0, n).join(' ') === low.slice(n, 2 * n).join(' ') && words.slice(0, n).join(' ').length >= 3)
                return words.slice(n).join(' ');
        }
        return '';
    }
    function keyOf(g) {
        return g.kind + '|' + g.title.toLowerCase() + '|' + (g.year || '') + '|' + language();
    }

    /* ── Shaping TMDB's answers ───────────────────────────────────────── */

    function yearOf(date) {
        var y = parseInt(String(date || '').slice(0, 4), 10);
        return y >= 1880 && y <= 2100 ? y : null;
    }
    function rating(v) { return v > 0 ? (Math.round(v * 10) / 10).toFixed(1) : ''; }
    function names(list, max) {
        return (list || []).map(function (p) { return p && p.name; })
                           .filter(function (n) { return !!n; }).slice(0, max || 12);
    }
    /* The best of a search's results for what was asked: the first whose
     * year fits when a year is known, else the first (TMDB orders them). */
    function pickResult(results, g) {
        results = results || [];
        if (g.year) {
            for (var i = 0; i < results.length; i++) {
                var y = yearOf(results[i].release_date || results[i].first_air_date);
                if (y && Math.abs(y - g.year) <= 1) return results[i];
            }
            if (g.kind === 'movie') return null;        // a film of another year is another film
        }
        return results[0] || null;
    }
    /* What is kept of a search hit: enough for the row's picture and a
     * first panel. */
    function fromSearch(r, kind) {
        return {
            id:     r.id,
            kind:   kind,
            title:  (kind === 'tv' ? r.name : r.title) || '',
            year:   yearOf(kind === 'tv' ? r.first_air_date : r.release_date),
            plot:   String(r.overview || '').slice(0, MAX_PLOT),
            rating: rating(r.vote_average),
            poster: r.poster_path || '',
            wide:   r.backdrop_path || ''
        };
    }
    /* …and of the details call, laid over it. */
    function addDetails(hit, d) {
        d = d || {};
        var crew = (d.credits && d.credits.crew) || [];
        hit.genres    = names(d.genres, 4);
        hit.cast      = names(d.credits && d.credits.cast, 8);
        hit.directors = hit.kind === 'tv'
            ? names(d.created_by, 3)
            : names(crew.filter(function (c) { return c.job === 'Director'; }), 3);
        var run = hit.kind === 'tv' ? (d.episode_run_time || [])[0] : d.runtime;
        hit.runtime = run > 0 ? run : null;
        if (d.overview) hit.plot = String(d.overview).slice(0, MAX_PLOT);
        if (hit.wide === undefined) hit.wide = d.backdrop_path || '';
        hit.detailed = true;
        return hit;
    }
    /* The shape media-meta.js paints, for a hit and, for an episode, what
     * TMDB said about that episode (or null). */
    function toMeta(hit, g, ep) {
        var tv = hit.kind === 'tv';
        return {
            title:     tv ? ((ep && ep.name) || hit.title) : hit.title,
            show:      tv ? hit.title : '',
            season:    tv && g ? g.season : null,
            episode:   tv && g ? g.episode : null,
            year:      (ep && yearOf(ep.air_date)) || hit.year,
            plot:      (ep && ep.overview) || hit.plot || '',
            genres:    hit.genres || [],
            cast:      hit.cast || [],
            directors: hit.directors || [],
            runtime:   (ep && ep.runtime > 0 ? ep.runtime : null) || hit.runtime || null,
            rating:    (ep && rating(ep.vote_average)) || hit.rating || '',
            age:       '',
            art:       hit.poster ? IMAGES + POSTER_SIZE + hit.poster : '',
            source:    'TMDB'
        };
    }
    function thumbOf(hit) { return hit && hit.poster ? IMAGES + THUMB_SIZE + hit.poster : ''; }

    /* ── The key, and whether to ask at all ───────────────────────────── */

    function key() {
        return typeof Settings !== 'undefined' ? String(Settings.get('tmdbKey') || '').trim() : '';
    }
    /* TMDB hands out two: the 32-character "API Key", sent in the address,
     * and the long "API Read Access Token", sent as a header. */
    function isToken(k) { return k.length > 40; }
    function plausibleKey(k) {
        k = String(k || '').trim();
        return /^[0-9a-f]{32}$/i.test(k) || /^[\w-]+\.[\w-]+\.[\w-]+$/.test(k);
    }
    function enabled() {
        if (!key() || typeof Settings === 'undefined' || !Settings.get('showMeta')) return false;
        return typeof NetworkAccess === 'undefined' || NetworkAccess.allows(API);
    }
    /* ── Where to ask (issue #293) ────────────────────────────────────
     *
     * Every title that is looked up goes to TMDB, also that of a private
     * video.  With Settings → Look up at TMDB on "Only chosen folders"
     * nothing is asked for a video unless the folder it is listed in is
     * a chosen one or lies below one.  Chosen, not left out: a folder
     * that is new or was forgotten is then simply not looked up.
     *
     * A folder is named by where it is: its kind ('usb', 'smb', 'webdav',
     * 'dlna'), its server and its path.  On a media server the path is
     * the titles of the folders as they were walked, so a video reached
     * through another view of the server ("All videos") lies elsewhere
     * and is not looked up unless that view is chosen too. */
    function where(kind, srv, path) {
        var p = String(path || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
        return String(kind || '') + '|' + String(srv || '') + '|' + p;
    }
    function covers(chosen, w) {
        if (w === chosen) return true;
        // The top of a drive or server has no path: everything there lies below it.
        var below = chosen.charAt(chosen.length - 1) === '|' ? chosen : chosen + '/';
        return w.indexOf(below) === 0;
    }
    function chosenOnly() {
        return typeof Settings !== 'undefined' && Settings.get('tmdbScope') === 'chosen';
    }
    /* [{ w: where, n: the name it is listed under in the settings }] */
    function chosenFolders() {
        var list = typeof Settings !== 'undefined' ? Settings.get('tmdbFolders') : null;
        return (Array.isArray(list) ? list : []).filter(function (f) { return f && typeof f.w === 'string' && f.w; });
    }
    /* The chosen folder a place lies in (or is), or null.  A place may
     * have several names, one to a line: a folder on a media server is
     * named by its id there and by the id of every folder above it, so it
     * is the same folder whether it was walked to from the top of the
     * server or opened through a favourite. */
    function chosenAbove(w) {
        if (typeof w !== 'string' || !w) return null;
        var list = chosenFolders(), names = w.split('\n');
        for (var i = 0; i < list.length; i++)
            for (var j = 0; j < names.length; j++)
                if (names[j] && covers(list[i].w, names[j])) return list[i];
        return null;
    }
    /* May a video listed at `w` be looked up?  A place that is not known
     * counts as not chosen. */
    function allows(w) { return !chosenOnly() || !!chosenAbove(w); }
    /* Choose a folder.  The ones below it are covered by it now and go. */
    function choose(w, name) {
        if (typeof w !== 'string' || !w || typeof Settings === 'undefined') return false;
        if (chosenAbove(w)) return false;
        var list = chosenFolders().filter(function (f) { return !covers(w, f.w); });
        list.push({ w: w, n: String(name || w).slice(0, 200) });
        Settings.set('tmdbFolders', list);
        return true;
    }
    /* Take a folder off the list.  What was kept of TMDB's answers goes
     * too: it does not say which folder a film lay in, so all of it is
     * dropped, and what is still chosen is asked again when it is listed. */
    function unchoose(w) {
        if (typeof Settings === 'undefined') return false;
        var list = chosenFolders(), left = list.filter(function (f) { return f.w !== w; });
        if (left.length === list.length) return false;
        Settings.set('tmdbFolders', left);
        forget();
        return true;
    }

    function language() {
        var l = (typeof I18n !== 'undefined' && I18n.current) ? I18n.current() : '';
        return /^[a-z]{2}(-[A-Z]{2})?$/.test(l) ? l : 'en';
    }
    function log(m) { if (typeof Debug !== 'undefined' && Debug.net) Debug.net('[tmdb] ' + m); }

    /* ── Asking ───────────────────────────────────────────────────────── */

    var waiting = [], running = 0;
    function pump() {
        while (running < MAX_AT_ONCE && waiting.length) {
            running++;
            waiting.shift()(function () { running--; pump(); });
        }
    }
    /* cb(err, json).  err.status is the HTTP status when TMDB answered. */
    function get(path, params, cb, useKey) {
        var k = useKey || key();
        var q = [];
        if (!isToken(k)) q.push('api_key=' + encodeURIComponent(k));
        for (var name in params)
            if (params[name] !== null && params[name] !== undefined && params[name] !== '')
                q.push(name + '=' + encodeURIComponent(params[name]));
        var url = API + path + (q.length ? '?' + q.join('&') : '');
        waiting.push(function (release) {
            var done = false;
            function finish(err, json) { if (done) return; done = true; release(); cb(err, json); }
            try {
                var x = new XMLHttpRequest();
                x.open('GET', url, true);
                x.timeout = TIMEOUT_MS;
                x.setRequestHeader('Accept', 'application/json');
                if (isToken(k)) x.setRequestHeader('Authorization', 'Bearer ' + k);
                x.onload = function () {
                    if (x.status >= 200 && x.status < 300) {
                        var json = null;
                        try { json = JSON.parse(x.responseText); } catch (e) {}
                        finish(json ? null : new Error('unreadable answer'), json);
                    } else {
                        var e = new Error('HTTP ' + x.status);
                        e.status = x.status;
                        finish(e);
                    }
                };
                x.onerror   = function () { finish(new Error('network')); };
                // Without this a request the TV dropped kept its place in
                // the queue for good; two of them and nothing was asked.
                x.onabort   = function () { finish(new Error('aborted')); };
                x.ontimeout = function () { finish(new Error('timeout')); };
                x.send(null);
            } catch (e) { finish(e); }
        });
        pump();
    }

    /* ── What was found before ────────────────────────────────────────── */

    var kept = null;            // { key: { at, hit | null } }
    var saveTimer = null;
    function load() {
        if (kept) return kept;
        kept = {};
        try {
            var raw = typeof localStorage !== 'undefined' && localStorage.getItem(STORE_KEY);
            var o = raw && JSON.parse(raw);
            if (o && typeof o === 'object') kept = o;
        } catch (e) {}
        return kept;
    }
    function save() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(function () {
            var keys = Object.keys(kept);
            if (keys.length > MAX_KEPT) {
                keys.sort(function (a, b) { return (kept[a].at || 0) - (kept[b].at || 0); });
                keys.slice(0, keys.length - MAX_KEPT).forEach(function (k) { delete kept[k]; });
            }
            try { localStorage.setItem(STORE_KEY, JSON.stringify(kept)); } catch (e) {}
        }, 1500);
    }
    function remember(k, hit) { load()[k] = { at: Date.now(), hit: hit }; save(); }
    function recall(k) {
        var e = load()[k];
        if (!e) return undefined;
        if (!e.hit && Date.now() - (e.at || 0) > MISS_DAYS * 86400000) return undefined;
        return e.hit || null;
    }
    function forget() {
        kept = {};
        try { localStorage.removeItem(STORE_KEY); } catch (e) {}
    }
    /* Drop what was "not found": it is asked again, not in a week. */
    function forgetMisses() {
        var all = load(), n = 0;
        Object.keys(all).forEach(function (k) { if (!all[k].hit) { delete all[k]; n++; } });
        if (n) save();
        return n;
    }

    /* ── Looking a video up ───────────────────────────────────────────── */

    var asking = {};            // key → [callbacks], while a search is under way
    var refused = false;        // TMDB turned the key down: stop asking until it changes
    var whyNot = false;         // the reason nothing is asked has been logged

    /* cb(hit | null): the film or show a guess stands for. */
    function find(g, cb) {
        if (!g || !enabled() || refused) {
            if (g && !whyNot) {         // once, not for every row of a list
                whyNot = true;
                log('not asking: ' + (refused ? 'the key was refused' : !key() ? 'no key'
                    : !Settings.get('showMeta') ? 'film and episode info is off' : 'network access does not allow it'));
            }
            cb(null); return;
        }
        var k = keyOf(g), known = recall(k), what = g.kind + ' "' + g.title + '"' + (g.year ? ' (' + g.year + ')' : '');
        if (known !== undefined) {
            if (!known) log(what + ': not found when last asked, asked again after ' + MISS_DAYS + ' days or when the key is saved');
            cb(known); return;
        }
        if (asking[k]) { asking[k].push(cb); return; }
        asking[k] = [cb];
        function answer(hit, keep) {
            if (keep) remember(k, hit);
            var all = asking[k] || [];
            delete asking[k];
            all.forEach(function (f) { f(hit); });
        }
        function search(kind, title, then) {
            var params = { query: title, language: language(), include_adult: 'false' };
            if (g.year) params[kind === 'tv' ? 'first_air_date_year' : 'year'] = g.year;
            get('/search/' + kind, params, function (err, json) {
                if (err) {
                    if (err.status === 401) { refused = true; log('the key was refused'); }
                    else log('search ' + what + ': ' + err.message);
                    answer(null, false);                    // not an answer worth keeping
                    return;
                }
                var r = pickResult(json.results, g);
                log('search ' + kind + ' "' + title + '"' + (g.year ? ' (' + g.year + ')' : '') + ', ' + language() + ': ' +
                    (json.results || []).length + ' results, ' +
                    (r ? 'took ' + kind + ' ' + r.id + ' "' + (r.title || r.name || '') + '"' : 'none fits'));
                then(r ? fromSearch(r, kind) : null);
            });
        }
        function found(hit) {
            // A series kept as "Show 01.mkv" has no S01E01 to tell it by.
            if (hit || g.kind === 'tv' || g.year) { answer(hit, true); return; }
            search('tv', g.title, function (tv) { answer(tv, true); });
        }
        search(g.kind, g.title, function (hit) {
            // Nothing under a name that starts with the same words twice:
            // once more with them once (issue #294).
            if (hit || !g.alt) { found(hit); return; }
            search(g.kind, g.alt, found);
        });
    }

    /* cb(meta | null): everything the panel shows for a guess.  Asks for
     * the cast, genres and, for an episode, its own title and plot; what
     * was fetched once is kept. */
    function details(g, cb) {
        find(g, function (hit) {
            if (!hit) { cb(null); return; }
            function episode() {
                if (hit.kind !== 'tv' || g.season === null || g.episode === null) { cb(toMeta(hit, g, null)); return; }
                var ek = 'ep|' + hit.id + '|' + g.season + '|' + g.episode + '|' + language();
                var known = recall(ek);
                if (known !== undefined) { cb(toMeta(hit, g, known)); return; }
                get('/tv/' + hit.id + '/season/' + g.season + '/episode/' + g.episode, { language: language() },
                    function (err, ep) {
                        var e = null;
                        if (!err && ep) e = { name: ep.name || '', overview: String(ep.overview || '').slice(0, MAX_PLOT),
                                              air_date: ep.air_date || '', runtime: ep.runtime || 0,
                                              vote_average: ep.vote_average || 0 };
                        if (!err || err.status === 404) remember(ek, e);
                        cb(toMeta(hit, g, e));
                    });
            }
            if (hit.detailed) { episode(); return; }
            get('/' + hit.kind + '/' + hit.id, { language: language(), append_to_response: 'credits' },
                function (err, d) {
                    if (!err && d) { addDetails(hit, d); remember(keyOf(g), hit); }
                    else log('details of ' + hit.kind + ' ' + hit.id + ': ' + (err ? err.message : 'empty answer'));
                    episode();
                });
        });
    }

    /* cb(url | ''): the small poster for a row. */
    function thumb(g, cb) {
        find(g, function (hit) { cb(thumbOf(hit)); });
    }

    /* cb(url | ''): the poster for the panel, for a video whose details
     * come from its own file but which has no picture next to it.  The
     * search the row's picture already made answers it. */
    function poster(g, cb) {
        find(g, function (hit) { cb(hit && hit.poster ? IMAGES + POSTER_SIZE + hit.poster : ''); });
    }

    /* cb(url | ''): the picture for a card that is wider than it is high
     * (Continue watching): TMDB's wide still of the film, else its poster.
     * An answer kept from before 1.68.0 does not say whether there is a
     * wide one: the film's own page is asked, once. */
    function wide(g, cb) {
        find(g, function (hit) {
            function url() {
                return hit.wide ? IMAGES + WIDE_SIZE + hit.wide : hit.poster ? IMAGES + POSTER_SIZE + hit.poster : '';
            }
            if (!hit) { cb(''); return; }
            if (hit.wide !== undefined) { cb(url()); return; }
            get('/' + hit.kind + '/' + hit.id, { language: language() }, function (err, d) {
                if (!err && d) { hit.wide = d.backdrop_path || ''; remember(keyOf(g), hit); }
                cb(url());
            });
        });
    }

    /* Try a key: cb(null) when TMDB takes it, cb(err) otherwise
     * (err.status 401: refused). */
    function test(k, cb) {
        k = String(k || '').trim();
        get('/configuration', {}, function (err) {
            // The saved key, turned down: the lists say so too (keyRefused).
            if (err && err.status === 401 && k === key()) refused = true;
            cb(err || null);
        }, k);
    }
    /* TMDB turned the saved key down, so nothing is asked until another
     * is saved.  The panel beside a list says so: it just stayed empty,
     * and a typing mistake in the key took a debug log to find
     * (issue #226). */
    function keyRefused() { return refused; }
    /* The key was saved: ask again, also what was "not found" before.
     * The comment always said so; only the refusal was forgotten, and a
     * "not found" stayed for a week whatever the viewer did (issue #226). */
    function keyChanged() { refused = false; whyNot = false; forgetMisses(); }

    return {
        guess:        guess,
        enabled:      enabled,
        thumb:        thumb,
        poster:       poster,
        wide:         wide,
        details:      details,
        test:         test,
        keyChanged:   keyChanged,
        keyRefused:   keyRefused,
        plausibleKey: plausibleKey,
        forget:       forget,
        where:        where,
        allows:       allows,
        chosenOnly:   chosenOnly,
        chosenFolders: chosenFolders,
        chosenAbove:  chosenAbove,
        choose:       choose,
        unchoose:     unchoose,
        // for the Node tests
        pickResult:   pickResult,
        fromSearch:   fromSearch,
        addDetails:   addDetails,
        toMeta:       toMeta
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Tmdb;
