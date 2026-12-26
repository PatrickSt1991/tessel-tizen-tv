/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #255: a 2160p HLS stream was turned down with
 * PLAYER_ERROR_NOT_SUPPORTED_FILE while 1080p from the same service played.
 * AVPlay takes the UHD decoder for a stream only when asked before prepare.
 * The first fix did nothing on the reporter's TV and said nothing about it:
 * every outcome is logged now, the Tizen 5.0 way of asking comes first
 * there, and the manifest decides when the TV can't say what panel it has. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/player.js'), 'utf8');

/* avAskUhdDecoder() as it is in player.js, with the TV stood in for. */
function asker(tv) {
    var from = SRC.indexOf('    var streamHint = null;');
    var to   = SRC.indexOf('    function avOpen(url, onFallback, errorsOnly) {');
    assert.ok(from > 0 && to > from, 'avAskUhdDecoder is in player.js, before avOpen');
    var sniff = /    function sniffStreamType\(url\) \{[\s\S]*?\n    \}\n/.exec(SRC);
    var local = /    function isLocalUrl\(url\) \{[\s\S]*?\n    \}\n/.exec(SRC);
    assert.ok(sniff && local, 'sniffStreamType and isLocalUrl are in player.js');
    var asked = [], log = [];
    var webapis = { productinfo: { isUdPanelSupported: function () {
        if (tv.noProductInfo) { var e = new Error('no privilege'); e.name = 'SecurityError'; throw e; }
        return !!tv.uhd;
    } } };
    var avplay = { setStreamingProperty: function (name, value) {
        if (tv.refuses === true || tv.refuses === name) throw new Error('InvalidStateError');
        asked.push(name + '=' + value);
    } };
    var run = new Function('webapis', 'av', 'Debug', 'navigator',
        local[0] + sniff[0] + SRC.slice(from, to) + '\nreturn { ask: avAskUhdDecoder, hint: hintStream };');
    var fns = run(webapis, function () { return avplay; }, { player: function (s) { log.push(s); } },
                  { userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen ' + (tv.tizen || '5.0') + ') AppleWebKit/537.36' });
    var ask = function (url, top) {
        asked.length = 0; log.length = 0;
        fns.hint(top === undefined ? null : url, { maxHeight: top });
        fns.ask(url);
        return asked.slice();
    };
    ask.log = log;
    return ask;
}

var NEW = ['ADAPTIVE_INFO=FIXED_MAX_RESOLUTION=3840X2160'], OLD = ['SET_MODE_4K=TRUE'];
var HLS = 'https://example.com/out/v1/a/index.m3u8';

test('a TV with a UHD panel is asked for its UHD decoder for HLS, DASH and Smooth Streaming', function () {
    var ask = asker({ uhd: true });
    assert.deepStrictEqual(ask(HLS), NEW);
    assert.deepStrictEqual(ask('https://example.com/live/manifest.mpd'), NEW);
    assert.deepStrictEqual(ask('https://example.com/live.ism/Manifest'), NEW);
    assert.deepStrictEqual(ask('https://example.com/index.m3u8?token=abc'), NEW);
});

test('Tizen 5.0 and later are asked with ADAPTIVE_INFO, older sets with SET_MODE_4K, each falling back on the other', function () {
    assert.deepStrictEqual(asker({ uhd: true, tizen: '5.0' })(HLS), NEW);
    assert.deepStrictEqual(asker({ uhd: true, tizen: '9.0' })(HLS), NEW);
    assert.deepStrictEqual(asker({ uhd: true, tizen: '4.0' })(HLS), OLD);
    assert.deepStrictEqual(asker({ uhd: true, tizen: '5.0', refuses: 'ADAPTIVE_INFO' })(HLS), OLD);
    assert.deepStrictEqual(asker({ uhd: true, tizen: '4.0', refuses: 'SET_MODE_4K' })(HLS), NEW);
});

test('files and plain addresses are left alone, and so is a Full HD TV', function () {
    var ask = asker({ uhd: true });
    assert.deepStrictEqual(ask('file:///opt/media/USBDriveA1/a.mkv'), []);
    assert.deepStrictEqual(ask('http://127.0.0.1:8127/smb/stream?path=%2Fa.mkv'), []);
    assert.deepStrictEqual(ask('rtsp://example.com/live'), []);
    assert.deepStrictEqual(ask.log, [], 'nothing to say about those');
    assert.deepStrictEqual(asker({ uhd: false })(HLS), []);
    assert.deepStrictEqual(asker({ uhd: false })(HLS, 2160), [], 'not even for a manifest with 2160p in it');
});

test('a manifest that was read decides: nothing above 1080p needs nothing, 2160p is asked for', function () {
    var ask = asker({ uhd: true });
    assert.deepStrictEqual(ask(HLS, 1080), []);
    assert.match(ask.log[0], /not asked \(HLS, manifest up to 1080p\)/);
    assert.deepStrictEqual(ask(HLS, 2160), NEW);
    assert.match(ask.log[0], /asked with ADAPTIVE_INFO \(HLS, manifest up to 2160p, UHD panel yes\)/);
    assert.deepStrictEqual(ask(HLS, 0), NEW, 'a manifest without RESOLUTION says nothing');
});

test('a web stream through the transcode server is asked for by what the app says of it', function () {
    var ask = asker({ noProductInfo: true });
    var viaBox = 'http://192.168.1.20:8200/play?stream=https%3A%2F%2Fexample.com%2Fa%2Findex.m3u8&token=t';
    assert.deepStrictEqual(ask(viaBox, 2160), NEW, 'HLS behind an address that does not look like it');
    assert.match(ask.log[0], /asked with ADAPTIVE_INFO \(HLS, manifest up to 2160p/);
    assert.deepStrictEqual(ask(viaBox, 1080), []);
    assert.deepStrictEqual(ask(viaBox), [], 'a film through the server, nothing said: left alone as before');
    assert.deepStrictEqual(ask(viaBox, 0), []);
    assert.deepStrictEqual(ask.log, []);
});

test('a TV that cannot say what panel it has is asked when the manifest has 2160p, and not otherwise', function () {
    var ask = asker({ noProductInfo: true });
    assert.deepStrictEqual(ask(HLS, 2160), NEW);
    assert.match(ask.log[0], /UHD panel not known: SecurityError/);
    assert.deepStrictEqual(ask(HLS), []);
    assert.match(ask.log[0], /not asked \(HLS, manifest not read, UHD panel not known: SecurityError\)/);
    // The hint is for the address it was given with.
    asker({ noProductInfo: true });
    var other = asker({ noProductInfo: true });
    other('https://example.com/other.m3u8', 2160);
    assert.deepStrictEqual(other(HLS), []);
});

test('a TV that refuses both ways still plays, and the log says so', function () {
    var ask = asker({ uhd: true, refuses: true });
    assert.doesNotThrow(function () { ask(HLS); });
    assert.strictEqual(ask.log.length, 2);
    assert.match(ask.log[0], /ADAPTIVE_INFO refused: InvalidStateError/);
    assert.match(ask.log[1], /SET_MODE_4K refused: InvalidStateError/);
});

test('every HLS, DASH or Smooth open leaves exactly one line about the decoder when nothing is refused', function () {
    [{ uhd: true }, { uhd: false }, { noProductInfo: true }].forEach(function (tv) {
        var ask = asker(tv);
        [undefined, 0, 720, 2160].forEach(function (top) {
            ask(HLS, top);
            assert.strictEqual(ask.log.length, 1, JSON.stringify(tv) + ' ' + top);
            assert.match(ask.log[0], /^AV UHD decoder /);
        });
    });
});

test('the decoder is asked for after open() and before prepare', function () {
    var open = SRC.indexOf('av().open(path);');
    var ask  = SRC.indexOf('avAskUhdDecoder(url);', open);
    var prep = SRC.indexOf('av().prepareAsync(', open);
    assert.ok(open > 0 && ask > open && prep > ask);
});
