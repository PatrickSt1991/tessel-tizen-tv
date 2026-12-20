/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #233: on a 2018 set (Tizen 4) a share film broke off after half an
 * hour or so with PLAYER_ERROR_CONNECTION_FAILED.  The background service had
 * gone away: the next request found a fresh start.  The player then played
 * out its buffer and called that the end, so the film was marked watched and
 * the next episode started on its own.
 *
 * Here: the service frames replies without copying them over and over, keeps
 * a trail that outlives it, and has no idle limit; the app opens a broken-off
 * share file again where it was and does not take a buffer running out for
 * the end of the film. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
function read(f) { return fs.readFileSync(path.join(APP, f), 'utf8'); }
var SRC = read('service/service.js');
var APPJS = read('js/app.js');

function loadService(extra) {
    extra = extra || {};
    var sandbox = {
        module: { exports: {} }, Buffer: Buffer, console: { log: function () {} },
        setTimeout: setTimeout, clearTimeout: clearTimeout,
        setInterval: extra.setInterval || setInterval, clearInterval: extra.clearInterval || clearInterval,
        process: extra.process || { on: function () {} },
        require: function (name) {
            if (name === 'http') return { createServer: function () { return { listen: function () {} }; } };
            if (name === 'fs' && extra.fs) return extra.fs;
            if (name === 'os' && extra.os) return extra.os;
            return require(name);
        }
    };
    vm.runInNewContext(SRC + '\nmodule.exports = { SmbConnection: SmbConnection, LOGS: LOGS, readOldTrail: readOldTrail,' +
                       ' streamStarted: streamStarted, streamEnded: streamEnded };', sandbox);
    return sandbox.module.exports;
}

/* ── framing ─────────────────────────────────────────────────────────── */
function frame(body) {
    var b = Buffer.alloc(4 + body.length);
    b[1] = (body.length >> 16) & 0xFF; b[2] = (body.length >> 8) & 0xFF; b[3] = body.length & 0xFF;
    body.copy(b, 4);
    return b;
}
function message(fill, size) { return Buffer.alloc(size, fill); }
function collect(svc) {
    var c = new svc.SmbConnection({ host: 'nas', share: 'Media' });
    c.got = [];
    c._dispatch = function (m) { c.got.push(Buffer.from(m)); };
    return c;
}
function feedIn(c, all, sizes) {
    var at = 0, i = 0;
    while (at < all.length) {
        var n = sizes[i++ % sizes.length];
        c._take(all.slice(at, at + n));
        at += n;
    }
}

test('a reply that comes in many pieces is handed on once, whole', function () {
    var svc = loadService();
    var a = message(0x11, 262224), b = message(0x22, 100);
    var all = Buffer.concat([frame(a), frame(b)]);
    [[1], [3], [7, 2], [65536], [16384, 1, 4000], [all.length]].forEach(function (sizes) {
        var c = collect(svc);
        feedIn(c, all, sizes);
        assert.strictEqual(c.got.length, 2, 'pieces of ' + sizes.join('/'));
        assert.ok(c.got[0].equals(a) && c.got[1].equals(b), 'pieces of ' + sizes.join('/'));
        assert.strictEqual(c.rxLen, 0);
        assert.strictEqual(c.rx.length, 0);
    });
});

test('half a reply waits for the rest; the start of the next stays', function () {
    var svc = loadService();
    var a = message(0x33, 500), b = message(0x44, 70);
    var all = Buffer.concat([frame(a), frame(b)]);
    var c = collect(svc);
    c._take(all.slice(0, 300));
    assert.strictEqual(c.got.length, 0);
    c._take(all.slice(300, 506));          // a whole, and 2 bytes of b's length
    assert.strictEqual(c.got.length, 1);
    assert.strictEqual(c.rxLen, 2);
    c._take(all.slice(506));
    assert.strictEqual(c.got.length, 2);
    assert.ok(c.got[1].equals(b));
});

test('no Buffer.concat of the whole buffer on every chunk any more', function () {
    assert.ok(!/rxbuf/.test(SRC));
    assert.ok(/this\._take\(chunk\)|self\._take\(chunk\)/.test(SRC));
});

/* ── the trail ───────────────────────────────────────────────────────── */
function fakeFs(files) {
    return {
        W_OK: 2,
        accessSync: function () {},
        readFileSync: function (p) { if (!(p in files)) throw new Error('ENOENT'); return Buffer.from(files[p]); },
        writeFileSync: function (p, s) { files[p] = String(s); },
        unlinkSync: function (p) { delete files[p]; },
        realpathSync: function (p) { return p; },
        statSync: function () { throw new Error('ENOENT'); }
    };
}
function fakeProcess() {
    return { on: function () {}, memoryUsage: function () { return { rss: 150 * 1048576, heapUsed: 20 * 1048576, heapTotal: 30 * 1048576, external: 5 * 1048576 }; } };
}

