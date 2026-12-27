/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* What the app remembers is in localStorage, which the TV's engine puts on
 * disk seconds to a minute after it is set.  An app the TV ends in between
 * starts again with the old state: a setting changed just before a crash
 * was back at its old value (issue #273), and a server added, a favourite
 * or a film marked watched goes the same way.  durable-store.js keeps
 * every entry as a file as well and puts back what localStorage lost. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/durable-store.js'), 'utf8');

/* The TV: localStorage that is on disk only after commit(), and the app's
 * own folder, which keeps what is written to it. */
function makeTv(opts) {
    opts = opts || {};
    var tv = { live: {}, onDisk: {}, files: {}, writes: [], clock: 1798000000000 };
    tv.commit = function () { tv.onDisk = JSON.parse(JSON.stringify(tv.live)); };
    tv.disk = {
        openFile: function (p, mode) {
            if (opts.noFolder) throw new Error('IOError');
            if (mode === 'r' && !Object.prototype.hasOwnProperty.call(tv.files, p)) throw new Error('NotFoundError');
            if (mode === 'w') { tv.files[p] = ''; tv.writes.push(p); }
            return {
                writeString: function (t) { tv.files[p] += t; },
                readString:  function () { return tv.files[p]; },
                close:       function () {}
            };
        }
    };
    /* One start of the app.  crashed: the last one was ended by the TV, so
     * localStorage is what had been committed. */
    tv.start = function (crashed) {
        if (crashed) tv.live = JSON.parse(JSON.stringify(tv.onDisk));
        var live = tv.live;
        function Storage() {}
        Storage.prototype.getItem    = function (k) { return Object.prototype.hasOwnProperty.call(live, k) ? live[k] : null; };
        Storage.prototype.setItem    = function (k, v) { live[k] = String(v); };
        Storage.prototype.removeItem = function (k) { delete live[k]; };
        Storage.prototype.clear      = function () { Object.keys(live).forEach(function (k) { delete live[k]; }); };
        Storage.prototype.key        = function (i) { var k = Object.keys(live)[i]; return k === undefined ? null : k; };
        Object.defineProperty(Storage.prototype, 'length', { get: function () { return Object.keys(live).length; } });
        var storage = new Storage();
        if (opts.frozenStorage) {
            // An engine whose Storage cannot be wrapped: the methods are the object's own.
            storage = { getItem: Storage.prototype.getItem, key: Storage.prototype.key,
                        setItem: Storage.prototype.setItem, removeItem: Storage.prototype.removeItem };
            Object.defineProperty(storage, 'length', { get: function () { return Object.keys(live).length; } });
            Object.freeze(storage);
        }
        var timers = [];
        var sandbox = {
            module: { exports: {} },
            localStorage: storage,
            setTimeout:  function (fn) { timers.push(fn); return timers.length; },
            clearTimeout: function () {},
            setInterval: function (fn) { sandbox.tick = fn; return 1; },
            Date: { now: function () { return tv.clock; } },
            Object: Object, JSON: JSON, Math: Math, String: String, Number: Number
        };
        if (!opts.noApi) sandbox.tizen = { filesystem: tv.disk };
        vm.createContext(sandbox);
        vm.runInContext(SRC, sandbox);
        var app = { store: sandbox.module.exports, ls: storage,
                    /* a quarter of a second goes by */
                    later: function () { tv.clock += 250; var run = timers; timers = []; run.forEach(function (f) { f(); }); },
                    scan:  function () { tv.clock += 5000; if (sandbox.tick) sandbox.tick(); app.later(); } };
        return app;
    };
    return tv;
}
function json(v) { return JSON.stringify(v); }

test('a setting changed just before the TV ended the app is still changed afterwards', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'pt' }));
    a.later();
    tv.commit();                                    // this much reached the disk
    tv.clock += 60000;
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'off' }));
    a.later();                                      // and the app is ended before the next commit

    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_settings_v1'), json({ subtitleLang: 'off' }));
    assert.strictEqual(b.store.restored(), 1);
    assert.ok(/storage also kept in files, 1 entry put back that localStorage had lost/.test(b.store.status()), b.store.status());
});

test('so is a server that was added, a favourite that was taken off and a film that was watched', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_smb_v1', json([{ host: 'nas' }]));
    a.ls.setItem('vlctv_favorites_v1', json(['a', 'b']));
    a.later();
    tv.commit();
    a.ls.setItem('vlctv_smb_v1', json([{ host: 'nas' }, { host: 'attic' }]));
    a.ls.removeItem('vlctv_favorites_v1');
    a.ls.setItem('vlctv_watched_v1', json({ 'film.mkv': 1 }));
    a.later();

    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_smb_v1'), json([{ host: 'nas' }, { host: 'attic' }]));
    assert.strictEqual(b.ls.getItem('vlctv_favorites_v1'), null, 'what was removed stays removed');
    assert.strictEqual(b.ls.getItem('vlctv_watched_v1'), json({ 'film.mkv': 1 }));
    assert.strictEqual(b.store.restored(), 3);
});

test('without the files it is lost, which is what happened', function () {
    var tv = makeTv({ noApi: true });
    var a = tv.start();
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'pt' }));
    tv.commit();
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'off' }));
    a.later();
    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_settings_v1'), json({ subtitleLang: 'pt' }));
    assert.ok(/localStorage only \(no file API on this TV\)/.test(b.store.status()));
});

