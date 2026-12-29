/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* A download link made of a token names no file: nothing in it ends in
 * .mkv.  The player went by the extension alone, so an MKV behind such a
 * link had no track list and none of its ASS tracks, while the same film at
 * an address ending in .mkv had them all (issue #280).  The first bytes of
 * the file now say what it is.
 *
 * The reader's sniff runs here against a stand-in for XMLHttpRequest, the
 * player against stand-ins for AVPlay and the MKV reader. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var MKV_HEAD = [0x1A, 0x45, 0xDF, 0xA3, 0x01, 0, 0, 0, 0, 0, 0, 0x23];
var MP4_HEAD = [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6F, 0x6D];
var HTML     = [0x3C, 0x21, 0x64, 0x6F, 0x63, 0x74, 0x79, 0x70, 0x65, 0x20, 0x68, 0x74];

/* An answer of `bytes`; with `endless` the body keeps coming until dropped. */
function makeXhr(bytes, opts) {
    opts = opts || {};
    var made = [];
    function Xhr() { made.push(this); this.aborted = false; this.headers = {}; }
    Xhr.made = made;
    Xhr.prototype.open = function () {};
    Xhr.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
    Xhr.prototype.abort = function () { this.aborted = true; if (this.onabort) this.onabort(); };
    Xhr.prototype.send = function () {
        var self = this, loaded = 0;
        function more() {
            if (self.aborted) return;
            if (opts.endless) {
                loaded += 48 * 1024;
                self.onprogress({ lengthComputable: false, total: 0, loaded: loaded });
                if (loaded < 1024 * 1024) setImmediate(more);
                return;
            }
            if (opts.fails) { self.onerror(); return; }
            self.status = opts.status || 206;
            self.response = new Uint8Array(bytes).buffer;
            self.onload();
        }
        setImmediate(more);
    };
    return Xhr;
}

function sniff(Xhr, uri) {
    global.XMLHttpRequest = Xhr;
    var MkvSubs = require('../../tizen-app/js/mkv-subs.js');
    return new Promise(function (resolve) { MkvSubs.sniffContainer(uri, resolve); });
}

var TOKEN_LINK = 'https://files.example/aHR0cHM6Ly9leGFtcGxlL2ZpbG0ubWt2?tk=dkIfycFwwTch6QWf';

test('the first bytes of a Matroska file say MKV', async function () {
    var Xhr = makeXhr(MKV_HEAD);
    assert.strictEqual(await sniff(Xhr, TOKEN_LINK), 'MKV');
    assert.strictEqual(Xhr.made.length, 1, 'one request');
    assert.strictEqual(Xhr.made[0].headers.Range, 'bytes=0-11', 'for twelve bytes');
});

test('an ftyp box says MP4', async function () {
    assert.strictEqual(await sniff(makeXhr(MP4_HEAD), TOKEN_LINK), 'MP4');
});

test('a server that ignores Range but sends little is still read', async function () {
    assert.strictEqual(await sniff(makeXhr(MKV_HEAD, { status: 200 }), TOKEN_LINK), 'MKV');
});

test('a page, an error and a failed request say nothing', async function () {
    assert.strictEqual(await sniff(makeXhr(HTML, { status: 200 }), TOKEN_LINK), null);
    assert.strictEqual(await sniff(makeXhr(MKV_HEAD, { status: 404 }), TOKEN_LINK), null);
    assert.strictEqual(await sniff(makeXhr([], { fails: true }), TOKEN_LINK), null);
});

test('a live stream is dropped once it runs past what a sniff wants', async function () {
    var Xhr = makeXhr([], { endless: true });
    assert.strictEqual(await sniff(Xhr, 'http://tv.example/live/channel5'), null);
    assert.ok(Xhr.made[0].aborted, 'the request is dropped');
});

test('only http(s) addresses are asked', async function () {
    var Xhr = makeXhr(MKV_HEAD);
    assert.strictEqual(await sniff(Xhr, 'rtsp://cam.example/stream'), null);
    assert.strictEqual(Xhr.made.length, 0);
});

/* ── The player ─────────────────────────────────────────────────────── */

function fakeEl() {
    var classes = {};
    return {
        children: [], style: {}, className: '', textContent: '',
        classList: {
            add:      function (c) { classes[c] = true; },
            remove:   function (c) { delete classes[c]; },
            contains: function (c) { return !!classes[c]; },
            toggle:   function (c, on) { if (on) classes[c] = true; else delete classes[c]; }
        },
        appendChild: function (c) { return c; },
        removeChild: function () {},
        removeAttribute: function () {},
        pause: function () {}, load: function () {},
        querySelectorAll: function () { return []; },
        querySelector: function () { return null; }
    };
}

function loadPlayer(sniffs) {
    var els = {};
    global.document = {
        getElementById: function (id) { return els[id] || (els[id] = fakeEl()); },
        createElement:  function () { return fakeEl(); }
    };
    global.window = { innerWidth: 1920, innerHeight: 1080 };
    global.I18n = { t: function (key) { return key; } };
    global.webapis = { avplay: new Proxy({}, {
        get: function (_, name) {
            return function () {
                if (name === 'getState') return 'PLAYING';
                if (name === 'getTotalTrackInfo' || name === 'getCurrentStreamInfo') return [];
                if (name === 'getCurrentTime' || name === 'getDuration') return 0;
                return undefined;
            };
        }
    }) };
    var seen = { sniffed: [], listed: [] };
    global.MkvSubs = {
        isSubtitleTrack:     function (t) { return t.type === 17; },
        isTextSubtitleTrack: function () { return true; },
        isVideoTrack:        function () { return false; },
        isAudioTrack:        function () { return false; },
        sniffContainer: function (uri, cb) { seen.sniffed.push(uri); sniffs.push(cb); },
        listTracks: function (src, cb) {
            seen.listed.push(src);
            cb(null, [{ number: 3, type: 17, codec: 'S_TEXT/ASS', lang: 'eng', priv: '' }], { size: 1 });
        },
        readFonts: function (src, layout, cb) { cb(null, []); }
    };
    var file = path.join(__dirname, '../../tizen-app/js/player.js');
    delete require.cache[require.resolve(file)];
    seen.Player = require(file);
    return seen;
}

test('an MKV behind a link that names no file gets its track list', function (t) {
    var sniffs = [];
    var seen = loadPlayer(sniffs);
    t.after(function () { seen.Player.stop(); });

    seen.Player.open(TOKEN_LINK, {});
    assert.deepStrictEqual(seen.sniffed, [TOKEN_LINK], 'the first bytes are asked for');
    assert.deepStrictEqual(seen.listed, [], 'nothing is scanned on a guess');

    sniffs[0]('MKV');
    assert.deepStrictEqual(seen.listed, [TOKEN_LINK], 'the header is read once it is known to be an MKV');
});

test('an address that names its file is not sniffed', function (t) {
    var sniffs = [];
    var seen = loadPlayer(sniffs);
    t.after(function () { seen.Player.stop(); });

    seen.Player.open('http://nas.local/film.mkv', {});
    seen.Player.open('http://tv.example/live/index.m3u8', {});
    assert.deepStrictEqual(seen.sniffed, []);
    assert.deepStrictEqual(seen.listed, ['http://nas.local/film.mkv']);
});

test('an answer that comes after another file was opened, or after stop, is left alone', function (t) {
    var sniffs = [];
    var seen = loadPlayer(sniffs);
    t.after(function () { seen.Player.stop(); });

    seen.Player.open(TOKEN_LINK, {});
    seen.Player.open('http://tv.example/other-token', {});
    sniffs[0]('MKV');
    assert.deepStrictEqual(seen.listed, [], 'the first file is gone');

    seen.Player.stop();
    sniffs[1]('MKV');
    assert.deepStrictEqual(seen.listed, [], 'so is the second');
});

test('a stream that stopped arriving is not blamed on a track in the MKV', function () {
    var app = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/app.js'), 'utf8');
    var at  = app.indexOf('function showError(');
    var net = app.indexOf("hint = I18n.t('err.networkHint');", at);
    var mkv = app.indexOf('} else if (isMkv) {', at);
    assert.ok(net > at && mkv > net, 'the network hint is weighed before the MKV one');
});
