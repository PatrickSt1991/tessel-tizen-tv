/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* An ASS track of an MKV starts on the TV's own decoder and is read out of
 * the file behind its back.  With Full typesetting on, libass used to take
 * over only once the whole track was in: about seven seconds from a USB
 * drive, during which the decoder drew the typeset script as plain lines
 * (issue #241).  It now takes over with the first lines read, and hands the
 * track back to the decoder if the read fails.
 *
 * The player runs here against stand-ins for AVPlay, the MKV reader and the
 * renderer; the test plays the reader's part by hand. */

var assert = require('assert');
var test   = require('node:test');

function fakeEl() {
    var classes = {}, text = '';
    var el = {
        children: [], style: {},
        classList: {
            add:      function (c) { classes[c] = true; },
            remove:   function (c) { delete classes[c]; },
            contains: function (c) { return !!classes[c]; },
            toggle:   function (c, on) { if (on) classes[c] = true; else delete classes[c]; }
        },
        appendChild: function (c) { el.children.push(c); return c; },
        removeChild: function () {},
        querySelectorAll: function (sel) {
            var want = sel.slice(1);
            return el.children.filter(function (c) {
                return (' ' + c.className + ' ').indexOf(' ' + want + ' ') >= 0;
            });
        },
        querySelector: function (sel) { return el.querySelectorAll(sel)[0] || null; }
    };
    Object.defineProperty(el, 'textContent', {
        get: function () { return text; },
        set: function (v) { text = String(v); el.children.length = 0; }
    });
    el.className = '';
    return el;
}
var overlay = fakeEl();
overlay.classList.add('hidden');
var els = { 'subtitle-overlay': overlay };
global.document = {
    getElementById: function (id) { return els[id] || (els[id] = fakeEl()); },
    createElement:  function () { return fakeEl(); }
};
global.window = { innerWidth: 1920, innerHeight: 1080 };
global.I18n = { t: function (key) { return key; } };
global.AssStyle = require('../../tizen-app/js/ass-style.js');

/* AVPlay: every call is accepted; the ones the test reads are recorded. */
var avCalls, nativeSub;
var avState = 'PLAYING', avTime = 0;
var avKnown = {
    setListener:      function (l) { nativeSub = l.onsubtitlechange; },
    prepareAsync:     function (ok) { ok(); },
    getState:         function () { return avState; },
    play:             function () { avState = 'PLAYING'; },
    pause:            function () { avState = 'PAUSED'; },
    getCurrentTime:   function () { return avTime; },
    getDuration:      function () { return 1800000; },
    getTotalTrackInfo: function () { return []; },
    getCurrentStreamInfo: function () { return []; }
};
global.webapis = { avplay: new Proxy({}, {
    get: function (_, name) {
        return function () {
            avCalls.push([name].concat([].slice.call(arguments)));
            return avKnown[name] ? avKnown[name].apply(null, arguments) : undefined;
        };
    }
}) };

/* The MKV reader: one ASS track, and a read that waits for the test. */
var ASS_HEADER = '[Script Info]\nScriptType: v4.00+\n\n[Events]\n' +
                 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
var reads, fontReads, slowFonts = false;
global.MkvSubs = {
    isSubtitleTrack:     function (t) { return t.type === 17; },
    isTextSubtitleTrack: function () { return true; },
    listTracks: function (src, cb) {
        cb(null, [{ number: 3, type: 17, codec: 'S_TEXT/ASS', lang: 'eng', priv: ASS_HEADER }], { size: 1 });
    },
    readFonts: function (src, layout, cb) {
        fontReads.push(cb);
        if (!slowFonts) cb(null, []);
    },
    extractTrack: function (src, num, opts, cb) {
        var read = { num: num, opts: opts, cb: cb, cancelled: false };
        reads.push(read);
        return { cancel: function () { read.cancelled = true; } };
    }
};
/* What the reader does with a batch: the cues and the script lines go into
 * the caller's own arrays, then it says how far it is. */
function deliver(read, from, to, total) {
    for (var i = from; i < to; i++) {
        read.opts.cues.push({ start: i, end: i + 1, text: 'line ' + i });
        if (read.opts.ass) read.opts.ass.lines.push({ start: i * 1000, end: i * 1000 + 900, raw: i + ',0,Default,,0,0,0,,line ' + i });
    }
    read.opts.onCues(to, total);
}

/* The renderer: on or off as the setting would have it. */
var fullTypesetting, render;
global.AssRender = {
    wanted:     function () { return fullTypesetting; },
    buildAss:   function (header, lines) { return header + lines.map(function (l) { return 'Dialogue: ' + l.raw; }).join('\n'); },
    videoRect:  function (f, w, h) { return { x: 0, y: 0, w: w, h: h }; },
    start:      function (opts) { render.started.push(opts.content); render.fonts = opts.fonts; render.on = true; render.ready = opts.onReady; },
    stop:       function () { render.on = false; },
    setContent: function (text) { render.sent.push(text); },
    addFonts:   function (list) { render.added.push(list); },
    setRect:    function () {},
    sync:       function () {},
    hasCjk:     function (text) { return /[\u3040-\u30ff\u4e00-\u9fff]/.test(String(text)); }
};

var Player = require('../../tizen-app/js/player.js');

var ROW = { index: 'embed:0', mkvTrack: 3, baseName: 'ENG', lang: 'eng' };
function shown() { return !overlay.classList.contains('hidden'); }
function called(name) { return avCalls.filter(function (c) { return c[0] === name; }); }
function last(name) { var c = called(name); return c.length ? c[c.length - 1] : null; }

/* A file opened and the preferred track picked, as auto-play does. */
function openAndPick(t, full, fontsSlow) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(function () { Player.stop(); });
    avCalls = []; reads = []; fontReads = []; nativeSub = null;
    avState = 'PLAYING'; avTime = 0;
    render = { started: [], sent: [], added: [], fonts: null, on: false };
    fullTypesetting = full;
    slowFonts = !!fontsSlow;
    Player.open('http://nas.local/One Pace 01.mkv', {});
    assert.strictEqual(Player.setSubtitleTrack(ROW), 'native');
    assert.strictEqual(reads.length, 1, 'the track is read out of the file behind the decoder');
}

