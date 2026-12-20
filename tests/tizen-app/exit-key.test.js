/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #219: the app registers the remote's Exit key, so the TV leaves the
 * key to the app.  It has to close the app, from any screen. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var JS = path.join(__dirname, '../../tizen-app/js');
var REMOTE = fs.readFileSync(path.join(JS, 'remote.js'), 'utf8');
var APP    = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');

test('the Exit key the app registers closes the app before any screen gets the key', function () {
    assert.ok(/'Exit'/.test(REMOTE), 'remote.js registers Exit');
    var handler = APP.slice(APP.indexOf('function globalKeyHandler('));
    var exit = handler.indexOf('if (code === K.EXIT)');
    assert.ok(exit > 0, 'globalKeyHandler handles K.EXIT');
    assert.ok(/exitApp\(\);\s*return true;/.test(handler.slice(exit, exit + 300)), 'by closing the app');
    assert.ok(exit < handler.indexOf('backgroundKeys(code)'), 'ahead of the per-screen handling');
    assert.ok(exit < handler.indexOf('switch (code)'), 'ahead of the key switch');
});

test('the screens that swallow every other key let Exit through', function () {
    ['folder-play.js', 'viewer.js'].forEach(function (f) {
        var src = fs.readFileSync(path.join(JS, f), 'utf8');
        assert.ok(/return code !== (Remote\.KEY|K)\.EXIT;/.test(src), f + ' passes Exit on');
    });
});
