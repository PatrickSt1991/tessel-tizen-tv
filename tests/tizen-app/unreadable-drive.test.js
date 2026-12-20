/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* A drive the TV lists but won't read (issue #237): an ext4 disk on an
 * S95B, where listFiles answers with neither files nor an error.  The
 * folder view has to hear about that silence instead of waiting forever. */
'use strict';

var assert = require('assert');
var test   = require('node:test');

global.FileTypes = require('../../tizen-app/js/filetypes.js');
global.SubMatch  = require('../../tizen-app/js/sub-match.js');
var Browser = require('../../tizen-app/js/browser.js');

function folder(listFiles) { return { fullPath: '/opt/media/USBDriveA1', listFiles: listFiles }; }
function file(name) { return { name: name, isDirectory: false, fullPath: '/opt/media/USBDriveA1/' + name }; }

test('no answer at all: onSilent is called once, cb not at all', function (t, done) {
    var silent = 0, called = 0;
    Browser.listDir(folder(function () {}), function () { called++; },
        { waitMs: 10, onSilent: function () { silent++; } });
    setTimeout(function () {
        assert.strictEqual(silent, 1);
        assert.strictEqual(called, 0);
        done();
    }, 50);
});

test('an answer in time: no silence reported', function (t, done) {
    var silent = 0;
    Browser.listDir(folder(function (ok) { setTimeout(function () { ok([file('a.mkv')]); }, 5); }),
        function (err, entries) {
            assert.ifError(err);
            assert.strictEqual(entries.length, 1);
            setTimeout(function () { assert.strictEqual(silent, 0); done(); }, 40);
        },
        { waitMs: 20, onSilent: function () { silent++; } });
});

test('a late answer (a disk spinning up) still lists the folder', function (t, done) {
    var silent = 0;
    Browser.listDir(folder(function (ok) { setTimeout(function () { ok([file('a.mkv')]); }, 40); }),
        function (err, entries) {
            assert.ifError(err);
            assert.strictEqual(silent, 1, 'the silence was reported first');
            assert.strictEqual(entries[0].name, 'a.mkv');
            done();
        },
        { waitMs: 10, onSilent: function () { silent++; } });
});

test('an error in time is passed on, not reported as silence', function (t, done) {
    var silent = 0;
    Browser.listDir(folder(function (ok, fail) { fail(new Error('IOError')); }),
        function (err) {
            assert.strictEqual(err.message, 'IOError');
            setTimeout(function () { assert.strictEqual(silent, 0); done(); }, 30);
        },
        { waitMs: 10, onSilent: function () { silent++; } });
});

test('without opts it behaves as before', function (t, done) {
    Browser.listDir(folder(function (ok) { ok([]); }), function (err, entries) {
        assert.ifError(err);
        assert.deepStrictEqual(entries, []);
        done();
    });
});
