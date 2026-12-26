/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* A second way to play an HLS stream (issue #255).  The TV's own player
 * (AVPlay) refuses some streams outright; a 2019 set was seen to turn down
 * HEVC in fragmented MP4 with PLAYER_ERROR_NOT_SUPPORTED_FILE.  The browser
 * engine of the same TV can often play those through Media Source
 * Extensions, with HLS.js reading the playlists and handing the pieces to
 * a <video> element.  This file decides when that is worth trying and
 * loads HLS.js, which is not read until then; player.js does the playing. */
var HlsFallback = (function () {
    var SCRIPT = 'vendor/hls/hls.min.js';

    /* Only a refusal of the stream itself.  A connection that failed would
     * fail here as well, and the app has its own answer to that. */
    function wanted(reason) {
        return /NOT_SUPPORTED/i.test(String(reason || ''));
    }

    /* The highest picture Media Source Extensions takes.  Samsung's
     * specifications give Full HD for the sets up to 2019 (Tizen 5.0);
     * 2020 (Tizen 5.5) is kept with them, to be on the safe side.  0 is no
     * limit. */
    function maxHeight(tizenMajor) {
        return tizenMajor && tizenMajor < 6 ? 1080 : 0;
    }

    /* levels is HLS.js's list, lowest bitrate first.  The index to cap at so
     * that nothing above max is picked, or -1 when there is nothing to cap:
     * no limit, every level fits, or none does (then the stream is tried as
     * it is).  A level without a height counts as fitting. */
    function capIndex(levels, max) {
        if (!max || !levels || !levels.length) return -1;
        var top = -1, over = false;
        for (var i = 0; i < levels.length; i++) {
            if ((levels[i].height || 0) <= max) top = i;
            else over = true;
        }
        return over ? top : -1;
    }

    var waiting = null;             // callbacks while the script loads
    function load(cb) {
        if (typeof Hls !== 'undefined') { cb(null, Hls); return; }
        if (waiting) { waiting.push(cb); return; }
        waiting = [cb];
        function done(err) {
            var w = waiting || [];
            waiting = null;
            var lib = typeof Hls !== 'undefined' ? Hls : null;
            if (!err && !lib) err = new Error('HLS.js did not start');
            w.forEach(function (fn) { fn(err || null, lib); });
        }
        try {
            var s = document.createElement('script');
            s.src = SCRIPT;
            s.onload  = function () { done(null); };
            s.onerror = function () { done(new Error('HLS.js could not be read')); };
            document.head.appendChild(s);
        } catch (e) { done(e); }
    }

    return { wanted: wanted, maxHeight: maxHeight, capIndex: capIndex, load: load, SCRIPT: SCRIPT };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = HlsFallback;
