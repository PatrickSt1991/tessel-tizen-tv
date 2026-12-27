/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */

/* durable-store.js: what the app remembers, kept through a crash.
 *
 * Everything Tessel remembers is in localStorage: settings, servers and
 * their passwords, favourites, what was watched and how far.  localStorage
 * looks written when setItem returns, but the browser engine puts it on
 * disk later: five seconds after the first change, then at most once a
 * minute.  An app the TV ends in between starts again with what was on
 * disk.  A viewer who set subtitles to Off and then had the app close by
 * itself found them on again (issue #273); a server added, a favourite or a
 * film marked watched in that last minute goes the same way.
 *
 * So every entry is also kept as a file in the app's own folder, which is
 * with the system as soon as it is closed.  The rest of the app does not
 * know: it goes on using localStorage, and this file, loaded before any
 * other, listens in on setItem, removeItem and clear.
 *
 *   - A change is written a quarter of a second later, one file per entry,
 *     so that an entry saved every few seconds (the resume position) does
 *     not rewrite all the others.
 *   - An index file says when each entry was last written.  localStorage
 *     holds the time of the last write it knows of.  At start, an entry
 *     whose file is newer than that is one localStorage lost, and is put
 *     back before anything reads it.  Normally that is one small read.
 *   - A TV without the file API, or a folder that cannot be written, is
 *     left as it was: localStorage alone.
 *
 * The debug log is not kept here: debug.js writes its own files, line by
 * line.  An entry of more than MAX_VALUE_CHARS is a cache and is left to
 * localStorage. */

