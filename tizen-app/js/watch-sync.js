/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* watch-sync.js — watched marks and resume positions shared between TVs
 * (issue #217).
 *
 * With Settings → Share watched status between TVs on, every SMB share
 * carries its own history as tessel-watched.json at its top, next to where
 * a backup goes.  A second TV with the same share set up reads it and so
 * continues a film where the first one stopped.
 *
 * The file names a film by its path on the share, not by the URL this TV
 * plays it from: the URL holds the id this TV gave the server (and the
 * transcode server's address when one is paired), which no other TV has.
 *
 *   { "format": "tessel-watched", "version": 1, "updatedAt": "…",
 *     "files": { "/Series/a.mkv": { "w": ms, "r": { "pos", "dur", "ts" },
 *                                   "x": ms, "xr": ms } } }
 *   w   last watched to the end        x   history cleared on purpose
 *   r   the position to continue from  xr  only the position cleared
 *
 * Nothing is locked.  A sync reads the file, merges it with what this TV
 * holds, stores the result on the TV and writes the file back when it
 * differs.  The merge keeps the newest of each field and lets a later
 * watched mark or clearing outdate an older position, so two TVs writing
 * around the same time lose at most the update that came second, and get
 * it back on the next sync of the TV that made it.
 *
 * When it runs: on opening a folder on the share (at most every 30 s),
 * once a minute while a file from it plays, and when playback stops.
 *
 * ES5 on purpose, like the rest of the app. */

var WatchSync = (function () {
    'use strict';

    var FILE      = '/tessel-watched.json';
    var FORMAT    = 'tessel-watched';
    var VERSION   = 1;
    var FILES_MAX = 2000;                          // newest entries kept in the file
    var CLEARED_MAX_AGE_MS = 180 * 24 * 3600 * 1000;   // a clearing every TV has seen by now
    var BROWSE_EVERY_MS    = 30000;
    var PLAYING_EVERY_MS   = 60000;
    var BROWSE_WAIT_MS     = 2000;    // a folder is not held up longer than this
    var PUSH_DELAY_MS      = 1000;
    var WRITE_RETRY_MS     = 10 * 60000;   // after a share refused the file

    function num(v) { return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0; }
    function pos(r) {
        return r && typeof r === 'object' && num(r.ts) && num(r.pos)
            ? { pos: Math.floor(r.pos), dur: Math.floor(num(r.dur)), ts: r.ts } : null;
    }
    function entryTs(e) {
        return Math.max(e.w || 0, e.r ? e.r.ts : 0, e.x || 0, e.xr || 0);
    }

    /* One file's history from two sides, or null when nothing is left.
     * Clearings older than CLEARED_MAX_AGE_MS are dropped. */
    function mergeEntry(a, b, now) {
        a = a || {}; b = b || {};
        var w  = Math.max(num(a.w), num(b.w));
        var x  = Math.max(num(a.x), num(b.x));
        var xr = Math.max(num(a.xr), num(b.xr));
        var ra = pos(a.r), rb = pos(b.r);
        var r  = ra && rb ? (rb.ts > ra.ts ? rb : ra) : (ra || rb);
        var old = now - CLEARED_MAX_AGE_MS;
        var out = {}, any = false;
        if (w > x) { out.w = w; any = true; }
        if (r && r.ts > Math.max(w, x, xr)) { out.r = r; any = true; }
        if (x > old) { out.x = x; any = true; }
        if (xr > x && xr > old) { out.xr = xr; any = true; }
        return any ? out : null;
    }

    /* Two { path: entry } maps as one, keys sorted, the newest FILES_MAX
     * kept. */
    function mergeFiles(a, b, now) {
        var seen = {}, list = [];
        [a || {}, b || {}].forEach(function (m) {
            Object.keys(m).forEach(function (p) {
                if (seen[p]) return;
                seen[p] = true;
                var e = mergeEntry(a && a[p], b && b[p], now);
                if (e) list.push({ path: p, entry: e, ts: entryTs(e) });
            });
        });
        if (list.length > FILES_MAX) {
            list.sort(function (m, n) { return n.ts - m.ts; });
            list.length = FILES_MAX;
        }
        list.sort(function (m, n) { return m.path < n.path ? -1 : m.path > n.path ? 1 : 0; });
        var out = {};
        list.forEach(function (i) { out[i.path] = i.entry; });
        return out;
    }

    /* The files map in a tessel-watched.json.  Text that is not one gives
     * an empty map: the file is ours by name and gets written anew.  A file
     * from a newer Tessel throws (.code 'newer') so it is left alone. */
    function parse(text) {
        var o;
        try { o = JSON.parse(String(text || '').replace(/^﻿/, '')); } catch (e) { return {}; }
        if (!o || o.format !== FORMAT || !o.files || typeof o.files !== 'object') return {};
        if (o.version > VERSION) { var err = new Error('newer'); err.code = 'newer'; throw err; }
        return o.files;
    }
    function serialize(files, now) {
        return JSON.stringify({ format: FORMAT, version: VERSION,
                                updatedAt: new Date(now).toISOString(), files: files });
    }

    /* A file that isn't there yet, as opposed to a share that could not be
     * read: only the first may be answered by writing a new file. */
    function isMissing(err) {
        return /OBJECT_NAME_NOT_FOUND|0xc0000034/i.test((err && (err.detail || err.message)) || '');
    }

    /* deps: { history, smb, enabled(), now(), log(msg), setTimeout, clearTimeout }
     * smb needs readText, writeText, historyRef(uri) → { srv, path } | null
     * and historyKey(srv, path) → the uri this TV stores that file under. */
    function create(deps) {
        var lastSync = {}, busy = {}, again = {}, timers = {}, writeFailedAt = {};
        function log(m) { if (deps.log) deps.log(m); }

        /* What this TV holds for files on server id, by path.  A file may
         * be stored under more than one URL (straight and through the
         * transcode server); those are merged. */
        function localFiles(id, now) {
            var all = deps.history.entries(), out = {};
            Object.keys(all).forEach(function (k) {
                var ref = deps.smb.historyRef(k);
                if (!ref || ref.srv !== id) return;
                out[ref.path] = out[ref.path] ? (mergeEntry(out[ref.path], all[k], now) || {}) : all[k];
            });
            return out;
        }

        function sync(id, cb) {
            id = id || '';
            cb = cb || function () {};
            if (busy[id]) { again[id] = true; return cb(); }
            busy[id] = true;
            lastSync[id] = deps.now();
            function done() {
                busy[id] = false;
                if (again[id]) { again[id] = false; sync(id); }
                cb();
            }
            deps.smb.readText(id, FILE, function (err, text) {
                var remote = {};
                if (err) {
                    if (!isMissing(err)) { log('read failed, nothing changed: ' + err.message); return done(); }
                } else {
                    try { remote = parse(text); }
                    catch (e) { log('the file on the share is from a newer Tessel, left alone'); return done(); }
                }
                // Local history is read only now, and stored again before
                // anything else can run, so a position saved while the
                // share was being read is not lost.
                var now = deps.now();
                var onShare = mergeFiles(remote, null, now);
                var merged  = mergeFiles(localFiles(id, now), remote, now);
                var mine = {};
                Object.keys(merged).forEach(function (p) { mine[deps.smb.historyKey(id, p)] = merged[p]; });
                deps.history.applyEntries(mine);

                if (JSON.stringify(merged) === JSON.stringify(onShare)) return done();
                if (writeFailedAt[id] && now - writeFailedAt[id] < WRITE_RETRY_MS) return done();
                deps.smb.writeText(id, FILE, serialize(merged, now), function (e2) {
                    if (e2) { writeFailedAt[id] = deps.now(); log('write failed: ' + e2.message); }
                    else { delete writeFailedAt[id]; log('wrote ' + Object.keys(merged).length + ' file(s)' + (id ? ' [' + id + ']' : '')); }
                    done();
                });
            });
        }

        /* Before a folder on server id is drawn: bring the TV up to date,
         * then cb.  cb is not kept waiting longer than BROWSE_WAIT_MS. */
        function refresh(id, cb) {
            id = id || '';
            if (!deps.enabled() || deps.now() - (lastSync[id] || 0) < BROWSE_EVERY_MS) return cb();
            var called = false;
            function once() { if (called) return; called = true; deps.clearTimeout(t); cb(); }
            var t = deps.setTimeout(once, BROWSE_WAIT_MS);
            sync(id, once);
        }
        /* uri's history just changed for good (stopped, finished, started
         * over): put it on its share shortly. */
        function push(uri) {
            var ref = deps.enabled() ? deps.smb.historyRef(uri) : null;
            if (!ref) return;
            deps.clearTimeout(timers[ref.srv]);
            timers[ref.srv] = deps.setTimeout(function () { sync(ref.srv); }, PUSH_DELAY_MS);
        }
        /* uri is playing and its position was checkpointed: put it on its
         * share once a minute, so a TV switched off mid-film leaves a
         * position behind for the other one. */
        function progress(uri) {
            var ref = deps.enabled() ? deps.smb.historyRef(uri) : null;
            if (!ref || deps.now() - (lastSync[ref.srv] || 0) < PLAYING_EVERY_MS) return;
            sync(ref.srv);
        }

        return { sync: sync, refresh: refresh, push: push, progress: progress };
    }

    var inApp = typeof WatchHistory !== 'undefined' && typeof SMB !== 'undefined' && typeof Settings !== 'undefined';
    var api = inApp ? create({
        history: WatchHistory,
        smb:     SMB,
        enabled: function () { return !!Settings.get('sharedHistory'); },
        now:     function () { return Date.now(); },
        log:     function (m) { if (typeof Debug !== 'undefined' && Debug.send) Debug.send('WATCHSYNC', m); },
        setTimeout:   function (f, ms) { return setTimeout(f, ms); },
        clearTimeout: function (t) { clearTimeout(t); }
    }) : {};
    api.create = create;
    api.mergeEntry = mergeEntry;
    api.mergeFiles = mergeFiles;
    api.parse = parse;
    api.serialize = serialize;
    api.isMissing = isMissing;
    api.FILE = FILE;
    return api;
})();

// Ignored by the Tizen/browser build; lets Node tests require these helpers.
if (typeof module !== 'undefined' && module.exports) module.exports = WatchSync;
