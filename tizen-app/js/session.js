/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* session.js: the place the app was at when the TV took it off screen (issue #219).
 *
 * A Samsung TV keeps an app that is off screen only as long as it has the
 * memory to spare.  Open another app and the TV may close this one without
 * a word; coming back then starts it from scratch, on its start screen, and
 * the folder that was open is several clicks away again.  The app cannot
 * prevent being closed.  What it can do is write down where it was when it
 * left the screen, and open there when it is started again soon after.
 *
 * Every screen reports itself with at(place).  A place is one of
 *   { kind: 'home' | 'favorites' | 'recent' | 'settings' | 'url' | 'servers' | 'usb-roots' }
 *   { kind: 'usb', path, root, rootPath }       a folder on local storage
 *   { kind: 'smb' | 'webdav', srv, path }       a folder on a saved server
 *   { kind: 'dlna', srv, srvName, control, path, name, above }
 *                                               a folder on a DLNA server, and
 *                                               the folders above it for Back
 * which for the folders is what a Favorites entry holds (js/favorites.js).
 *
 * save() runs when the app is hidden and stores the place with the time,
 * in localStorage under vlctv_session_v1.  clear() runs when the app is
 * shown again: it was not closed, nothing to restore.  end() runs when the
 * user closes the app: that is a goodbye, the next start is a fresh one.
 * take() runs once at start and hands back the place when it was stored
 * less than MAX_AGE_MS ago.  Later than that it is a new evening, and the
 * start screen from Settings is what the user expects.
 *
 * ES5 on purpose, like the rest of the app. */

var Session = (function () {
    'use strict';

    var KEY = 'vlctv_session_v1';
    var MAX_AGE_MS = 4 * 60 * 60 * 1000;
    var KINDS = ['home', 'favorites', 'recent', 'settings', 'url', 'servers', 'usb-roots',
                 'usb', 'smb', 'webdav', 'dlna'];

    function valid(p) {
        if (!p || typeof p !== 'object' || KINDS.indexOf(p.kind) < 0) return false;
        if (p.kind === 'usb') return typeof p.path === 'string' && !!p.path;
        if (p.kind === 'smb' || p.kind === 'webdav') return typeof p.path === 'string';
        if (p.kind === 'dlna') return typeof p.path === 'string' && !!p.path && typeof p.control === 'string' && !!p.control;
        return true;
    }

    function create(storage) {
        var place = null, ended = false;

        function drop() { try { if (storage) storage.removeItem(KEY); } catch (e) {} }

        function at(p) { place = valid(p) ? p : null; }
        function here() { return place; }
        function save(now) {
            if (ended) return;
            if (!place) { drop(); return; }
            try { storage.setItem(KEY, JSON.stringify({ ts: now, place: place })); } catch (e) {}
        }
        function clear() { drop(); }
        function end() { ended = true; drop(); }
        /* The stored place, once: whatever it was, it is gone afterwards. */
        function take(now) {
            var raw = null, v = null;
            try { raw = storage && storage.getItem(KEY); } catch (e) {}
            if (!raw) return null;
            drop();
            try { v = JSON.parse(raw); } catch (e) {}
            if (!v || typeof v.ts !== 'number' || !valid(v.place)) return null;
            var age = now - v.ts;
            if (age < 0 || age > MAX_AGE_MS) return null;
            return v.place;
        }

        return { at: at, here: here, save: save, clear: clear, end: end, take: take };
    }

    var api = create(typeof localStorage !== 'undefined' ? localStorage : null);
    api.create = create;
    api.KEY = KEY;
    api.MAX_AGE_MS = MAX_AGE_MS;
    return api;
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Session;