var DurableStore = (function () {
    'use strict';

    var BASE            = 'wgt-private/tessel-kv';
    var STAMP_KEY       = 'tessel_store_at';
    var MAX_VALUE_CHARS = 1024 * 1024;
    var FLUSH_MS        = 250;
    var SCAN_MS         = 5000;

    var on = false, why = 'no file API on this TV';
    var index = {};             // key → { at } | { at, gone: 1 } | { at, big: 1 }
    var dirty = {}, flushTimer = null, lastAt = 0, restored = 0;
    var known = null;           // key → value, only where setItem cannot be listened in on
    var ls = null, rawSet = null, rawGet = null, rawRemove = null;   // localStorage, and it called directly

    function skip(key) {
        return key === STAMP_KEY || key.indexOf(STAMP_KEY + '_') === 0 || key.indexOf('vlctv_debuglog_v1') === 0;
    }
    function hash(s) {
        var h = 5381;
        for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
        return h.toString(36);
    }
    function fileOf(key) {
        return BASE + '-' + key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) + '-' + hash(key) + '.txt';
    }
    function put(path, text) {
        var h = tizen.filesystem.openFile(path, 'w');
        try { h.writeString(text); } finally { h.close(); }
    }
    function get(path) {
        var h = tizen.filesystem.openFile(path, 'r');
        try { return h.readString(); } finally { h.close(); }
    }
    function keysNow() {
        var out = [];
        for (var i = 0; i < ls.length; i++) {
            var k = ls.key(i);
            if (k != null && !skip(k)) out.push(k);
        }
        return out;
    }

    function note(key) {
        key = String(key);
        if (!on || skip(key)) return;
        dirty[key] = 1;
        if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    }
    /* What changed goes to its files, then the index, then the time into
     * localStorage, in that order: a crash in between leaves files that are
     * newer than localStorage knows, and those are put back, which changes
     * nothing. */
    function flush() {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (!on) return;
        var keys = Object.keys(dirty);
        if (!keys.length) return;
        dirty = {};
        try {
            var at = lastAt = Math.max(Date.now(), lastAt + 1);     // also when the TV's clock went back
            for (var i = 0; i < keys.length; i++) {
                var k = keys[i], v = rawGet(k);
                if (v === null)                        { put(fileOf(k), ''); index[k] = { at: at, gone: 1 }; }
                else if (v.length > MAX_VALUE_CHARS)   { put(fileOf(k), ''); index[k] = { at: at, big: 1 }; }
                else                                   { put(fileOf(k), v);  index[k] = { at: at }; }
            }
            put(BASE + '-index.json', JSON.stringify(index));
            rawSet(STAMP_KEY, String(at));
        } catch (e) {
            on = false;
            why = 'a write failed: ' + (e && (e.message || e.name) || e);
        }
    }

    /* Entries whose file is newer than localStorage knows of: lost by it. */
    function putBack() {
        var stamp = Number(rawGet(STAMP_KEY)) || 0;
        lastAt = stamp;
        for (var k in index) {
            var e = index[k];
            if (!e || typeof e !== 'object' || skip(k)) continue;
            if (e.at > lastAt) lastAt = e.at;
            if (!(e.at > stamp) || e.big) continue;
            try {
                if (e.gone) {
                    if (rawGet(k) !== null) { rawRemove(k); restored++; }
                } else {
                    var v = get(fileOf(k));
                    if (v !== rawGet(k)) { rawSet(k, v); restored++; }
                }
            } catch (err) {}
        }
        if (lastAt > stamp) { try { rawSet(STAMP_KEY, String(lastAt)); } catch (err2) {} }
    }

    /* setItem, removeItem and clear of localStorage, listened in on.  False
     * where the engine does not let its Storage be wrapped; then the
     * entries are looked through every few seconds instead. */
    function listenIn() {
        var seen = false, probing = false;
        try {
            var proto = Object.getPrototypeOf(ls);
            var set = proto && proto.setItem, remove = proto && proto.removeItem, clear = proto && proto.clear;
            // Only a Storage of its own kind: never Object.prototype.
            if (!proto || proto === Object.prototype || typeof set !== 'function' || typeof remove !== 'function') return false;
            proto.setItem = function (k, v) {
                var r = set.call(this, k, v);
                if (this === ls) { if (probing) seen = true; else note(k); }
                return r;
            };
            proto.removeItem = function (k) {
                var r = remove.call(this, k);
                if (this === ls && !probing) note(k);
                return r;
            };
            if (typeof clear === 'function') proto.clear = function () {
                var had = this === ls ? keysNow() : [];
                var r = clear.call(this);
                had.forEach(note);
                return r;
            };
            probing = true;
            ls.setItem(STAMP_KEY + '_probe', '1');
            ls.removeItem(STAMP_KEY + '_probe');
            probing = false;
            if (!seen) { proto.setItem = set; proto.removeItem = remove; if (typeof clear === 'function') proto.clear = clear; }
        } catch (e) { probing = false; seen = false; }
        return seen;
    }
    function scan() {
        if (!on) return;
        var now = {}, keys = keysNow(), k;
        for (var i = 0; i < keys.length; i++) {
            k = keys[i];
            now[k] = rawGet(k);
            if (now[k] !== known[k]) note(k);
        }
        for (k in known) if (!(k in now)) note(k);
        known = now;
    }

    function start() {
        try {
            if (typeof localStorage === 'undefined' || !localStorage) { why = 'no localStorage'; return; }
            ls = localStorage;
            rawGet    = function (k)    { return ls.getItem(k); };
            rawSet    = function (k, v) { ls.setItem(k, v); };
            rawRemove = function (k)    { ls.removeItem(k); };
            if (typeof tizen === 'undefined' || !tizen.filesystem || typeof tizen.filesystem.openFile !== 'function') return;

            try { index = JSON.parse(get(BASE + '-index.json')); } catch (e) { index = null; }
            if (!index || typeof index !== 'object') index = {};
            put(BASE + '-index.json', JSON.stringify(index));       // can it be written at all?
            if (get(BASE + '-index.json') !== JSON.stringify(index)) { why = 'the app folder does not read back what is written'; return; }

            putBack();
            on = true;
            var heard = listenIn();
            // What is in localStorage and in no file yet: all of it, the first time.
            keysNow().forEach(function (k) { if (!index[k] || index[k].gone) note(k); });
            if (!heard) {
                known = {};
                keysNow().forEach(function (k) { known[k] = rawGet(k); });
                setInterval(scan, SCAN_MS);
            }
            why = heard ? '' : 'looked through every ' + (SCAN_MS / 1000) + ' s';
            if (typeof document !== 'undefined' && document.addEventListener) {
                document.addEventListener('visibilitychange', function () { if (known) scan(); flush(); });
            }
            if (typeof window !== 'undefined' && window.addEventListener) {
                window.addEventListener('pagehide', function () { if (known) scan(); flush(); });
            }
        } catch (e) {
            on = false;
            why = 'not started: ' + (e && (e.message || e.name) || e);
        }
    }
    start();

    /* One phrase for the first line of the debug log. */
    function status() {
        if (!on) return 'storage in localStorage only (' + why + ')';
        return 'storage also kept in files' + (why ? ' (' + why + ')' : '') +
               (restored ? ', ' + restored + ' entr' + (restored === 1 ? 'y' : 'ies') +
                           ' put back that localStorage had lost' : '');
    }

    return {
        status:   status,
        flush:    function () { if (known) scan(); flush(); },
        restored: function () { return restored; },
        get on() { return on; }
    };
})();

// Ignored by the Tizen/browser build; lets the Node tests load it.
if (typeof module !== 'undefined' && module.exports) module.exports = DurableStore;