test('until anything is read, the TV decoder paints the track', function (t) {
    openAndPick(t, true);
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), true);
    assert.strictEqual(render.started.length, 0);
});

test('full typesetting takes over with the first lines read, not the last (issue #241)', function (t) {
    openAndPick(t, true);
    nativeSub(3000, 'a sign', 0);
    deliver(reads[0], 0, 24, 2069);

    assert.strictEqual(render.started.length, 1, 'the renderer starts on the first batch');
    assert.ok(/line 23/.test(render.started[0]), 'with the lines read so far');
    assert.strictEqual(shown(), false, 'the decoder\'s plain line is taken down');
    assert.deepStrictEqual(last('setSilentSubtitle'), ['setSilentSubtitle', true]);

    nativeSub(3000, 'another sign', 0);
    assert.strictEqual(shown(), false, 'and the decoder paints no more of them');
});

test('the lines read after the start follow within half a second', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 2069);
    deliver(reads[0], 24, 300, 2069);
    t.mock.timers.tick(500);
    assert.strictEqual(render.sent.length, 1);
    assert.ok(/line 299/.test(render.sent[0]));
});

test('a read that fails after the takeover gives the track back to the decoder', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 2069);
    reads[0].cb(new Error('range read failed'), { cues: reads[0].opts.cues, expected: 2069 });

    assert.strictEqual(render.on, false, 'the renderer is stopped');
    assert.deepStrictEqual(last('setSilentSubtitle'), ['setSilentSubtitle', false]);
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), true, 'the decoder paints again');
});

test('so does one that ends with holes in the script', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 2069);
    reads[0].cb(null, { cues: reads[0].opts.cues, expected: 2069 });
    assert.strictEqual(render.on, false);
    assert.deepStrictEqual(last('setSilentSubtitle'), ['setSilentSubtitle', false]);
});

test('a script read whole is whole, however few of its lines make a cue', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 100);
    // The other 76 lines are signs that are only a drawing: script lines, no cues.
    for (var i = 24; i < 100; i++)
        reads[0].opts.ass.lines.push({ start: i * 1000, end: i * 1000 + 900, raw: i + ',0,Sign,,0,0,0,,{\\p1}m 0 0 l 9 0 9 9{\\p0}' });
    reads[0].opts.onCues(24, 100);
    reads[0].cb(null, { cues: reads[0].opts.cues, expected: 100, read: 100 });

    assert.strictEqual(render.on, true, 'the renderer keeps the track');
    assert.deepStrictEqual(last('setSilentSubtitle'), ['setSilentSubtitle', true],
                           'the decoder is not given it back');
});

