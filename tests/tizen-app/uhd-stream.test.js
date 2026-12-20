/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #255: a 2160p HLS stream was turned down with
 * PLAYER_ERROR_NOT_SUPPORTED_FILE while 1080p from the same service played.
 * AVPlay takes the UHD decoder for a stream only when asked before prepare. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/player.js'), 'utf8');

/* avAskUhdDecoder() as it is in player.js, with the TV stood in for. */
function asker(tv) {
    var from = SRC.indexOf('    function avAskUhdDecoder(url) {');
    var to   = SRC.indexOf('    function avOpen(url, onFallback) {');
    assert.ok(from > 0 && to > from, 'avAskUhdDecoder is in player.js, before avOpen');
    var sniff = /    function sniffStreamType\(url\) \{[\s\S]*?\n    \}\n/.exec(SRC);
    var local = /    function isLocalUrl\(url\) \{[\s\S]*?\n    \}\n/.exec(SRC);
    assert.ok(sniff && local, 'sniffStreamType and isLocalUrl are in player.js');
    var asked = [];
    var webapis = { productinfo: { isUdPanelSupported: function () {
        if (tv.noProductInfo) throw new Error('not here');
        return !!tv.uhd;
    } } };
    var avplay = { setStreamingProperty: function (name, value) {
        if (tv.refuses) throw new Error('InvalidStateError');
        asked.push(name + '=' + value);
    } };
    var run = new Function('webapis', 'av', 'Debug',
        local[0] + sniff[0] + SRC.slice(from, to) + '\nreturn avAskUhdDecoder;');
    var fn = run(webapis, function () { return avplay; }, { player: function () {} });
    return function (url) { asked.length = 0; fn(url); return asked.slice(); };
}

test('a TV with a UHD panel is asked for its UHD decoder for HLS, DASH and Smooth Streaming', function () {
    var ask = asker({ uhd: true });
    assert.deepStrictEqual(ask('https://example.com/out/v1/a/index.m3u8'), ['SET_MODE_4K=TRUE']);
    assert.deepStrictEqual(ask('https://example.com/live/manifest.mpd'), ['SET_MODE_4K=TRUE']);
    assert.deepStrictEqual(ask('https://example.com/live.ism/Manifest'), ['SET_MODE_4K=TRUE']);
    assert.deepStrictEqual(ask('https://example.com/index.m3u8?token=abc'), ['SET_MODE_4K=TRUE']);
});

test('files and plain addresses are left alone, and so is a Full HD TV', function () {
    var ask = asker({ uhd: true });
    assert.deepStrictEqual(ask('file:///opt/media/USBDriveA1/a.mkv'), []);
    assert.deepStrictEqual(ask('http://127.0.0.1:8127/smb/stream?path=%2Fa.mkv'), []);
    assert.deepStrictEqual(ask('rtsp://example.com/live'), []);
    assert.deepStrictEqual(asker({ uhd: false })('https://example.com/index.m3u8'), []);
});

test('a TV that cannot say what panel it has, or refuses the property, still plays', function () {
    assert.deepStrictEqual(asker({ noProductInfo: true })('https://example.com/index.m3u8'), []);
    assert.doesNotThrow(function () { asker({ uhd: true, refuses: true })('https://example.com/index.m3u8'); });
});

test('the decoder is asked for after open() and before prepare', function () {
    var open = SRC.indexOf('av().open(path);');
    var ask  = SRC.indexOf('avAskUhdDecoder(url);', open);
    var prep = SRC.indexOf('av().prepareAsync(', open);
    assert.ok(open > 0 && ask > open && prep > ask);
});
