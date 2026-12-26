/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #255: an HLS stream that AVPlay refuses (HEVC in fragmented MP4 on
 * a 2019 set) is played through the browser engine with HLS.js instead.
 * HLS.js and the TV are stood in for; what is tested is when the second
 * way is taken, what it is told, and what the app hears when it fails. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');
var crypto = require('crypto');

var ROOT = path.join(__dirname, '../..');
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
var HlsFallback = require('../../tizen-app/js/hls-fallback.js');
var SRC = read('tizen-app/js/player.js');
var URL_ = 'https://example.com/out/v1/a/index.m3u8';

test('only a refusal of the stream itself is worth a second way', function () {
    assert.ok(HlsFallback.wanted('runtime: PLAYER_ERROR_NOT_SUPPORTED_FILE'));
    assert.ok(HlsFallback.wanted('runtime: PLAYER_ERROR_NOT_SUPPORTED_VIDEO_CODEC'));
    assert.ok(HlsFallback.wanted('prepare: PLAYER_ERROR_NOT_SUPPORTED_FORMAT'));
    assert.ok(!HlsFallback.wanted('runtime: PLAYER_ERROR_CONNECTION_FAILED'));
    assert.ok(!HlsFallback.wanted('runtime: PLAYER_ERROR_INVALID_URI'));
    assert.ok(!HlsFallback.wanted(''));
    assert.ok(!HlsFallback.wanted(undefined));
});

test('the picture is kept to Full HD on the sets whose browser engine stops there', function () {
    assert.strictEqual(HlsFallback.maxHeight(4), 1080);
    assert.strictEqual(HlsFallback.maxHeight(5), 1080);
    assert.strictEqual(HlsFallback.maxHeight(6), 0);
    assert.strictEqual(HlsFallback.maxHeight(10), 0);
    assert.strictEqual(HlsFallback.maxHeight(0), 0, 'not a TV: no limit');
    var ladder = [{ height: 360 }, { height: 360 }, { height: 540 }, { height: 720 }, { height: 1080 }, { height: 2160 }, { height: 2160 }];
    assert.strictEqual(HlsFallback.capIndex(ladder, 1080), 4);
    assert.strictEqual(HlsFallback.capIndex(ladder, 0), -1, 'no limit');
    assert.strictEqual(HlsFallback.capIndex(ladder.slice(0, 5), 1080), -1, 'everything fits');
    assert.strictEqual(HlsFallback.capIndex([{ height: 2160 }], 1080), -1, 'nothing fits: tried as it is');
    assert.strictEqual(HlsFallback.capIndex([{}, { height: 2160 }], 1080), 0, 'no height counts as fitting');
    assert.strictEqual(HlsFallback.capIndex([], 1080), -1);
    assert.strictEqual(HlsFallback.capIndex(null, 1080), -1);
});

/* openHlsOverMse() as it is in player.js. */
function rig(o) {
    o = o || {};
    var from = SRC.indexOf('    var h5Hls = null;');
    var to   = SRC.indexOf('    /* ── Public API', from);
    assert.ok(from > 0 && to > from, 'the HLS.js part is in player.js');
    var r = { emitted: [], log: [], opened: [], avClosed: 0, played: 0, made: [] };
    function FakeHls(cfg) {
        if (o.ctorThrows) throw new Error('boom');
        this.cfg = cfg; this.handlers = {}; this.levels = o.levels || []; this.audioTracks = o.audio || [];
        this.autoLevelCapping = -1; this.destroyed = false;
        r.made.push(this);
    }
    FakeHls.version = '1.7.5';
    FakeHls.Events = { MANIFEST_PARSED: 'parsed', FRAG_BUFFERED: 'buffered', ERROR: 'error' };
    FakeHls.isSupported = function () { return o.supported !== false; };
    FakeHls.prototype.on = function (e, fn) { this.handlers[e] = fn; };
    FakeHls.prototype.fire = function (e, data) { this.handlers[e](e, data); };
    FakeHls.prototype.loadSource = function (u) { this.source = u; };
    FakeHls.prototype.attachMedia = function (el) { this.media = el; };
    FakeHls.prototype.destroy = function () { this.destroyed = true; };
    var video = { play: function () { r.played++; } };
    var pending = null;
    var fallback = { capIndex: HlsFallback.capIndex, maxHeight: HlsFallback.maxHeight,
                     load: function (cb) { pending = cb; if (!o.slow) r.finishLoad(); } };
    r.finishLoad = function () { var cb = pending; pending = null; cb(o.loadError || null, o.loadError ? null : FakeHls); };
    var po = { style: { display: 'block' } };
    r.po = po;
    var run = new Function('av', 'avStopPolling', 'emit', 'Debug', 'HlsFallback', 'h5Open', 'h5el', 'document',
                           'tizenMajor', 'MediaSource',
        "var backend = 'avplay', BACKEND_HTML5 = 'html5';\n" + SRC.slice(from, to) +
        '\nreturn { open: openHlsOverMse, stop: h5HlsStop, asError: avReasonAsError,' +
        ' backend: function () { return backend; }, hls: function () { return h5Hls; } };');
    var fns = run(function () { return { close: function () { r.avClosed++; } }; }, function () {},
        function (name, arg) { r.emitted.push([name, arg]); },
        { player: function (s) { r.log.push(s); }, error: function (s) { r.log.push('ERROR ' + s); } },
        fallback, function (url, opts) { r.opened.push([url, opts]); }, function () { return video; },
        { getElementById: function () { return po; } }, function () { return o.tizen === undefined ? 5 : o.tizen; },
        { isTypeSupported: function () { return true; } });
    for (var k in fns) r[k] = fns[k];
    r.video = video;
    r.errors = function () { return r.emitted.filter(function (e) { return e[0] === 'onerror'; }).map(function (e) { return e[1]; }); };
    return r;
}
var REFUSED = 'runtime: PLAYER_ERROR_NOT_SUPPORTED_FILE';

