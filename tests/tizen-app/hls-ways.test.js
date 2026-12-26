/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #255: a web HLS stream the TV's own player refuses has other ways
 * to be played: through the paired transcode server, through the browser
 * engine, and through the server re-encoding.  What is tested here is the
 * order they are tried in, what counts as a reason to move on, and that the
 * way that worked is where the next stream from the same host starts. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var HlsWays = require('../../tizen-app/js/hls-ways.js');
var APP     = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/app.js'), 'utf8');
var PLAYER  = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/player.js'), 'utf8');
var SERVER  = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/server.js'), 'utf8');

var URL_ = 'https://live04.example.com/out/v1/A/B/index.m3u8?token=x';
var REFUSED = 'PLAYER_ERROR_NOT_SUPPORTED_FILE';

function store(init) {
    var data = init || {};
    return { data: data,
             getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
             setItem: function (k, v) { data[k] = String(v); } };
}
function fresh(init) { return HlsWays.create(store(init)); }

/* Fail the way in use, as app.js does: the answer, then the open that follows. */
function fail(w, chain, text, played) {
    var r = w.failed(chain, text, !!played);
    if (r && (r.next || r.reopen)) w.opened(chain);
    return r;
}

test('only an http(s) address of an HLS playlist has more than one way', function () {
    assert.ok(HlsWays.isWebHls(URL_));
    assert.ok(HlsWays.isWebHls('http://192.168.1.50:8080/ch/5.M3U8'));
    assert.ok(HlsWays.isWebHls('https://example.com/a.m3u8#t=1'));
    assert.ok(!HlsWays.isWebHls('https://example.com/film.mp4?x=a.m3u8'));
    assert.ok(!HlsWays.isWebHls('file:///opt/media/USBDriveA1/a.m3u8'));
    assert.ok(!HlsWays.isWebHls('rtsp://example.com/live.m3u8'));
    assert.ok(!HlsWays.isWebHls(''));
    assert.ok(!HlsWays.isWebHls(null));
    assert.strictEqual(HlsWays.hostOf(URL_), 'live04.example.com');
    assert.strictEqual(HlsWays.hostOf('http://user:pw@Example.com:8080/a.m3u8'), 'example.com:8080');
    var w = fresh();
    assert.strictEqual(w.begin('https://example.com/film.mkv', true), null);
});

test('with a server: the TV itself, the server, the browser engine, the server re-encoding', function () {
    var w = fresh();
    var c = w.begin(URL_, true);
    assert.strictEqual(c.way, 'direct');
    assert.deepStrictEqual(fail(w, c, REFUSED), { next: 'server' });
    assert.deepStrictEqual(fail(w, c, 'PLAYER_ERROR_CONNECTION_FAILED'), { next: 'mse' }, 'the server way moves on for any error');
    assert.deepStrictEqual(fail(w, c, REFUSED + '; HLS over MSE failed too'), { next: 'server-h264' });
    assert.deepStrictEqual(fail(w, c, 'stuck loading, state IDLE'), { give: REFUSED },
                           "when nothing is left the error shown is the TV's own refusal");
});

test('without a server only the TV itself and the browser engine', function () {
    var w = fresh();
    var c = w.begin(URL_, false);
    assert.deepStrictEqual(c.ways, ['direct', 'mse']);
    assert.deepStrictEqual(fail(w, c, REFUSED), { next: 'mse' });
    assert.deepStrictEqual(fail(w, c, REFUSED + '; HLS over MSE failed too'), { give: REFUSED });
});

test('directly, only a refusal of the stream is a reason to try another way', function () {
    var w = fresh();
    ['PLAYER_ERROR_CONNECTION_FAILED', 'PLAYER_ERROR_INVALID_URI', 'stuck loading, state IDLE', ''].forEach(function (text) {
        var c = w.begin(URL_, true);
        assert.strictEqual(w.failed(c, text, false), null, text);
        assert.strictEqual(c.way, 'direct');
    });
    var c = w.begin(URL_, true);
    assert.strictEqual(w.failed(c, REFUSED, true), null, 'a stream that was playing is the usual handling');
    assert.strictEqual(w.failed(null, REFUSED, false), null);
});

test("the player's second report of the same refusal does not skip a way", function () {
    var w = fresh();
    var c = w.begin(URL_, true);
    assert.deepStrictEqual(w.failed(c, REFUSED, false), { next: 'server' });
    assert.deepStrictEqual(w.failed(c, REFUSED, false), { ignore: true }, 'before the server way is opened');
    assert.strictEqual(c.way, 'server');
    w.opened(c);
    assert.deepStrictEqual(w.failed(c, 'HTTP 502', false), { next: 'mse' });
});

