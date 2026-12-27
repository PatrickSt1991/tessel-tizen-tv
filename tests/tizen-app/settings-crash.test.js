/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* A setting changed just before the app closed by itself was back at its
 * old value afterwards (issue #273): localStorage is put on disk seconds
 * to a minute after it is set, and an app the TV ends loses the rest.
 * Every save also goes to a file in the app's own folder. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/settings.js'), 'utf8');
var KEY = 'vlctv_settings_v1';

/* localStorage as the TV keeps it: on disk only after commit(); an app
 * that is ended starts again with what was committed. */
function makeStore() {
    var live = {}, onDisk = {};
    return {
        live: live,
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(live, k) ? live[k] : null; },
        setItem: function (k, v) { live[k] = String(v); },
        commit:  function () { onDisk = JSON.parse(JSON.stringify(live)); },
        crash:   function () {
            Object.keys(live).forEach(function (k) { delete live[k]; });
            Object.keys(onDisk).forEach(function (k) { live[k] = onDisk[k]; });
        }
    };
}
function makeDisk() {
    var files = {};
    return {
        files: files,
        openFile: function (p, mode) {
            if (mode === 'r' && !Object.prototype.hasOwnProperty.call(files, p)) throw new Error('NotFoundError');
            if (mode === 'w') files[p] = '';
            return {
                writeString: function (t) { files[p] += t; },
                readString:  function () { return files[p]; },
                close:       function () {}
            };
        }
    };
}
var clock = 1798000000000;
function start(store, disk) {
    var sandbox = {
        module: { exports: {} },
        localStorage: store,
        navigator: { userAgent: 'test' },
        document:  { createElement: function () { return { canPlayType: function () { return ''; } }; } },
        Date: { now: function () { return clock; } }
    };
    if (disk) sandbox.tizen = { filesystem: disk };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return sandbox.module.exports.Settings;
}

test('a setting changed just before the TV ended the app is still changed afterwards', function () {
    var store = makeStore(), disk = makeDisk();
    var a = start(store, disk);
    a.set('subtitleLang', 'pt');
    store.commit();                         // this much reached the disk
    clock += 60000;
    a.set('subtitleLang', 'off');           // set, and the app is ended before the next commit
    store.crash();
    assert.strictEqual(JSON.parse(store.live[KEY]).subtitleLang, 'pt', 'localStorage has the old value');

    var b = start(store, disk);
    assert.strictEqual(b.get('subtitleLang'), 'off');
    assert.strictEqual(JSON.parse(store.live[KEY]).subtitleLang, 'off', 'and localStorage is put right');
});

test('without the file it would be lost, which is what happened', function () {
    var store = makeStore();
    var a = start(store);
    a.set('subtitleLang', 'pt');
    store.commit();
    a.set('subtitleLang', 'off');
    store.crash();
    assert.strictEqual(start(store).get('subtitleLang'), 'pt');
});

test('a backup restored into localStorage is not overruled by the file', function () {
    var store = makeStore(), disk = makeDisk();
    var a = start(store, disk);
    a.set('autoPlay', false);
    // backup.js writes the settings key and the app starts again.
    var restored = JSON.parse(store.live[KEY]);
    restored.autoPlay = true; restored.uiLanguage = 'nl-NL';
    store.setItem(KEY, JSON.stringify(restored));

    var b = start(store, disk);
    assert.strictEqual(b.get('autoPlay'), true);
    assert.strictEqual(b.get('uiLanguage'), 'nl-NL');
    clock += 1000;
    b.set('repeatMode', 'all');
    assert.strictEqual(JSON.parse(disk.files['wgt-private/tessel-settings.json']).settings.uiLanguage, 'nl-NL',
                       'the next save takes the file along');
});

test('a clock that went back does not make an old save the newer one', function () {
    var store = makeStore(), disk = makeDisk();
    var a = start(store, disk);
    a.set('subtitleSize', 'large');
    clock -= 86400000;                      // the TV lost its time
    a.set('subtitleSize', 'small');
    store.commit();
    var b = start(store, disk);
    assert.strictEqual(b.get('subtitleSize'), 'small');
    b.set('subtitleSize', 'xlarge');
    store.crash();
    assert.strictEqual(start(store, disk).get('subtitleSize'), 'xlarge');
});

test('a folder that cannot be written, or a file that is not settings, changes nothing', function () {
    var store = makeStore(), disk = makeDisk();
    disk.openFile = function () { throw new Error('IOError'); };
    var a = start(store, disk);
    a.set('repeatMode', 'one');
    assert.strictEqual(start(store, disk).get('repeatMode'), 'one');

    var bad = makeDisk();
    bad.files['wgt-private/tessel-settings.json'] = '{"at":99999999999999,"settings":"nope"}';
    assert.strictEqual(start(store, bad).get('repeatMode'), 'one');
    bad.files['wgt-private/tessel-settings.json'] = 'not json';
    assert.strictEqual(start(store, bad).get('repeatMode'), 'one');
});
