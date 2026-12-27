/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* ass-render.js — full ASS typesetting through libass (issue #241).
 *
 * The player's own ASS painting keeps colours, bold/italic and the
 * top/middle/bottom place of a line (ass-style.js).  Positions, fonts,
 * karaoke, fades and moving text need a real ASS renderer.  With
 * Settings → Subtitles → ASS subtitles on "Full typesetting", an ASS track
 * is drawn by libass instead: JASSUB (vendor/jassub) runs it in a worker
 * and paints a canvas that lies over the video.
 *
 * Nothing of it is loaded until such a track is shown.  If it can't be
 * started on a TV (no WebAssembly, the worker refused, no answer), start()'s
 * onFail runs once and wanted() is false for the rest of the session, so the
 * player goes back to its own painting.
 *
 * There is no <video> to follow on AVPlay, so nothing here leans on
 * JASSUB's own timing: the player tells the time a few times a second
 * (sync), this module counts on from there, speed and pause included, and
 * asks the worker for one frame at a time.  A frame is only asked for when
 * the last one has come back, so a TV that can't keep up draws fewer frames
 * instead of falling behind. */
var AssRender = (function () {
    'use strict';

    var DIR = 'vendor/jassub/';
    var READY_WAIT_MS = 20000;      // the first start compiles 2 MB of WebAssembly
    var DRIFT_S       = 0.3;        // the player's time wins when this clock is that far off
    var BUSY_MAX_MS   = 3000;       // a frame that never came back stops holding up the next
    var STATS_MS      = 10000;
    var LATE_FONT_MS  = 10000;      // fonts the worker fetches itself come in after the first frame
    var FPS           = 30;

    var inst = null, canvas = null, ready = false, token = 0;
    var lib = '';                   // '', 'loading', 'ready', 'failed'
    var libWaiting = [];
    var broken = false;
    var pendingFonts = [], pendingContent = null;
    var clock = null;               // { t, at, paused, rate }: where playback was, and when
    var busy = false, busyAt = 0, lastAsked = -1, tick = null;
    var frames = 0, skipped = 0, statsTimer = null, readyTimer = null;
    var readyAt = 0;
    /* What the running renderer was started with, to start it again with
     * the Japanese font when Japanese text turns up later (see setContent). */
    var current = null;             // { rect, fonts, onFail, cjk }

    /* libass falls back to one font for every character the line's own font
     * lacks.  Liberation Sans has no Japanese, so kana and kanji came out as
     * empty boxes (issue #241).  A script with such text gets Noto Sans JP
     * (cjk.woff2, 3 MB) as that font instead; the rest never loads it. */
    var CJK_FONT = 'noto sans jp';
    var CJK_RE = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;
    function hasCjk(text) { return CJK_RE.test(String(text || '')); }

    function dbg(m)  { if (typeof Debug !== 'undefined') Debug.player('ASS: ' + m); }
    function warn(m) { if (typeof Debug !== 'undefined') Debug.warn('ASS: ' + m); }

    function supported() {
        return typeof document !== 'undefined' && typeof Worker !== 'undefined' &&
               typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
    }
    function chosen() { return typeof Settings !== 'undefined' && Settings.get('subtitleAss') === 'full'; }
    /* Whether an ASS track should come here rather than to the player's own painting. */
    function wanted() { return chosen() && supported() && !broken; }

    function url(name) {
        try { return new URL(DIR + name, document.baseURI || location.href).href; }
        catch (e) { return DIR + name; }
    }

    function loadLib(cb) {
        if (lib === 'ready')  { cb(null); return; }
        if (lib === 'failed') { cb(new Error('renderer did not load')); return; }
        libWaiting.push(cb);
        if (lib === 'loading') return;
        lib = 'loading';
        function done(err) {
            lib = err ? 'failed' : 'ready';
            var all = libWaiting; libWaiting = [];
            all.forEach(function (w) { w(err); });
        }
        var s = document.createElement('script');
        s.src = DIR + 'jassub.umd.js';
        // An engine too old for its syntax loads the file and defines nothing.
        s.onload  = function () { done(typeof JASSUB === 'function' ? null : new Error('renderer not understood by this TV')); };
        s.onerror = function () { done(new Error('renderer file missing')); };
        (document.head || document.body).appendChild(s);
    }

    /* ── ASS text out of an MKV track ───────────────────────────────── */

    function assTime(ms) {
        var cs = Math.max(0, Math.floor(ms / 10));
        var h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100;
        return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s + '.' + (c < 10 ? '0' : '') + c;
    }
    var EVENTS_FORMAT = 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
    /* A whole .ass file from what an MKV keeps of one: the script's header
     * (the track's CodecPrivate) and its lines, each { start, end (ms), raw }
     * with raw as Matroska stores a line:
     *   ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
     * The lines go out in ReadOrder, the order they had in the script, which
     * is what decides who is drawn on top where two overlap. */
    function buildAss(header, lines) {
        var head = String(header || '').replace(/^﻿/, '').replace(/\r/g, '').replace(/\u0000+$/, '').replace(/\s+$/, '');
        var ev = /^\[events\]\s*$/im.exec(head);
        if (!ev) head += '\n\n[Events]\n' + EVENTS_FORMAT;
        else if (!/^format\s*:/im.test(head.slice(ev.index))) head += '\n' + EVENTS_FORMAT;
        var rows = [];
        (lines || []).forEach(function (l, i) {
            var raw = String(l.raw || '');
            var a = raw.indexOf(','), b = raw.indexOf(',', a + 1);
            if (a < 0 || b < 0) return;
            var order = parseInt(raw.slice(0, a), 10);
            rows.push({ order: isNaN(order) ? i : order, i: i,
                        text: 'Dialogue: ' + (raw.slice(a + 1, b).replace(/^\s*Marked\s*=\s*/i, '') || '0') + ',' +
                              assTime(l.start) + ',' + assTime(l.end) + ',' + raw.slice(b + 1).replace(/[\r\n]+/g, '\\N') });
        });
        rows.sort(function (x, y) { return x.order - y.order || x.i - y.i; });
        return head + '\n' + rows.map(function (r) { return r.text; }).join('\n') + '\n';
    }

    /* Where the picture is on the screen: an ASS script places its lines on
     * the video frame, not on the black bars beside it.  frameAspect is the
     * video's width / height; fill is true when the picture is stretched or
     * cropped to the whole screen. */
    function videoRect(frameAspect, screenW, screenH, fill) {
        var w = screenW, h = screenH;
        if (!fill && frameAspect > 0 && screenW > 0 && screenH > 0) {
            if (frameAspect > screenW / screenH) h = Math.round(screenW / frameAspect);
            else                                 w = Math.round(screenH * frameAspect);
        }
        return { x: Math.round((screenW - w) / 2), y: Math.round((screenH - h) / 2), w: w, h: h };
    }

    /* ── the renderer ───────────────────────────────────────────────── */

    function place(rect) {
        if (!canvas) return;
        canvas.style.left = rect.x + 'px'; canvas.style.top = rect.y + 'px';
        canvas.style.width = rect.w + 'px'; canvas.style.height = rect.h + 'px';
    }

    /* opts: { content (the .ass text), fonts ([Uint8Array]), rect ({x,y,w,h}),
     * onReady (optional: the renderer is up and has been asked for its first frame) }.
     * onFail(reason) runs at most once, when the renderer can't be used. */
    function start(opts, onFail) {
        stop();
        var my = ++token;
        var cjk = hasCjk(opts.content);
        current = { rect: opts.rect || null, fonts: (opts.fonts || []).slice(), onFail: onFail, cjk: cjk,
                    onReady: opts.onReady || null };
        pendingContent = null;
        pendingFonts = [];

        function fail(why) {
            if (my !== token) return;
            broken = true;
            warn('full typesetting is off for this session: ' + why);
            stop();
            if (typeof onFail === 'function') onFail(why);
        }
        if (!supported()) { setTimeout(function () { fail('no WebAssembly or no workers on this TV'); }, 0); return; }

        var rect = opts.rect || videoRect(0, window.innerWidth || 1920, window.innerHeight || 1080, true);
        loadLib(function (err) {
            if (my !== token) return;
            if (err) { fail(err.message); return; }
            try {
                canvas = document.createElement('canvas');
                canvas.id = 'ass-canvas';
                canvas.width = rect.w; canvas.height = rect.h;
                place(rect);
                var over = document.getElementById('subtitle-overlay');
                if (over && over.parentNode) over.parentNode.insertBefore(canvas, over);
                else document.body.appendChild(canvas);

                var fonts = {};
                fonts['liberation sans'] = url('default.woff2');
                fonts[CJK_FONT] = url('cjk.woff2');     // loaded only when asked for
                inst = new JASSUB({
                    canvas:         canvas,
                    subContent:     opts.content || '[Script Info]\n',
                    fonts:          opts.fonts || [],
                    workerUrl:      url('tessel-worker.js'),
                    wasmUrl:        url('jassub-worker.wasm'),
                    modernWasmUrl:  url('jassub-worker-modern.wasm'),
                    availableFonts: fonts,
                    fallbackFont:   cjk ? CJK_FONT : 'liberation sans',
                    useLocalFonts:  false,
                    onDemandRender: false       // that follows a <video>; frames are asked for below
                });
                // Without a <video>, resize() takes the frame size from these.
                inst._videoWidth = rect.w; inst._videoHeight = rect.h;
            } catch (e) { fail(e && e.message || String(e)); return; }

            var mine = inst;
            // Frames drawn, for the log: how well a TV keeps up is the open question.
            var draw = mine._render, idle = mine._unbusy;
            mine._render = function (data) { frames++; busy = false; return draw.call(mine, data); };
            // "Nothing changed since the last frame": the worker's other answer.
            mine._unbusy = function () { busy = false; return idle.call(mine); };
            mine.addEventListener('error', function (ev) {
                if (inst !== mine) return;
                fail((ev && ev.error && ev.error.message) || (ev && ev.message) || 'renderer error');
            });
            mine.addEventListener('ready', function () {
                if (inst !== mine) return;
                clearTimeout(readyTimer); readyTimer = null;
                ready = true;
                dbg('renderer ready, ' + rect.w + 'x' + rect.h + (JASSUB._supportsSIMD ? ', SIMD build' : '') +
                    (cjk ? ', Japanese fallback font' : ''));
                try { mine.resize(rect.w, rect.h, rect.y, rect.x); } catch (e) { warn('resize: ' + e.message); }
                if (pendingContent != null) { mine.setTrack(pendingContent); pendingContent = null; }
                pendingFonts.forEach(function (f) { mine.addFont(f); });
                pendingFonts = [];
                busy = false; lastAsked = -1;
                readyAt = Date.now();
                tick = setInterval(frame, Math.round(1000 / FPS));
                frame();
                if (typeof opts.onReady === 'function') { try { opts.onReady(); } catch (e) {} }
            });
            readyTimer = setTimeout(function () { if (inst === mine && !ready) fail('no answer from the renderer'); }, READY_WAIT_MS);
            frames = 0; skipped = 0;
            statsTimer = setInterval(function () {
                if (clock && !clock.paused)
                    dbg(frames + ' frames drawn in ' + (STATS_MS / 1000) + ' s' +
                        (skipped ? ', ' + skipped + ' not asked for (still drawing the one before)' : ''));
                frames = 0; skipped = 0;
            }, STATS_MS);
        });
    }

    function timeNow() {
        if (!clock) return 0;
        return clock.paused ? clock.t : clock.t + (Date.now() - clock.at) / 1000 * clock.rate;
    }
    /* One frame, for where playback is now.  While paused the same moment
     * is asked for once, unless again is set (the track or the canvas changed). */
    function frame(again) {
        if (!inst || !ready || !clock) return;
        var t = timeNow();
        /* Except in the first seconds: the fallback font arrives after the
         * first frame, and a paused picture would keep the boxes drawn
         * without it.  The worker answers "nothing changed" when so. */
        if (clock.paused && t === lastAsked && again !== true && Date.now() - readyAt > LATE_FONT_MS) return;
        if (busy && Date.now() - busyAt < BUSY_MAX_MS) { if (!clock.paused) skipped++; return; }
        busy = true; busyAt = Date.now(); lastAsked = t;
        inst.sendMessage('demand', { time: t });
    }

    /* The track's text again: an MKV track is read while it plays, and more
     * of its lines have come in. */
    function setContent(text) {
        if (!inst) return;
        /* Japanese lines among the ones read since: the fallback font is
         * chosen at start, so start again with it. */
        if (current && !current.cjk && hasCjk(text)) {
            var c = current;
            dbg('Japanese text in the track, starting again with the Japanese fallback font');
            start({ content: text, rect: c.rect, fonts: c.fonts, onReady: c.onReady }, c.onFail);
            return;
        }
        if (!ready) { pendingContent = text; return; }
        inst.setTrack(text);
        lastAsked = -1;
    }
    /* Fonts the file carries (an MKV's attachments), as Uint8Arrays. */
    function addFonts(list) {
        if (!inst || !list) return;
        if (current) current.fonts = current.fonts.concat(list);
        list.forEach(function (f) { if (ready) inst.addFont(f); else pendingFonts.push(f); });
        lastAsked = -1;
    }
    /* Where playback is: t in seconds.  Called a few times a second.  While
     * it plays on as expected the clock here is left alone: the player's
     * time comes in steps, and following every one would make moving text
     * jerk. */
    function sync(t, paused, rate) {
        if (!inst) return;
        rate = rate > 0 ? rate : 1;
        paused = !!paused;
        if (clock && clock.paused === paused && clock.rate === rate &&
            Math.abs(t - timeNow()) < (paused ? 0.001 : DRIFT_S)) return;
        clock = { t: t, at: Date.now(), paused: paused, rate: rate };
        frame();
    }
    function setRect(rect) {
        if (!inst || !canvas || !rect) return;
        if (current) current.rect = rect;
        if (!ready) return;
        inst._videoWidth = rect.w; inst._videoHeight = rect.h;
        try { inst.resize(rect.w, rect.h, rect.y, rect.x); } catch (e) {}
        place(rect);
        lastAsked = -1;
    }
    function stop() {
        ++token;
        clearTimeout(readyTimer); readyTimer = null;
        clearInterval(statsTimer); statsTimer = null;
        clearInterval(tick); tick = null;
        busy = false; lastAsked = -1;
        if (inst) { try { inst.destroy(); } catch (e) {} }
        if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
        inst = null; canvas = null; ready = false; clock = null;
        pendingContent = null; pendingFonts = [];
        current = null;
    }

    return {
        wanted:     wanted,
        supported:  supported,
        active:     function () { return !!inst; },
        start:      start,
        setContent: setContent,
        addFonts:   addFonts,
        sync:       sync,
        setRect:    setRect,
        stop:       stop,
        buildAss:   buildAss,     // these three also for the Node tests
        videoRect:  videoRect,
        hasCjk:     hasCjk
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AssRender;
