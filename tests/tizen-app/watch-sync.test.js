/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var WatchHistory = require('../../tizen-app/js/watch-history.js');
var WatchSync    = require('../../tizen-app/js/watch-sync.js');

var MIN = 60000, DAY = 24 * 60 * MIN;
var MISSING = 'open "/tessel-watched.json": no such file or folder (STATUS_OBJECT_NAME_NOT_FOUND 0xc0000034)';

function storage() {
    var s = {};
    return {
        getItem: function (k) { return k in s ? s[k] : null; },
        setItem: function (k, v) { s[k] = String(v); }
    };
}

/* One clock for every TV in a test; it only moves when the test says so. */
function clock() {
    var t = 1000 * DAY;
    return { now: function () { return t; }, pass: function (ms) { t += ms; } };
}

/* A share both TVs reach: text is the file on it, null while there is none. */
function share() { return { text: null, reads: 0, writes: 0, readError: null, readOnly: false, hold: null }; }

/* A TV: its own history, its own id and address for the server, and timers
 * that run when the test calls run(). */
function tv(sh, time, srv, base) {
    var timers = [], on = true;
    var history = WatchHistory.create(storage(), time.now);
    var smb = {
        readText: function (id, path, cb) {
            sh.reads++;
            function answer() {
                if (sh.readError) return cb(sh.readError);
                if (sh.text === null) { var e = new Error('not found'); e.detail = MISSING; return cb(e); }
                cb(null, sh.text);
            }
            if (sh.hold) sh.hold.push(answer); else answer();
        },
        writeText: function (id, path, text, cb) {
            if (sh.readOnly) return cb(new Error('open "' + path + '": this account is not allowed in here (STATUS_ACCESS_DENIED 0xc0000022)'));
            sh.text = text; sh.writes++;
            cb(null, text.length);
        },
        historyRef: function (u) {
            var m = /^(.*)\?path=([^&]*)(?:&srv=(.*))?$/.exec(u);
            return m && m[1] === base ? { srv: m[3] || '', path: decodeURIComponent(m[2]) } : null;
        },
        historyKey: function (id, path) { return base + '?path=' + encodeURIComponent(path) + (id ? '&srv=' + id : ''); }
    };
    var sync = WatchSync.create({
        history: history, smb: smb, now: time.now,
        enabled: function () { return on; },
        setTimeout: function (f) { timers.push(f); return timers.length - 1; },
        clearTimeout: function (i) { if (i !== undefined) timers[i] = null; }
    });
    return {
        history: history, sync: sync, srv: srv,
        uri: function (path) { return smb.historyKey(srv, path); },
        run: function () { var l = timers; timers = []; l.forEach(function (f) { if (f) f(); }); },
        off: function () { on = false; }
    };
}

/* Two TVs with the same share set up: the first server on one, an added
 * one on the other, which also plays through a transcode server. */
function twoTvs() {
    var sh = share(), time = clock();
    return {
        share: sh, time: time,
        a: tv(sh, time, '', 'http://127.0.0.1:8127/smb/stream'),
        b: tv(sh, time, 'k3x9', 'http://192.168.1.20:8200/play')
    };
}
function files(sh) { return JSON.parse(sh.text).files; }

test('a position is replaced by a newer one, dropped by a later watched mark, and kept next to an older one', function () {
    var now = 1000 * DAY;
    var early = { pos: 10 * MIN, dur: 40 * MIN, ts: now - 5 * MIN }, late = { pos: 20 * MIN, dur: 40 * MIN, ts: now - MIN };
    assert.deepStrictEqual(WatchSync.mergeEntry({ r: early }, { r: late }, now), { r: late });
    assert.deepStrictEqual(WatchSync.mergeEntry({ r: late }, { r: early }, now), { r: late });
    assert.deepStrictEqual(WatchSync.mergeEntry({ r: early }, { w: now - 2 * MIN }, now), { w: now - 2 * MIN });
    assert.deepStrictEqual(WatchSync.mergeEntry({ w: now - 2 * MIN }, { r: late }, now), { w: now - 2 * MIN, r: late });
});

test('a clearing outdates what is older than it and nothing newer', function () {
    var now = 1000 * DAY;
    var r = { pos: 20 * MIN, dur: 40 * MIN, ts: now - 3 * MIN };
    // Only the position was cleared: the watched mark stays.
    assert.deepStrictEqual(WatchSync.mergeEntry({ w: now - 9 * MIN, r: r }, { xr: now - MIN }, now), { w: now - 9 * MIN, xr: now - MIN });
    assert.deepStrictEqual(WatchSync.mergeEntry({ r: r }, { xr: now - 5 * MIN }, now), { r: r, xr: now - 5 * MIN });
    // The whole history was cleared.
    assert.deepStrictEqual(WatchSync.mergeEntry({ w: now - 9 * MIN, r: r }, { x: now - MIN }, now), { x: now - MIN });
    assert.deepStrictEqual(WatchSync.mergeEntry({ w: now - MIN }, { x: now - 5 * MIN }, now), { w: now - MIN, x: now - 5 * MIN });
    // A clearing from half a year back has reached every TV; it goes.
    assert.strictEqual(WatchSync.mergeEntry({ x: now - 200 * DAY }, null, now), null);
    assert.strictEqual(WatchSync.mergeEntry({ r: { pos: 'x', ts: now } }, { w: 'yesterday' }, now), null);
});

