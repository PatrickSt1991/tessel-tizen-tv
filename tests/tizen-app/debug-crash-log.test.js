/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* The debug log outlives a crash (issue #273): the app closed by itself
 * while a file played, and the log, held in memory, went with it. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var SRC = fs.readFileSync(
    path.join(__dirname, '../../tizen-app/js/debug.js'), 'utf8');

function makeStore() {
    var data = {};
    return {
        data: data,
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
        setItem: function (k, v) { data[k] = String(v); },
        removeItem: function (k) { delete data[k]; },
        key: function (i) { return Object.keys(data)[i] || null; },
        get length() { return Object.keys(data).length; }
    };
}

/* One start of the app over `store`, which is what the TV keeps between
 * starts.  Returns Debug and the page events debug.js listens for. */
function start(store) {
    var events = {};
    var doc = {
        readyState: 'complete', hidden: false,
        addEventListener: function (name, fn) { events[name] = fn; },
        getElementById: function () { return null; }
    };
    var sandbox = {
        module:  { exports: {} },
        console: { log: function () {}, error: function () {} },
        localStorage: store,
        document: doc,
        window:    { addEventListener: function (name, fn) { events[name] = fn; } },
        navigator: { userAgent: 'test' },
        location:  { href: 'file:///index.html' },
        XMLHttpRequest: function () {},
        Image: function () {}
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return { Debug: sandbox.module.exports, events: events, document: doc };
}

test('a first start has no earlier log to offer', function () {
    assert.strictEqual(start(makeStore()).Debug.crashLog(), null);
});

test('the log of a session that just stopped is there at the next start', function () {
    var store = makeStore();
    var a = start(store);
    a.Debug.player('open url=file:///opt/media/USBDriveA1/film.mkv');
    a.Debug.player('MKV header declares 4 subtitle track(s)');
    // No exit, no event: the app hung and the TV ended it.

    var b = start(store);
    var kept = b.Debug.crashLog();
    assert.ok(kept, 'the session that ended unexpectedly is kept');
    assert.ok(!isNaN(new Date(kept.started).getTime()), 'and says when it started');
    var text = b.Debug.exportCrashText({ TV: 'QE55' });
    assert.ok(/ended unexpectedly/.test(text));
    assert.ok(/TV: QE55/.test(text));
    assert.ok(/\[BOOT\]/.test(text), 'from its first line');
    assert.ok(/\[PLAYER\] MKV header declares 4 subtitle track\(s\)\n$/.test(text), 'to its last');
});

test('a session closed by the viewer leaves nothing to offer', function () {
    var store = makeStore();
    var a = start(store);
    a.Debug.player('played a film');
    a.Debug.endsCleanly(true);
    assert.strictEqual(start(store).Debug.crashLog(), null);
});

test('ending in the background is no crash, ending after coming back is', function () {
    var store = makeStore();
    var a = start(store);
    a.document.hidden = true;
    a.events.visibilitychange();
    assert.strictEqual(start(store).Debug.crashLog(), null, 'ended by the TV while hidden');

    var c = start(store);
    c.document.hidden = true;  c.events.visibilitychange();
    c.document.hidden = false; c.events.visibilitychange();
    c.Debug.player('back on screen');
    assert.ok(start(store).Debug.crashLog(), 'on screen again when it ended');
});

test('the crash log stays through later starts until the app crashes again', function () {
    var store = makeStore();
    start(store).Debug.player('the first crash');

    var b = start(store);                      // the viewer does not save it yet
    b.Debug.player('a quiet session');
    b.Debug.endsCleanly(true);
    var c = start(store);
    assert.ok(/the first crash/.test(c.Debug.exportCrashText({})), 'still the first crash');
    assert.ok(!/a quiet session/.test(c.Debug.exportCrashText({})));
    c.Debug.player('the second crash');

    var d = start(store);
    assert.ok(/the second crash/.test(d.Debug.exportCrashText({})));
    assert.ok(!/the first crash/.test(d.Debug.exportCrashText({})), 'the older one made room');
});

test('only the newest lines are kept, and what is stored stays bounded', function () {
    var store = makeStore();
    var a = start(store);
    for (var i = 0; i < 2000; i++) a.Debug.player('line ' + i);
    a.Debug.player(new Array(5000).join('x'));
    a.Debug.player('the very last line');

    var stored = Object.keys(store.data).filter(function (k) { return /^vlctv_debuglog_v1_/.test(k); });
    assert.ok(stored.length <= 12, 'chunks kept: ' + stored.length);

    var text = start(store).Debug.exportCrashText({});
    assert.ok(/the very last line\n$/.test(text));
    assert.ok(/line 1999/.test(text));
    assert.ok(!/\] line 100\n/.test(text), 'the oldest lines made room');
    assert.ok(text.length < 200000, 'a long line is cut: ' + text.length);
});

test('a start cleans up what earlier sessions left behind', function () {
    var store = makeStore();
    for (var n = 0; n < 6; n++) {
        var s = start(store);
        for (var i = 0; i < 120; i++) s.Debug.player('session ' + n + ' line ' + i);
        if (n % 2) s.Debug.endsCleanly(true);
    }
    var stored = Object.keys(store.data).filter(function (k) { return /^vlctv_debuglog_v1_/.test(k); });
    assert.ok(stored.length <= 6, 'two sessions of three chunks at most: ' + stored.length);
});

test('storage that refuses to write leaves the log in memory', function () {
    var store = makeStore();
    store.setItem = function () { throw new Error('QuotaExceededError'); };
    var a = start(store);
    a.Debug.player('still logged');
    assert.ok(/still logged/.test(a.Debug.exportText({})));
    assert.strictEqual(a.Debug.crashLog(), null);
});
