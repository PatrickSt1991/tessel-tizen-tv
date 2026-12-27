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
function start(store, disk) {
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
    if (disk) sandbox.tizen = { filesystem: disk };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return { Debug: sandbox.module.exports, events: events, document: doc };
}

/* The app's own folder on a TV, as tizen.filesystem.openFile gives it:
 * 'w' empties a file, 'a' adds to it, 'r' of a file that is not there
 * throws. */
function makeDisk() {
    var files = {};
    return {
        files: files,
        openFile: function (path, mode) {
            if (mode === 'r' && !Object.prototype.hasOwnProperty.call(files, path)) throw new Error('NotFoundError');
            if (mode === 'w') files[path] = '';
            if (mode === 'a' && !Object.prototype.hasOwnProperty.call(files, path)) files[path] = '';
            return {
                writeString: function (text) { files[path] += text; },
                readString:  function () { return files[path]; },
                close:       function () {}
            };
        }
    };
}

/* localStorage as the TV's engine keeps it: what was set is on disk only
 * after commit(), and an app that is ended starts again with what was
 * committed. */
function makeLateStore() {
    var live = makeStore(), onDisk = {};
    live.commit  = function () { onDisk = JSON.parse(JSON.stringify(live.data)); };
    live.restart = function () {
        Object.keys(live.data).forEach(function (k) { delete live.data[k]; });
        Object.keys(onDisk).forEach(function (k) { live.data[k] = onDisk[k]; });
    };
    return live;
}

test('on a TV the lines are in files, so what localStorage had not put on disk yet is not lost', function () {
    var store = makeLateStore(), disk = makeDisk();
    var a = start(store, disk);
    a.Debug.browse('listDir /opt/media/USBDriveA1/Animes');
    store.commit();                             // five seconds in
    a.Debug.player('open url=file:///opt/media/USBDriveA1/film.mkv');
    a.Debug.player('the last line before the TV ended the app');
    store.restart();                            // ended before the next commit

    var b = start(store, disk);
    var text = b.Debug.exportCrashText({});
    assert.ok(/\[BOOT\].*log kept in file/.test(text), 'the log says where it is kept');
    assert.ok(/the last line before the TV ended the app\n$/.test(text), text);
    assert.strictEqual(Object.keys(store.data).filter(function (k) { return /debuglog/.test(k); }).length, 0,
                       'nothing of it in localStorage');
});

test('in files, too: kept until the next crash, a clean end leaves nothing, the newest lines stay', function () {
    var store = makeStore(), disk = makeDisk();
    var a = start(store, disk);
    for (var i = 0; i < 2000; i++) a.Debug.player('line ' + i);
    a.Debug.player('two\nlines in one');
    a.Debug.player('the first crash');

    var b = start(store, disk);
    b.Debug.player('a quiet session');
    b.Debug.endsCleanly(true);

    var c = start(store, disk);
    var text = c.Debug.exportCrashText({});
    assert.ok(/the first crash\n$/.test(text), 'still the first crash');
    assert.ok(/two lines in one/.test(text), 'a line stays one line');
    assert.ok(/line 1999/.test(text));
    assert.ok(!/\] line 100\n/.test(text), 'the oldest lines made room');
    assert.ok(!/a quiet session/.test(text));
    c.Debug.endsCleanly(true);
    assert.ok(/the first crash/.test(start(store, disk).Debug.exportCrashText({})), 'and after a clean session');
    assert.ok(Object.keys(disk.files).length <= 4 * 13 + 1, 'files: ' + Object.keys(disk.files).length);
});

test('a slot taken again does not show the lines of the session that had it before', function () {
    var store = makeStore(), disk = makeDisk();
    var a = start(store, disk);
    for (var i = 0; i < 120; i++) a.Debug.player('old session line ' + i);
    a.Debug.endsCleanly(true);
    start(store, disk).Debug.player('the crash');           // the same slot, written over
    var text = start(store, disk).Debug.exportCrashText({});
    assert.ok(/the crash\n$/.test(text));
    assert.ok(!/old session/.test(text), text);
});

test('a folder that cannot be written falls back to localStorage', function () {
    var store = makeStore(), disk = makeDisk();
    disk.openFile = function () { throw new Error('IOError'); };
    start(store, disk).Debug.player('kept the old way');
    var b = start(store, disk);
    assert.ok(/kept the old way\n$/.test(b.Debug.exportCrashText({})));
    assert.ok(/log kept in localStorage/.test(b.Debug.exportCrashText({})));
});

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