test('a film stopped halfway on one TV continues there on the other', function () {
    var t = twoTvs();
    t.a.history.saveResumePos(t.a.uri('/Films/a.mkv'), 50 * MIN, 100 * MIN);
    t.a.sync.push(t.a.uri('/Films/a.mkv'));
    assert.strictEqual(t.share.text, null, 'written after a short delay, not at once');
    t.a.run();
    assert.deepStrictEqual(Object.keys(files(t.share)), ['/Films/a.mkv']);

    var drawn = false;
    t.b.sync.refresh(t.b.srv, function () { drawn = true; });
    assert.ok(drawn);
    assert.strictEqual(t.b.history.resumePosFor(t.b.uri('/Films/a.mkv')), 50 * MIN);
    assert.strictEqual(t.b.history.snapshot().state(t.b.uri('/Films/a.mkv')).progress, 0.5);
    assert.strictEqual(t.share.writes, 1, 'the second TV had nothing to add');
});

test('finishing it on the second TV marks it watched on the first', function () {
    var t = twoTvs();
    t.a.history.saveResumePos(t.a.uri('/Films/a.mkv'), 50 * MIN, 100 * MIN);
    t.a.sync.sync(t.a.srv);
    t.time.pass(5 * MIN);
    t.b.sync.sync(t.b.srv);
    t.time.pass(50 * MIN);
    t.b.history.markWatched(t.b.uri('/Films/a.mkv'));
    t.b.sync.push(t.b.uri('/Films/a.mkv'));
    t.b.run();

    t.a.sync.refresh(t.a.srv, function () {});
    assert.ok(t.a.history.isWatched(t.a.uri('/Films/a.mkv')));
    assert.strictEqual(t.a.history.resumePosFor(t.a.uri('/Films/a.mkv')), 0);
});

test('starting over on one TV is not undone by the other TV\'s older position', function () {
    var t = twoTvs();
    t.a.history.saveResumePos(t.a.uri('/Films/a.mkv'), 50 * MIN, 100 * MIN);
    t.a.sync.sync(t.a.srv);
    t.b.sync.sync(t.b.srv);
    t.time.pass(MIN);
    t.a.history.clearResumePos(t.a.uri('/Films/a.mkv'));
    t.a.sync.sync(t.a.srv);
    assert.strictEqual(t.a.history.resumePosFor(t.a.uri('/Films/a.mkv')), 0);
    t.b.sync.sync(t.b.srv);
    assert.strictEqual(t.b.history.resumePosFor(t.b.uri('/Films/a.mkv')), 0);
    assert.ok(!files(t.share)['/Films/a.mkv'].r);

    // …and a position saved after that counts again.
    t.time.pass(MIN);
    t.b.history.saveResumePos(t.b.uri('/Films/a.mkv'), 10 * MIN, 100 * MIN);
    t.b.sync.sync(t.b.srv);
    t.a.sync.sync(t.a.srv);
    assert.strictEqual(t.a.history.resumePosFor(t.a.uri('/Films/a.mkv')), 10 * MIN);
});

test('each share carries its own files, and other history stays on the TV', function () {
    var t = twoTvs();
    t.b.history.saveResumePos(t.b.uri('/a.mkv'), 5 * MIN, 40 * MIN);
    t.b.history.saveResumePos('http://192.168.1.20:8200/play?path=%2Fother.mkv&srv=zzzz', 5 * MIN, 40 * MIN);
    t.b.history.saveResumePos('usb:/Films/c.mkv', 5 * MIN, 40 * MIN);
    t.b.sync.sync(t.b.srv);
    assert.deepStrictEqual(Object.keys(files(t.share)), ['/a.mkv']);
    assert.strictEqual(t.b.history.resumePosFor('usb:/Films/c.mkv'), 5 * MIN);
});

test('a share that cannot be read is not answered with a new file', function () {
    var t = twoTvs();
    t.a.history.saveResumePos(t.a.uri('/a.mkv'), 5 * MIN, 40 * MIN);
    t.a.sync.sync(t.a.srv);
    var before = t.share.text;

    t.share.readError = new Error('service unreachable');
    t.b.history.saveResumePos(t.b.uri('/b.mkv'), 5 * MIN, 40 * MIN);
    t.b.sync.sync(t.b.srv);
    assert.strictEqual(t.share.text, before);
    var denied = new Error('not found');
    denied.detail = 'open "/tessel-watched.json": this account is not allowed in here (STATUS_ACCESS_DENIED 0xc0000022)';
    t.share.readError = denied;
    t.b.sync.sync(t.b.srv);
    assert.strictEqual(t.share.text, before);

    t.share.readError = null;
    t.b.sync.sync(t.b.srv);
    assert.deepStrictEqual(Object.keys(files(t.share)), ['/a.mkv', '/b.mkv']);
});