test('Japanese among the lines read later is sent on at once, not at the next round', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 2069);
    deliver(reads[0], 24, 48, 2069);
    t.mock.timers.tick(500);
    assert.strictEqual(render.sent.length, 1, 'the first round');

    reads[0].opts.ass.lines.push({ start: 60000, end: 62000, raw: '48,0,Default,,0,0,0,,\u30ef\u30f3\u30d4\u30fc\u30b9' });
    reads[0].opts.onCues(49, 2069);
    t.mock.timers.tick(250);
    assert.strictEqual(render.sent.length, 2, 'not two seconds later');
    assert.ok(/\u30ef\u30f3\u30d4\u30fc\u30b9/.test(render.sent[1]));

    deliver(reads[0], 49, 73, 2069);
    t.mock.timers.tick(250);
    assert.strictEqual(render.sent.length, 2, 'the lines after it wait for their round again');
});

test('a whole read leaves the renderer on the track', function (t) {
    openAndPick(t, true);
    deliver(reads[0], 0, 24, 48);
    deliver(reads[0], 24, 48, 48);
    reads[0].cb(null, { cues: reads[0].opts.cues, expected: 48 });
    assert.strictEqual(render.on, true);
    assert.strictEqual(render.started.length, 1, 'started once, not again at the end');
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), false);
});

test('with the simple setting the decoder keeps the track until all of it is read', function (t) {
    openAndPick(t, false);
    deliver(reads[0], 0, 24, 48);
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), true, 'a first batch changes nothing');
    assert.strictEqual(called('setSilentSubtitle').filter(function (c) { return c[1] === true; }).length, 0);

    deliver(reads[0], 24, 48, 48);
    reads[0].cb(null, { cues: reads[0].opts.cues, expected: 48 });
    assert.deepStrictEqual(last('setSilentSubtitle'), ['setSilentSubtitle', true], 'the whole track takes over');
    assert.strictEqual(render.started.length, 0, 'painted as cues, not by the renderer');
});

/* The file's fonts.  Read only once the renderer was up, they came in two to
 * seven seconds after it from a USB hard disk: signs in the fallback font
 * until then, and a dozen fonts added to a running renderer. */
var FONT = { name: 'sign.ttf', data: new Uint8Array([1, 2, 3]) };

test('the fonts are read with the header, before any line of the track (issue #241)', function (t) {
    openAndPick(t, true, true);
    assert.strictEqual(fontReads.length, 1, 'the read is on its way before the renderer is');
    assert.strictEqual(render.started.length, 0);
});

test('not for a viewer on the simple setting', function (t) {
    openAndPick(t, false, true);
    assert.strictEqual(fontReads.length, 0);
});

test('the takeover waits for fonts that are on their way, and starts with them', function (t) {
    openAndPick(t, true, true);
    deliver(reads[0], 0, 24, 2069);
    assert.strictEqual(render.started.length, 0, 'not ahead of the fonts');
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), true, 'the decoder paints meanwhile');

    fontReads[0](null, [FONT]);
    assert.strictEqual(render.started.length, 1, 'the fonts are in: the renderer starts, no batch needed');
    assert.deepStrictEqual(render.fonts, [FONT.data], 'with the fonts from its first frame');
    assert.strictEqual(render.added.length, 0, 'none added afterwards');
    assert.strictEqual(shown(), false);
});

test('fonts that take too long are not waited for', function (t) {
    openAndPick(t, true, true);
    deliver(reads[0], 0, 24, 2069);
    t.mock.timers.tick(4000);
    deliver(reads[0], 24, 48, 2069);
    assert.strictEqual(render.started.length, 1, 'the next batch starts the renderer without them');
    assert.deepStrictEqual(render.fonts, []);

    fontReads[0](null, [FONT]);
    assert.deepStrictEqual(render.added, [[FONT.data]], 'and they are added when they do arrive');
    assert.strictEqual(render.started.length, 1);
});

test('the wait for the fonts counts from the first lines, not from the header', function (t) {
    openAndPick(t, true, true);
    t.mock.timers.tick(8500);                   // a hard disk busy opening the film
    deliver(reads[0], 0, 24, 1189);
    assert.strictEqual(render.started.length, 0, 'the fonts are still waited for');
    t.mock.timers.tick(2100);
    fontReads[0](null, [FONT]);
    assert.strictEqual(render.started.length, 1);
    assert.deepStrictEqual(render.fonts, [FONT.data], 'and the renderer starts with them');
});