test('a refused stream goes to HLS.js on the video element of the HTML5 backend', function () {
    var r = rig({ levels: [{ height: 360 }, { height: 1080 }, { height: 2160 }], audio: [{}, {}] });
    r.open(URL_, { subtitles: [] }, REFUSED);
    assert.strictEqual(r.avClosed, 1, 'AVPlay lets go of the stream');
    assert.strictEqual(r.backend(), 'html5');
    assert.strictEqual(r.po.style.display, 'none', "AVPlay's surface is out of the way");
    assert.strictEqual(r.opened.length, 1);
    assert.strictEqual(r.opened[0][0], URL_);
    assert.strictEqual(r.opened[0][1]._hls, true, 'h5Open leaves the address to HLS.js');
    var hls = r.hls();
    assert.strictEqual(hls.source, URL_);
    assert.strictEqual(hls.media, r.video);
    assert.strictEqual(hls.cfg.enableWorker, false);
    assert.deepStrictEqual(r.errors(), []);
    hls.fire('parsed');
    assert.strictEqual(hls.autoLevelCapping, 1, 'Tizen 5: nothing above 1080p');
    assert.strictEqual(r.played, 1);
    assert.ok(r.log.some(function (l) { return /3 qualities this TV can take, kept to 1080p and lower, 2 audio tracks/.test(l); }), r.log.join('\n'));
    assert.ok(r.log.some(function (l) { return /AVPlay refused the stream \(PLAYER_ERROR_NOT_SUPPORTED_FILE\)/.test(l); }));
});

test('a newer set gets every quality', function () {
    var r = rig({ tizen: 9, levels: [{ height: 1080 }, { height: 2160 }] });
    r.open(URL_, {}, REFUSED);
    r.hls().fire('parsed');
    assert.strictEqual(r.hls().autoLevelCapping, -1);
});

test("when the second way fails before anything played, the app hears AVPlay's refusal", function () {
    var r = rig();
    r.open(URL_, {}, REFUSED);
    var hls = r.hls();
    hls.fire('error', { fatal: false, type: 'mediaError', details: 'bufferStalledError' });
    assert.deepStrictEqual(r.errors(), [], 'HLS.js got over that one by itself');
    hls.fire('error', { fatal: true, type: 'networkError', details: 'manifestLoadTimeOut' });
    assert.deepStrictEqual(r.errors(), ['PLAYER_ERROR_NOT_SUPPORTED_FILE; HLS over MSE failed too']);
    assert.ok(!/network|timeout|connection/i.test(r.errors()[0]), 'not worded as a dropped connection: the app would open it again');
    assert.ok(hls.destroyed);
    assert.strictEqual(r.hls(), null);
    assert.ok(r.log.some(function (l) { return /ERROR HLS over MSE: networkError \/ manifestLoadTimeOut/.test(l); }), 'the debug log has the details');
    hls.fire('error', { fatal: true, type: 'mediaError', details: 'x' });
    assert.strictEqual(r.errors().length, 1, 'said once');
});

test('once it played, an error is the stream\'s own', function () {
    var r = rig();
    r.open(URL_, {}, REFUSED);
    r.hls().fire('buffered');
    r.hls().fire('error', { fatal: true, type: 'networkError', details: 'fragLoadError' });
    assert.deepStrictEqual(r.errors(), ['HLS over MSE: networkError / fragLoadError']);
});