test('a file from a newer Tessel is left alone; one that is not ours by content is written anew', function () {
    var t = twoTvs();
    t.a.history.saveResumePos(t.a.uri('/a.mkv'), 5 * MIN, 40 * MIN);
    var newer = JSON.stringify({ format: 'tessel-watched', version: 2, files: {} });
    t.share.text = newer;
    t.a.sync.sync(t.a.srv);
    assert.strictEqual(t.share.text, newer);

    t.share.text = 'not json';
    t.a.sync.sync(t.a.srv);
    assert.deepStrictEqual(Object.keys(files(t.share)), ['/a.mkv']);
});

test('a share that refuses the file is still read, and not written to again for ten minutes', function () {
    var t = twoTvs();
    t.a.history.markWatched(t.a.uri('/a.mkv'));
    t.a.sync.sync(t.a.srv);
    t.share.readOnly = true;
    var attempts = 0, write = t.share;
    t.b.history.saveResumePos(t.b.uri('/b.mkv'), 5 * MIN, 40 * MIN);
    t.b.sync.sync(t.b.srv);
    assert.ok(t.b.history.isWatched(t.b.uri('/a.mkv')), 'what the other TV watched still arrives');
    assert.strictEqual(write.writes, 1);

    t.share.readOnly = false;
    t.time.pass(5 * MIN);
    t.b.sync.sync(t.b.srv);
    assert.strictEqual(write.writes, 1 + attempts, 'no second try yet');
    t.time.pass(6 * MIN);
    t.b.sync.sync(t.b.srv);
    assert.strictEqual(write.writes, 2);
});

test('opening folders reads the share at most every 30 s, and a slow share does not hold a folder up', function () {
    var t = twoTvs();
    var n = 0;
    function drawn() { n++; }
    t.a.sync.refresh(t.a.srv, drawn);
    t.a.sync.refresh(t.a.srv, drawn);
    assert.deepStrictEqual([n, t.share.reads], [2, 1]);
    t.time.pass(31000);
    t.share.hold = [];
    t.a.sync.refresh(t.a.srv, drawn);
    assert.strictEqual(n, 2, 'waits for the share');
    t.a.run();                       // the 2 s cap
    assert.strictEqual(n, 3);
    t.share.hold.shift()();          // the share answers after all
    assert.strictEqual(n, 3, 'the folder is drawn once');
});

test('switched off, nothing is read or written', function () {
    var t = twoTvs();
    t.a.off();
    t.a.history.saveResumePos(t.a.uri('/a.mkv'), 5 * MIN, 40 * MIN);
    var drawn = false;
    t.a.sync.refresh(t.a.srv, function () { drawn = true; });
    t.a.sync.push(t.a.uri('/a.mkv'));
    t.a.sync.progress(t.a.uri('/a.mkv'));
    t.a.run();
    assert.ok(drawn);
    assert.deepStrictEqual([t.share.reads, t.share.writes], [0, 0]);
});

test('while a file plays its position goes to the share once a minute', function () {
    var t = twoTvs();
    var uri = t.a.uri('/a.mkv');
    for (var i = 0; i < 36; i++) {             // three minutes of 5 s checkpoints
        t.time.pass(5000);
        t.a.history.saveResumePos(uri, MIN + i * 5000, 40 * MIN);
        t.a.sync.progress(uri);
    }
    assert.strictEqual(t.share.writes, 3);
    t.a.sync.progress('usb:/Films/c.mkv');
    assert.strictEqual(t.share.reads, 3);
});

test('a position saved while the share was being read is not lost', function () {
    var t = twoTvs();
    var uri = t.a.uri('/a.mkv');
    t.a.history.saveResumePos(uri, 5 * MIN, 40 * MIN);
    t.share.hold = [];
    t.a.sync.sync(t.a.srv);
    t.time.pass(5000);
    t.a.history.saveResumePos(uri, 6 * MIN, 40 * MIN);
    t.a.sync.sync(t.a.srv);                   // asked again while busy: runs after
    t.share.hold.shift()();
    assert.strictEqual(t.a.history.resumePosFor(uri), 6 * MIN);
    assert.strictEqual(files(t.share)['/a.mkv'].r.pos, 6 * MIN);
    assert.strictEqual(t.share.hold.length, 1, 'the second request ran once the first was done');
});

test('the file keeps the 2000 files played last', function () {
    var now = 1000 * DAY, a = {};
    for (var i = 0; i < 2010; i++) a['/f' + i] = { w: now - (i + 1) * MIN };
    var m = WatchSync.mergeFiles(a, { '/new': { w: now } }, now);
    assert.strictEqual(Object.keys(m).length, 2000);
    assert.ok(m['/new'] && m['/f0'] && m['/f1998'] && !m['/f1999'] && !m['/f2009']);
});