test('the way that played is where the next stream from that host starts', function () {
    var s = store();
    var w = HlsWays.create(s);
    var c = w.begin(URL_, true);
    fail(w, c, REFUSED);
    w.played(c);
    w.played(c);
    assert.strictEqual(w.remembered('live04.example.com'), 'server');
    assert.deepStrictEqual(JSON.parse(s.data[HlsWays.KEY]), [{ host: 'live04.example.com', way: 'server' }]);

    var next = HlsWays.create(s).begin('https://live04.example.com/out/v1/other/index.m3u8', true);
    assert.strictEqual(next.way, 'server', 'no failing its way down the list again');
    assert.strictEqual(w.begin('https://other.example.com/a.m3u8', true).way, 'direct', 'another host starts at the start');
    assert.strictEqual(w.begin(URL_, false).way, 'direct', 'the server was unpaired: its way is not on offer');
});

test('a remembered way that stops working is forgotten, and the rest are tried from the start', function () {
    var s = store();
    s.data[HlsWays.KEY] = JSON.stringify([{ host: 'live04.example.com', way: 'mse' }]);
    var w = HlsWays.create(s);
    var c = w.begin(URL_, true);
    assert.strictEqual(c.way, 'mse');
    assert.deepStrictEqual(fail(w, c, 'AVPlay refused this stream before; HLS over MSE failed too'), { next: 'direct' });
    assert.strictEqual(w.remembered('live04.example.com'), '');
    assert.deepStrictEqual(fail(w, c, REFUSED), { next: 'server' });
    w.played(c);
    assert.strictEqual(w.remembered('live04.example.com'), 'server');

    // And a stream the TV plays by itself after all needs no memory.
    var d = w.begin(URL_, true);
    assert.strictEqual(d.way, 'server');
    fail(w, d, 'HTTP 502');
    fail(w, d, 'x; HLS over MSE failed too');
    fail(w, d, 'x');
    assert.strictEqual(d.way, 'direct');
    w.played(d);
    assert.strictEqual(w.remembered('live04.example.com'), '');
});

test('a way that played and broke off is opened again, twice at most', function () {
    var w = fresh();
    var c = w.begin(URL_, true);
    fail(w, c, REFUSED);
    w.played(c);
    assert.deepStrictEqual(fail(w, c, 'PLAYER_ERROR_CONNECTION_FAILED', true), { reopen: 'server' });
    assert.deepStrictEqual(fail(w, c, 'PLAYER_ERROR_CONNECTION_FAILED', true), { reopen: 'server' });
    assert.deepStrictEqual(fail(w, c, 'PLAYER_ERROR_CONNECTION_FAILED', true), { give: 'PLAYER_ERROR_CONNECTION_FAILED' });
    assert.strictEqual(w.remembered('live04.example.com'), 'server', 'a dropped connection is no reason to forget what works');
});

test('what is remembered survives rubbish in storage and stays small', function () {
    assert.strictEqual(fresh({ vlctv_hls_ways_v1: '{not json' }).remembered('a'), '');
    assert.strictEqual(fresh({ vlctv_hls_ways_v1: '{"a":1}' }).remembered('a'), '');
    assert.strictEqual(fresh({ vlctv_hls_ways_v1: '[{"host":"a","way":"direct"},{"host":"b","way":"warp"},null]' }).remembered('a'), '');
    var s = store();
    var w = HlsWays.create(s);
    for (var i = 0; i < 60; i++) {
        var c = w.begin('https://h' + i + '.example.com/a.m3u8', false);
        fail(w, c, REFUSED);
        w.played(c);
    }
    var kept = JSON.parse(s.data[HlsWays.KEY]);
    assert.strictEqual(kept.length, 40);
    assert.strictEqual(kept[39].host, 'h59.example.com');
    assert.strictEqual(w.remembered('h0.example.com'), '', 'the oldest went');
    var broken = HlsWays.create({ getItem: function () { throw new Error('no'); }, setItem: function () { throw new Error('no'); } });
    var c2 = broken.begin(URL_, true);
    assert.doesNotThrow(function () { fail(broken, c2, REFUSED); broken.played(c2); });
});