test('a start after a clean end reads the index and puts nothing back', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_recent_v1', json(['x']));
    a.later();
    tv.commit();
    tv.clock += 3600000;
    var b = tv.start(true);                         // even "crashed": nothing was pending
    assert.strictEqual(b.store.restored(), 0);
    assert.strictEqual(b.ls.getItem('vlctv_recent_v1'), json(['x']));
    assert.strictEqual(b.store.status(), 'storage also kept in files');
});

test('what localStorage has that is newer than its file is not overruled', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_resume_v1', json({ pos: 100 }));
    a.later();
    a.ls.setItem('vlctv_resume_v1', json({ pos: 200 }));   // set, and committed before its file was written
    tv.commit();
    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_resume_v1'), json({ pos: 200 }));
    assert.strictEqual(b.store.restored(), 0);
});

test('a backup restored into localStorage goes to the files like any other change', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_settings_v1', json({ autoPlay: false }));
    a.later();
    tv.commit();
    a.ls.setItem('vlctv_settings_v1', json({ autoPlay: true, uiLanguage: 'nl-NL' }));    // backup.js
    a.later();
    assert.strictEqual(tv.start(true).ls.getItem('vlctv_settings_v1'), json({ autoPlay: true, uiLanguage: 'nl-NL' }));
});

test('what was there before this version is copied to files at the first start', function () {
    var tv = makeTv();
    tv.live = { vlctv_smb_v1: json([{ host: 'nas' }]), vlctv_settings_v1: json({ autoPlay: true }) };
    tv.commit();
    var a = tv.start();
    a.later();
    a.ls.setItem('vlctv_smb_v1', json([]));
    a.later();
    tv.live = {};                                   // the TV dropped its localStorage altogether
    tv.onDisk = {};
    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_settings_v1'), json({ autoPlay: true }));
    assert.strictEqual(b.ls.getItem('vlctv_smb_v1'), json([]));
});

test('one entry changed is one entry written, not all of them', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_smb_v1', json([{ host: 'nas' }]));
    a.ls.setItem('vlctv_watched_v1', json({}));
    a.later();
    tv.writes.length = 0;
    for (var i = 0; i < 20; i++) a.ls.setItem('vlctv_resume_v1', json({ pos: i }));     // a burst
    a.later();
    assert.deepStrictEqual(tv.writes.filter(function (p) { return !/index\.json$/.test(p); }).length, 1, tv.writes.join(' '));
    assert.strictEqual(tv.writes.length, 2, 'its file and the index');
    assert.ok(/vlctv_resume_v1/.test(tv.writes[0]));
});

test('the debug log and its own bookkeeping are not kept here, nor is a cache of megabytes', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_debuglog_v1_a_0', '["a line"]');
    a.ls.setItem('tessel_tmdb_v1', new Array(1024 * 1024 + 2).join('x'));
    a.ls.setItem('vlctv_settings_v1', json({}));
    a.later();
    var names = Object.keys(tv.files).join(' ');
    assert.ok(!/debuglog/.test(names), names);
    assert.ok(!/tessel_store_at/.test(names), names);
    var cache = Object.keys(tv.files).filter(function (p) { return /tessel_tmdb_v1/.test(p); })[0];
    assert.strictEqual(tv.files[cache], '', 'the cache is not copied');
    tv.commit();
    tv.live.tessel_tmdb_v1 = 'changed and committed'; tv.commit();
    assert.strictEqual(tv.start(true).ls.getItem('tessel_tmdb_v1'), 'changed and committed', 'and never put back');
});

test('clear() is a removal of everything', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_favorites_v1', json(['a']));
    a.later();
    tv.commit();
    a.ls.clear();
    a.later();
    assert.strictEqual(tv.start(true).ls.getItem('vlctv_favorites_v1'), null);
});

test('a TV\'s clock that went back does not make an old write the newer one', function () {
    var tv = makeTv();
    var a = tv.start();
    a.ls.setItem('vlctv_settings_v1', json({ size: 'large' }));
    a.later();
    tv.clock -= 86400000;
    a.ls.setItem('vlctv_settings_v1', json({ size: 'small' }));
    a.later();
    tv.commit();
    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_settings_v1'), json({ size: 'small' }));
    b.ls.setItem('vlctv_settings_v1', json({ size: 'xlarge' }));
    b.later();
    assert.strictEqual(tv.start(true).ls.getItem('vlctv_settings_v1'), json({ size: 'xlarge' }));
});

test('an engine whose Storage cannot be wrapped is looked through every few seconds instead', function () {
    var tv = makeTv({ frozenStorage: true });
    var a = tv.start();
    assert.ok(/looked through every 5 s/.test(a.store.status()), a.store.status());
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'pt' }));
    a.scan();
    tv.commit();
    a.ls.setItem('vlctv_settings_v1', json({ subtitleLang: 'off' }));
    a.ls.removeItem('vlctv_settings_v1');
    a.ls.setItem('vlctv_smb_v1', json([1]));
    a.scan();
    var b = tv.start(true);
    assert.strictEqual(b.ls.getItem('vlctv_settings_v1'), null);
    assert.strictEqual(b.ls.getItem('vlctv_smb_v1'), json([1]));
});

test('a folder that cannot be written leaves the app as it was', function () {
    var tv = makeTv({ noFolder: true });
    var a = tv.start();
    a.ls.setItem('vlctv_settings_v1', json({ repeatMode: 'one' }));
    a.later();
    assert.strictEqual(a.ls.getItem('vlctv_settings_v1'), json({ repeatMode: 'one' }));
    assert.ok(/localStorage only/.test(a.store.status()));
});

test('it is loaded before anything that reads localStorage', function () {
    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    var first = /<script src="js\/([a-z0-9-]+)\.js">/.exec(html);
    assert.strictEqual(first[1], 'durable-store');
});