test('a TV without Media Source Extensions, or without HLS.js, reports the refusal', function () {
    var a = rig({ supported: false });
    a.open(URL_, {}, REFUSED);
    assert.deepStrictEqual(a.errors(), ['PLAYER_ERROR_NOT_SUPPORTED_FILE; HLS over MSE failed too']);
    assert.strictEqual(a.backend(), 'avplay');
    assert.strictEqual(a.opened.length, 0);
    var b = rig({ loadError: new Error('HLS.js could not be read') });
    b.open(URL_, {}, REFUSED);
    assert.deepStrictEqual(b.errors(), ['PLAYER_ERROR_NOT_SUPPORTED_FILE; HLS over MSE failed too']);
    var c = rig({ ctorThrows: true });
    c.open(URL_, {}, REFUSED);
    assert.deepStrictEqual(c.errors(), ['PLAYER_ERROR_NOT_SUPPORTED_FILE; HLS over MSE failed too']);
    assert.strictEqual(c.backend(), 'avplay');
});

test('leaving the player while HLS.js is still being read starts nothing', function () {
    var r = rig({ slow: true });
    r.open(URL_, {}, REFUSED);
    r.stop();
    r.finishLoad();
    assert.strictEqual(r.made.length, 0);
    assert.strictEqual(r.opened.length, 0);
    assert.deepStrictEqual(r.errors(), []);
    var s = rig();
    s.open(URL_, {}, REFUSED);
    var hls = s.hls();
    s.stop();
    assert.ok(hls.destroyed, 'and stopping ends a stream that was playing');
});

test("AVPlay's other errors reach the app worded as before", function () {
    var r = rig();
    assert.strictEqual(r.asError('runtime: PLAYER_ERROR_CONNECTION_FAILED'), 'PLAYER_ERROR_CONNECTION_FAILED');
    assert.strictEqual(r.asError('prepare: x'), 'prepare failed: x');
    assert.strictEqual(r.asError('open: x'), 'AVPlay open(): x');
    assert.strictEqual(r.asError('AVPlay API not available'), 'AVPlay API not available');
});

test('open() gives the second way to web HLS only, once, and without the no-progress watchdog', function () {
    var at = SRC.indexOf("} else if (streamType === 'HLS' && typeof HlsFallback !== 'undefined' &&");
    assert.ok(at > 0);
    var part = SRC.slice(at, at + 1100);
    assert.ok(/\(!opts\.sourceUri \|\| opts\.sourceUri === url\)/.test(part), 'not what the transcode server or a proxy sends');
    assert.ok(/if \(hlsTried\) return;/.test(part), 'AVPlay reports a refusal twice');
    assert.ok(/if \(!HlsFallback\.wanted\(reason\)\) \{ emit\('onerror', avReasonAsError\(reason\)\); return; \}/.test(part));
    assert.ok(/\}, true\);/.test(part), 'errorsOnly');
    assert.ok(/var onStuck = errorsOnly \? null : onFallback;/.test(SRC));
    assert.strictEqual(SRC.split('avStartPolling(onStuck);').length - 1, 2);
    assert.strictEqual(SRC.split('avStartPolling(onFallback);').length - 1, 0);
});

test('a live stream has no duration on the HTML5 backend, as with AVPlay', function () {
    var m = /    function h5DurationMs\(v\) \{[\s\S]*?\n    \}\n/.exec(SRC);
    assert.ok(m);
    var dur = new Function(m[0] + 'return h5DurationMs;')();
    assert.strictEqual(dur({ duration: Infinity }), 0);
    assert.strictEqual(dur({ duration: NaN }), 0);
    assert.strictEqual(dur({ duration: 12.5 }), 12500);
    assert.strictEqual(dur(null), 0);
});

test('HLS.js ships unchanged with its notices, and is read only when needed', function () {
    var dir = path.join(ROOT, 'tizen-app/vendor/hls');
    var sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'hls.min.js'))).digest('hex');
    assert.strictEqual(sha, '99a4302fc2142d36c221ab34a88a0804efe1f4670b4420da8e2a712f4f77d85a', 'dist/hls.min.js of hls.js 1.7.5');
    assert.ok(/Dailymotion/.test(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8')));
    assert.ok(/Apache License\s+Version 2\.0, January 2004/.test(fs.readFileSync(path.join(dir, 'Apache-2.0.txt'), 'utf8')));
    assert.ok(/1\.7\.5/.test(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')));
    var html = read('tizen-app/index.html');
    assert.ok(!/vendor\/hls/.test(html), 'loaded on demand only');
    assert.ok(html.indexOf('js/hls-fallback.js') > 0 && html.indexOf('js/hls-fallback.js') < html.indexOf('js/player.js'));
    assert.strictEqual(HlsFallback.SCRIPT, 'vendor/hls/hls.min.js');
    assert.ok(/tizen-app\/vendor\/hls\//.test(read('NOTICE')));
    assert.ok(/vendor\/hls/.test(read('README.md')));
    assert.ok(/media-src \* blob:/.test(read('tizen-app/config.xml')), 'the video element may play what MSE hands it');
});
