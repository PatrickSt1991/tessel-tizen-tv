/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Opening an MKV on a drive asks for all its text tracks by loading the
 * file whole, which is for small files only.  A 3.3 GB episode closed the
 * app (issue #273): the load had no way to be stopped and judged the size
 * by a progress event.  The player now hands over the file, whose size is
 * known before a byte is read, and stops the load when it closes. */

var assert = require('assert');
var test   = require('node:test');

global.document = {
    getElementById: function () { return null; },
    createElement:  function () { return {}; }
};
global.I18n = { t: function (key) { return key; } };
global.AssStyle = require('../../tizen-app/js/ass-style.js');

var loads = [];
global.MkvSubs = {
    isSubtitleTrack: function () { return false; },
    listTracks: function () {},
    extract: function (uri, cb, opts) {
        var load = { uri: uri, cb: cb, opts: opts, cancelled: false };
        loads.push(load);
        return { cancel: function () { load.cancelled = true; } };
    }
};
var Player = require('../../tizen-app/js/player.js');

var URI  = 'file:///opt/media/USBDriveA1/Series/Peacemaker.S02E05.2160p.mkv';
var FILE = { fileSize: 3586297856, toURI: function () { return URI; } };

test('the size is asked of the file itself', function () {
    loads.length = 0;
    Player.open(URI, { file: FILE });
    assert.strictEqual(loads.length, 1);
    assert.strictEqual(loads[0].uri, URI);
    assert.strictEqual(loads[0].opts.sizeFrom, FILE);
    Player.stop();
});

test('without a file object, of the address', function () {
    loads.length = 0;
    Player.open(URI, {});
    assert.strictEqual(loads[0].opts.sizeFrom, URI);
    Player.stop();
});

test('closing the player stops the load', function () {
    loads.length = 0;
    Player.open(URI, { file: FILE });
    assert.strictEqual(loads[0].cancelled, false);
    Player.stop();
    assert.strictEqual(loads[0].cancelled, true);
});

test('so does opening the next file', function () {
    loads.length = 0;
    Player.open(URI, { file: FILE });
    Player.open(URI.replace('E05', 'E06'), {});
    assert.strictEqual(loads[0].cancelled, true);
    assert.strictEqual(loads[1].cancelled, false);
    Player.stop();
});

test('a load that ended is not cancelled afterwards', function () {
    loads.length = 0;
    Player.open(URI, { file: FILE });
    loads[0].cb(new Error('MKV too large for in-memory extraction: 3420 MB > 200 MB'));
    Player.stop();
    assert.strictEqual(loads[0].cancelled, false);
});