test('a start that finds the last run\'s trail logs it as PREVIOUS_RUN and removes it', function () {
    var files = { '/tmpx/tessel-smbproxy-trail.txt': 'line one\nline two' };
    var svc = loadService({ fs: fakeFs(files), os: { tmpdir: function () { return '/tmpx'; } }, process: fakeProcess() });
    svc.readOldTrail();
    var prev = Array.from(svc.LOGS).filter(function (l) { return / PREVIOUS_RUN /.test(l); });
    assert.strictEqual(prev.length, 3);
    assert.ok(/PREVIOUS_RUN line one$/.test(prev[1]));
    assert.ok(/PREVIOUS_RUN line two$/.test(prev[2]));
    assert.ok(!('/tmpx/tessel-smbproxy-trail.txt' in files));
});

test('while a file streams the trail is on disk with the memory in use; once none does it is gone', function () {
    var files = {};
    var timers = [];
    var svc = loadService({
        fs: fakeFs(files), os: { tmpdir: function () { return '/tmpx'; } }, process: fakeProcess(),
        setInterval: function (f, ms) { timers.push({ f: f, ms: ms }); return timers.length; },
        clearInterval: function (id) { timers[id - 1] = null; }
    });
    svc.readOldTrail();                       // sets where the trail goes
    svc.streamStarted();
    svc.streamStarted();                      // a second request does not start a second timer
    assert.strictEqual(timers.length, 1);
    assert.strictEqual(timers[0].ms, 15000);
    var trail = files['/tmpx/tessel-smbproxy-trail.txt'];
    assert.ok(/ MEM \{"rssMB":150,"heapMB":"20\/30","externalMB":5,"streams":1\}/.test(trail), trail);
    svc.streamEnded();
    assert.ok('/tmpx/tessel-smbproxy-trail.txt' in files);
    svc.streamEnded();
    assert.ok(!('/tmpx/tessel-smbproxy-trail.txt' in files));
    assert.strictEqual(timers[0], null);
});

test('a stream says when it starts and how far it got when it ends', function () {
    assert.ok(/log\('STREAM_START'/.test(SRC));
    assert.ok(/log\('STREAM_END', \{ file: name, why: why, sent: pos - start, of: length \}\)/.test(SRC));
    assert.ok(/finish\('read failed: '/.test(SRC));
});

test('no idle limit on the proxy\'s requests, as Node before 13 had', function () {
    assert.ok(/server\.setTimeout\(0\)/.test(SRC));
});

/* ── the app ─────────────────────────────────────────────────────────── */
test('a connection error on a share stream opens the file again where it was', function () {
    assert.ok(/recoverDroppedStream\('player error: ' \+ text\)/.test(APPJS));
    var fn = APPJS.slice(APPJS.indexOf('function recoverDroppedStream'), APPJS.indexOf('function retryThroughServer'));
    assert.ok(/isProxyStream\(state\.openedUrl\)/.test(fn));
    assert.ok(/resume:\s+\{ pos: pos, paused: false \}/.test(fn));
    assert.ok(/DROP_RETRIES = 3/.test(APPJS));
});

test('the URL the player was given is kept, so a directly played share file counts as one', function () {
    assert.ok(/state\.openedUrl = openUrl;/.test(APPJS));
    assert.ok(/isProxyStream\(state\.openedUrl\) \|\| isProxyStream\(state\.playingUri\)/.test(APPJS));
});

test('the end of the buffer after an error is not the end of the film', function () {
    var on = APPJS.slice(APPJS.indexOf("setListener('oncomplete'"));
    on = on.slice(0, on.indexOf('WatchHistory.markWatched'));
    assert.ok(/state\.failedUri && state\.failedUri === state\.playingUri/.test(on));
    assert.ok(/lastProgress\.time < lastProgress\.duration - EARLY_END_MS/.test(on));
    assert.ok(/showError\(msg, kind\) \{\s+state\.failedUri = state\.playingUri;/.test(APPJS));
});

test('both new texts are in English, and in the languages of the testers', function () {
    ['en', 'de-DE', 'nl-NL', 'ru-RU'].forEach(function (l) {
        var j = JSON.parse(read('i18n/' + l + '.json'));
        assert.ok(/\{0\}/.test(j['player.reconnected']), l);
        assert.ok(j['player.connectionLost'], l);
    });
});