test('fonts that arrive after a failed read start nothing', function (t) {
    openAndPick(t, true, true);
    deliver(reads[0], 0, 24, 2069);
    reads[0].cb(new Error('range read failed'), { cues: reads[0].opts.cues, expected: 2069 });
    fontReads[0](null, [FONT]);
    assert.strictEqual(render.started.length, 0);
    nativeSub(3000, 'a sign', 0);
    assert.strictEqual(shown(), true, 'the decoder keeps the track');
});

/* ── The film waits for a typeset track (the setting, off by default) ───
 *
 * A film that opens on signs showed the TV's plain lines until the fonts
 * and first lines were in.  With the setting on it is held at its start
 * for that time, ten seconds at most, and anything the viewer does ends
 * the wait. */
var holdSetting = false, buffering = [];
global.Settings = { get: function (key) { return key === 'subtitleAssHold' ? holdSetting : undefined; } };
Player.setListener('onbuffering', function (on) { buffering.push(on); });
function openHeld(t, fontsSlow) {
    holdSetting = true; buffering = [];
    t.after(function () { holdSetting = false; });
    openAndPick(t, true, fontsSlow);
}

test('off, the film plays on while the track is read', function (t) {
    holdSetting = false; buffering = [];
    openAndPick(t, true);
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, []);
});

test('on, the film is held until the renderer is up, and then goes on', function (t) {
    openHeld(t, true);
    assert.strictEqual(avState, 'PAUSED', 'held as soon as the track is picked');
    assert.deepStrictEqual(buffering, [true], 'the app shows its loading circle');

    deliver(reads[0], 0, 24, 2069);
    assert.strictEqual(avState, 'PAUSED', 'the fonts are not in yet');
    fontReads[0](null, [FONT]);
    assert.strictEqual(render.started.length, 1);
    assert.strictEqual(avState, 'PAUSED', 'the renderer is starting');
    render.ready();
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, [true, false]);

    t.mock.timers.tick(20000);
    assert.strictEqual(called('play').length, 2, 'once at open, once to go on: no second nudge later');
});

test('never longer than ten seconds', function (t) {
    openHeld(t, true);
    t.mock.timers.tick(9900);
    assert.strictEqual(avState, 'PAUSED');
    t.mock.timers.tick(200);
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, [true, false]);
});

test('a read that fails lets the film go on at once', function (t) {
    openHeld(t);
    reads[0].cb(new Error('no cue index in this file'), { cues: [], expected: 0 });
    t.mock.timers.tick(1);
    assert.strictEqual(avState, 'PLAYING');
});

test('pause by the viewer ends the wait and leaves the film paused', function (t) {
    openHeld(t, true);
    Player.pause();
    assert.deepStrictEqual(buffering, [true, false]);
    deliver(reads[0], 0, 24, 2069);
    fontReads[0](null, [FONT]);
    render.ready();
    t.mock.timers.tick(20000);
    assert.strictEqual(avState, 'PAUSED', 'nothing starts it again behind the viewer\'s back');
});

test('play ends the wait', function (t) {
    openHeld(t, true);
    Player.play();
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, [true, false]);
});

test('so does a seek', function (t) {
    openHeld(t, true);
    Player.seekTo(30000);
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, [true, false]);
});

test('and switching the subtitles off', function (t) {
    openHeld(t, true);
    Player.setSubtitleTrack(-1);
    assert.strictEqual(avState, 'PLAYING');
});

test('closing the player ends it without starting the film first', function (t) {
    openHeld(t, true);
    Player.stop();
    assert.deepStrictEqual(buffering, [true, false]);
    assert.strictEqual(avState, 'PAUSED');
});

test('no wait for a track picked in the middle of a film', function (t) {
    holdSetting = true; buffering = [];
    t.after(function () { holdSetting = false; });
    openAndPick(t, false);                  // opened with nothing to wait for
    Player.stop();
    fullTypesetting = true; avState = 'PLAYING'; reads = [];
    Player.open('http://nas.local/One Pace 01.mkv', {});
    avTime = 600000;                        // ten minutes in
    Player.setSubtitleTrack(ROW);
    assert.strictEqual(reads.length, 1);
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, []);
});

test('nor on the simple setting, which draws no signs to wait for', function (t) {
    holdSetting = true; buffering = [];
    t.after(function () { holdSetting = false; });
    openAndPick(t, false);
    assert.strictEqual(avState, 'PLAYING');
    assert.deepStrictEqual(buffering, []);
});