test('a crash log stays through later starts, and a second crash does not take its place (issue #273)', function () {
    var store = makeStore();
    start(store).Debug.player('the first crash');

    var b = start(store);                      // the viewer does not save it yet
    b.Debug.player('a quiet session');
    b.Debug.endsCleanly(true);
    var c = start(store);
    assert.ok(/the first crash\n$/.test(c.Debug.exportCrashText({})), 'still the first crash');
    assert.ok(!/a quiet session/.test(c.Debug.exportCrashText({})));
    assert.strictEqual(c.Debug.crashLog().sessions, 1);
    c.Debug.player('the second crash');

    var d = start(store);
    var text = d.Debug.exportCrashText({ TV: 'QE55' });
    assert.ok(/the last 2 sessions that ended unexpectedly, oldest first/.test(text));
    assert.ok(/TV: QE55/.test(text));
    assert.ok(text.indexOf('the first crash') < text.indexOf('the second crash'), 'oldest first');
    assert.ok(/the second crash\n$/.test(text), 'the text ends on the newest');
    assert.strictEqual((text.match(/=== session started /g) || []).length, 2);
    assert.strictEqual(d.Debug.crashLog().sessions, 2);
    assert.ok(d.Debug.crashLog().started >= c.Debug.crashLog().started, 'named after the newest');
});

test('three are kept; a fourth lets the oldest go', function () {
    var store = makeStore(), disk = makeDisk();
    ['one', 'two', 'three', 'four'].forEach(function (n) { start(store, disk).Debug.player('crash ' + n); });
    var e = start(store, disk);
    var text = e.Debug.exportCrashText({});
    assert.strictEqual(e.Debug.crashLog().sessions, 3);
    assert.ok(!/crash one/.test(text), 'the oldest made room');
    assert.ok(/crash two[\s\S]*crash three[\s\S]*crash four\n$/.test(text));
    e.Debug.endsCleanly(true);
    assert.strictEqual(start(store, disk).Debug.crashLog().sessions, 3, 'a clean session takes none away');
});

test('what a version with one crash slot left is still offered', function () {
    var store = makeStore();
    store.setItem('vlctv_debuglog_v1', JSON.stringify({
        cur: 'a', crash: 'b',
        a: { started: '2026-12-24T22:40:00.000Z', clean: true,  first: 0, last: 0 },
        b: { started: '2026-12-24T22:37:33.328Z', clean: false, first: 0, last: 0 } }));
    store.setItem('vlctv_debuglog_v1_b_0', JSON.stringify(['[0.068] #1 [BOOT] Tessel starting', '[5.053] #12 [BROWSE]   4 entries']));
    var kept = start(store).Debug;
    assert.strictEqual(kept.crashLog().started, '2026-12-24T22:37:33.328Z');
    assert.ok(/4 entries\n$/.test(kept.exportCrashText({})));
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
    assert.ok(stored.length <= 12, 'four slots of three chunks at most: ' + stored.length);
});

test('storage that refuses to write leaves the log in memory', function () {
    var store = makeStore();
    store.setItem = function () { throw new Error('QuotaExceededError'); };
    var a = start(store);
    a.Debug.player('still logged');
    assert.ok(/still logged/.test(a.Debug.exportText({})));
    assert.strictEqual(a.Debug.crashLog(), null);
});

/* An app the TV ends for want of memory says nothing on its way out: the
 * log has to have said it before (issue #273). */
test('memory() gives the TV\'s free memory and the heap, or nothing where neither is told', function () {
    var a = start(makeStore());
    assert.strictEqual(a.Debug.memory(), '');

    var disk = makeDisk();
    disk.openFile = function () { throw new Error('no files here'); };
    var events = {};
    var sandbox = {
        module: { exports: {} }, console: { log: function () {}, error: function () {} },
        localStorage: makeStore(),
        document: { readyState: 'complete', addEventListener: function () {}, getElementById: function () { return null; } },
        window: { addEventListener: function (n, f) { events[n] = f; } },
        navigator: { userAgent: 'test' }, location: { href: 'file:///index.html' },
        XMLHttpRequest: function () {}, Image: function () {},
        tizen: { filesystem: disk, systeminfo: {
            getAvailableMemory: function () { return 412 * 1048576; },
            getTotalMemory:     function () { return 2048 * 1048576; } } },
        performance: { memory: { usedJSHeapSize: 37 * 1048576 } }
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    assert.strictEqual(sandbox.module.exports.memory(), 'mem free 412 of 2048 MB, heap 37 MB');
});
