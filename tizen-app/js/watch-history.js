/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* watch-history.js — tracks which files were watched and where playback
 * stopped.
 *
 * Two localStorage maps, both carried by Settings → Backup:
 *   vlctv_watched_v1   uri → when the file was last watched to the end (ms)
 *   vlctv_resume_v1    uri → { pos, dur, ts }, the position to continue from
 * and a third that stays on the TV:
 *   vlctv_cleared_v1   uri → { x, xr }, when the file's history (x) or only
 *                      its position (xr) was last taken away on purpose
 * The third is for js/watch-sync.js (issue #217): history shared with
 * another TV is merged entry by entry, and without a note that a position
 * was cleared here the other TV's older copy would bring it back.
 * A file counts as watched when it plays to the end or is stopped after
 * 90 % (app.js makes that call).  Marking a file watched also clears its
 * resume position.  Positions are checkpointed every few seconds while
 * playing and saved on exit / standby.
 *
 * A file on a USB drive is stored under its path on the drive, without the
 * mount (UsbPaths.key): the TV mounts the same drive as USBDriveA1 one day
 * and USBDriveB1 the next, and history kept under the full path was lost
 * every time it did (issue #181).  Callers pass the file's URI as before;
 * entries stored under full paths by older versions are folded in when the
 * maps are read.
 *
 * ES5 on purpose, like the rest of the app. */

var WatchHistory = (function () {
    'use strict';

    var WATCHED_KEY = 'vlctv_watched_v1';
    var RESUME_KEY  = 'vlctv_resume_v1';
    var WATCHED_MAX = 500;
    var RESUME_MAX  = 200;
    var CLEARED_KEY = 'vlctv_cleared_v1';
    var CLEARED_MAX = 300;
    var RESUME_MIN_MS = 30000;   // positions in the first 30 s aren't worth resuming
    var WATCHED_FRACTION = 0.9;  // a file stopped past this fraction counts as watched

    // UsbPaths is a global in the app; a Node test requires this file bare.
    var paths = typeof UsbPaths !== 'undefined' ? UsbPaths
              : (typeof require === 'function' ? require('./usb-paths.js') : null);
    function keyOf(uri) { return paths && uri ? paths.key(uri) : uri; }
    function watchedTs(ts) { return ts; }
    function resumeTs(r) { return r && r.ts; }
    function clearedTs(c) { return c ? Math.max(c.x || 0, c.xr || 0) : 0; }
    var TS_OF = {};
    TS_OF[WATCHED_KEY] = watchedTs;
    TS_OF[RESUME_KEY]  = resumeTs;
    TS_OF[CLEARED_KEY] = clearedTs;

    function create(storage, now) {
        now = now || function () { return Date.now(); };

        function read(key) {
            var m;
            try { m = JSON.parse(storage.getItem(key) || '{}') || {}; }
            catch (e) { return {}; }
            return paths ? paths.foldKeys(m, TS_OF[key]) : m;
        }
        function write(key, m) {
            try { storage.setItem(key, JSON.stringify(m)); } catch (e) {}
        }
        /* Drop the oldest entries once the map passes its cap. */
        function trim(m, max, tsOf) {
            var keys = Object.keys(m);
            if (keys.length <= max) return;
            keys.sort(function (a, b) { return tsOf(m[a]) - tsOf(m[b]); })
                .slice(0, keys.length - max)
                .forEach(function (k) { delete m[k]; });
        }

        /* Note that uri's history ('x') or only its position ('xr') was
         * cleared now. */
        function noteCleared(uri, field) {
            var c = read(CLEARED_KEY), e = c[uri] || {};
            e[field] = now();
            c[uri] = e;
            trim(c, CLEARED_MAX, clearedTs);
            write(CLEARED_KEY, c);
        }
        /* Take uri's position away.  A finished file needs no note: its
         * watched mark already outdates the position. */
        function dropResume(uri, note) {
            var m = read(RESUME_KEY);
            if (!m[uri]) return;
            delete m[uri];
            write(RESUME_KEY, m);
            if (note) noteCleared(uri, 'xr');
        }

        function isWatched(uri) {
            return !!uri && !!read(WATCHED_KEY)[keyOf(uri)];
        }
        function markWatched(uri) {
            if (!uri) return;
            uri = keyOf(uri);
            dropResume(uri, false);   // a finished file starts from the beginning next time
            var w = read(WATCHED_KEY);
            w[uri] = now();
            trim(w, WATCHED_MAX, watchedTs);
            write(WATCHED_KEY, w);
        }

        function resumePosFor(uri) {
            var r = uri ? read(RESUME_KEY)[keyOf(uri)] : null;
            return (r && r.pos > RESUME_MIN_MS) ? r.pos : 0;
        }
        function saveResumePos(uri, timeMs, durMs) {
            if (!uri) return;
            uri = keyOf(uri);
            var m = read(RESUME_KEY);
            if (!timeMs || timeMs < RESUME_MIN_MS) {
                // Stopped near the start: drop any stale position.
                dropResume(uri, true);
                return;
            }
            m[uri] = { pos: Math.floor(timeMs), dur: Math.floor(durMs || 0), ts: now() };
            trim(m, RESUME_MAX, resumeTs);
            write(RESUME_KEY, m);
        }
        function clearResumePos(uri) {
            if (!uri) return;
            dropResume(keyOf(uri), true);
        }
        /* Remove the watched marks and resume positions of uris.  Return the
         * number of files that had either. */
        function forget(uris) {
            var w = read(WATCHED_KEY), r = read(RESUME_KEY), c = read(CLEARED_KEY), n = 0, t = now();
            for (var i = 0; i < uris.length; i++) {
                var u = keyOf(uris[i]);
                if (!w[u] && !r[u]) continue;
                n++;
                delete w[u]; delete r[u];
                c[u] = { x: t };
            }
            if (n) {
                trim(c, CLEARED_MAX, clearedTs);
                write(WATCHED_KEY, w); write(RESUME_KEY, r); write(CLEARED_KEY, c);
            }
            return n;
        }
        /* The same file under another URI from now on (issue #226): its
         * watched mark and position go along, unless the new URI has newer
         * ones of its own.  Return whether anything moved. */
        function move(from, to) {
            from = keyOf(from); to = keyOf(to);
            if (!from || !to || from === to) return false;
            var moved = false;
            [[WATCHED_KEY, watchedTs], [RESUME_KEY, resumeTs]].forEach(function (kt) {
                var m = read(kt[0]);
                if (!m[from]) return;
                if (!m[to] || (kt[1](m[from]) || 0) > (kt[1](m[to]) || 0)) m[to] = m[from];
                delete m[from];
                write(kt[0], m);
                moved = true;
            });
            return moved;
        }
        /* Return the stored keys starting with prefix (a folder's uri plus
         * "/"): files with history in that folder or its subfolders.  What
         * comes back is for forget(); a USB file's key is not its URI. */
        function urisUnder(prefix) {
            prefix = keyOf(prefix);
            var w = read(WATCHED_KEY), r = read(RESUME_KEY), seen = {}, out = [];
            [w, r].forEach(function (m) {
                Object.keys(m).forEach(function (u) {
                    if (u.indexOf(prefix) !== 0 || seen[u]) return;
                    seen[u] = true; out.push(u);
                });
            });
            return out;
        }
        /* Forget every uri under prefix.  Return the number of files
         * removed. */
        function forgetUnder(prefix) {
            return prefix ? forget(urisUnder(prefix)) : 0;
        }

        /* Everything stored, one entry per key, for js/watch-sync.js:
         * { w: watched at, r: { pos, dur, ts }, x: history cleared at,
         *   xr: position cleared at }, each only when there is one. */
        function entries() {
            var w = read(WATCHED_KEY), r = read(RESUME_KEY), c = read(CLEARED_KEY), out = {};
            function at(k) { return out[k] || (out[k] = {}); }
            Object.keys(w).forEach(function (k) { at(k).w = w[k]; });
            Object.keys(r).forEach(function (k) { at(k).r = r[k]; });
            Object.keys(c).forEach(function (k) {
                if (c[k].x)  at(k).x  = c[k].x;
                if (c[k].xr) at(k).xr = c[k].xr;
            });
            return out;
        }
        /* Store map's entries (the shape entries() returns) in place of
         * what is held for their keys; other keys are left alone. */
        function applyEntries(map) {
            var w = read(WATCHED_KEY), r = read(RESUME_KEY), c = read(CLEARED_KEY);
            Object.keys(map).forEach(function (k) {
                var e = map[k] || {};
                if (e.w) w[k] = e.w; else delete w[k];
                if (e.r) r[k] = { pos: e.r.pos, dur: e.r.dur, ts: e.r.ts }; else delete r[k];
                if (e.x || e.xr) {
                    c[k] = {};
                    if (e.x)  c[k].x  = e.x;
                    if (e.xr) c[k].xr = e.xr;
                } else delete c[k];
            });
            trim(w, WATCHED_MAX, watchedTs);
            trim(r, RESUME_MAX, resumeTs);
            trim(c, CLEARED_MAX, clearedTs);
            write(WATCHED_KEY, w); write(RESUME_KEY, r); write(CLEARED_KEY, c);
        }

        /* Read both maps once and answer from that copy while a folder is
         * drawn. */
        function snapshot() {
            var w = read(WATCHED_KEY), r = read(RESUME_KEY);

            /* Return { watched, progress, left, finished, lastTs } for uri.
             * progress is 0..1, or null if unknown; left is what remains
             * of a started file in ms, or null; lastTs is 0 if the file
             * was never played.  A resume entry is always newer than the
             * watched mark (markWatched deletes it), so when present it
             * determines progress and finished.  A position past
             * WATCHED_FRACTION counts as finished even without a watched
             * mark, e.g. when the TV was switched off during the credits. */
            function state(uri) {
                uri = keyOf(uri);
                var ts = w[uri] || 0, pos = r[uri] || null;
                var s = { watched: !!ts, progress: null, left: null, finished: !!ts && !pos,
                          lastTs: Math.max(ts, pos ? pos.ts || 0 : 0) };
                if (pos && pos.dur > 0) {
                    s.progress = Math.min(1, pos.pos / pos.dur);
                    s.left = Math.max(0, pos.dur - pos.pos);
                    s.finished = s.progress >= WATCHED_FRACTION;
                }
                return s;
            }

            /* Given a folder's playable uris in list order, return the one to
             * put the cursor on: the most recently played file, or the next
             * one if that file is finished.  Return null if none was played. */
            function continueAt(uris) {
                var best = -1, bestTs = 0;
                for (var i = 0; i < uris.length; i++) {
                    var ts = state(uris[i]).lastTs;
                    if (ts > bestTs) { bestTs = ts; best = i; }
                }
                if (best < 0) return null;
                if (state(uris[best]).finished && best + 1 < uris.length) best++;
                return uris[best];
            }

            return { state: state, continueAt: continueAt };
        }

        return {
            WATCHED_KEY: WATCHED_KEY, RESUME_KEY: RESUME_KEY, CLEARED_KEY: CLEARED_KEY,
            RESUME_MIN_MS: RESUME_MIN_MS, WATCHED_FRACTION: WATCHED_FRACTION,
            isWatched: isWatched, markWatched: markWatched,
            resumePosFor: resumePosFor, saveResumePos: saveResumePos, clearResumePos: clearResumePos,
            forget: forget, move: move, urisUnder: urisUnder, forgetUnder: forgetUnder, snapshot: snapshot,
            entries: entries, applyEntries: applyEntries
        };
    }

    var api = create(typeof localStorage !== 'undefined' ? localStorage : null);
    api.create = create;
    return api;
})();

// Ignored by the Tizen/browser build; lets Node tests require these helpers.
if (typeof module !== 'undefined' && module.exports) module.exports = WatchHistory;