/* TranscodeServer.streamPlayUrl() as it is in server.js. */
function loadServer(record) {
    var data = record ? { vlctv_server_v1: JSON.stringify(record) } : {};
    var sandbox = {
        module: { exports: {} },
        Settings: { get: function () { return false; }, set: function () {} },
        I18n: { t: function (k) { return k; } },
        localStorage: store(data),
        navigator: { userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36' },
        XMLHttpRequest: function () {},
        document: { getElementById: function () { return null; } },
        setTimeout: setTimeout, clearTimeout: clearTimeout, console: console
    };
    vm.createContext(sandbox);
    vm.runInContext(SERVER, sandbox);
    return sandbox.module.exports;
}

test('the server is asked for a web stream only when it knows them (API 6)', function () {
    assert.strictEqual(loadServer(null).playsStreams(), false);
    assert.strictEqual(loadServer(null).streamPlayUrl(URL_), null);
    var old = loadServer({ url: 'http://192.168.1.20:8200', token: 'tok', api: 5 });
    assert.strictEqual(old.playsStreams(), false);
    assert.strictEqual(old.streamPlayUrl(URL_), null, 'an older server would answer "missing path"');

    var srv = loadServer({ url: 'http://192.168.1.20:8200/', token: 't&k', api: 6 });
    assert.strictEqual(srv.playsStreams(), true);
    var u = srv.streamPlayUrl(URL_);
    assert.strictEqual(u, 'http://192.168.1.20:8200/play?stream=' + encodeURIComponent(URL_) +
        '&ua=' + encodeURIComponent('Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36') + '&token=t%26k');
    assert.ok(srv.isPlayUrl(u), 'recognised as the server\'s own, so the audio track question is asked');
    var forced = srv.streamPlayUrl(URL_, { h264: true, maxHeight: 1080 });
    assert.ok(/&maxh=1080&v=h264&token=/.test(forced), forced);
});

test('app.js opens what the chain says, and asks it on every kind of failure', function () {
    var onerr = APP.indexOf("Player.setListener('onerror'");
    var hook  = APP.indexOf('var hlsStep = hlsWayFailed(text);', onerr);
    var retry = APP.indexOf("if (retryThroughServer('player error: ' + text)) return;", onerr);
    assert.ok(hook > onerr && hook < retry, 'before the other retries');
    assert.ok(/if \(hlsStep === true\) return;\s+if \(hlsStep\) text = hlsStep;/.test(APP), "when nothing is left, the TV's own refusal is the error shown");
    assert.ok(/if \(hlsWayFailed\('stuck loading, state ' \+ state\) === true\) return;/.test(APP), 'a way that never starts');
    assert.ok(/if \(hlsWayFailed\('playhead not advancing'\) === true\) return;/.test(APP), 'a way that shows nothing');
    assert.ok(/beginHlsChain\(uri, title, opts\);/.test(APP));
    assert.ok(/if \(opts\._hlsChain && hlsChain && hlsChain\.uri === uri\) return;/.test(APP), 'another way of the same stream keeps its chain');
    assert.ok(/TranscodeServer\.isPlayUrl\(uri\)\) \|\| isProxyStream\(uri\)\) return;/.test(APP), "not for the server's or a proxy's own streams");
    assert.ok(/HlsWays\.played\(hlsChain\);/.test(APP));
    assert.ok(/TranscodeServer\.streamPlayUrl\(uri, \{ h264: h264, maxHeight: h264 \? 1080 : 0 \}\)/.test(APP));
    assert.ok(/player: chain\.way === 'mse' \? 'mse' : 'avplay'/.test(APP));
    assert.ok(/if \(hls\.height\) Player\.hintStream\(openUrl, \{ maxHeight: hls\.height \}\);/.test(APP), 'the UHD decoder is asked for through the server too');
});

test("player.js takes the app's word for the way", function () {
    assert.ok(/opts\.hlsWay === 'mse' && typeof HlsFallback !== 'undefined'\) \{/.test(PLAYER));
    assert.ok(/openHlsOverMse\(url, opts, opts\.hlsReason \|\| 'AVPlay refused this stream before'\);/.test(PLAYER));
    assert.ok(/typeof HlsFallback !== 'undefined' && opts\.hlsWay !== 'avplay' &&/.test(PLAYER), "with 'avplay' the refusal comes back as an error");
    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    var a = html.indexOf('js/hls-fallback.js'), b = html.indexOf('js/hls-ways.js'), c = html.indexOf('js/app.js');
    assert.ok(a > 0 && b > a && c > b);
});
