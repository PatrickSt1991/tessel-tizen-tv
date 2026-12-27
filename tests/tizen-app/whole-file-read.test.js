/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* An MKV on a drive used to be loaded whole at every open, for all its
 * text tracks at once.  A 3.3 GB episode closed the app (issue #273): the
 * load judged the size by a progress event and had no way to be stopped.
 *
 * It is now for the one case that has no other way: a small file without a
 * cue index.  Any other MKV has its tracks listed from the header and the
 * picked one read through the index.  When the load is made, the player
 * hands over the file, whose size is known before a byte is read, and
 * stops it on close. */

var assert = require('assert');
var test   = require('node:test');

global.document = {
    getElementById: function () { return null; },
    createElement:  function () { return {}; }
};
global.I18n = { t: function (key) { return key; } };
global.AssStyle = require('../../tizen-app/js/ass-style.js');

var loads = [], header;
var TEXT = { number: 3, type: 17, codec: 'S_TEXT/UTF8', lang: 'por' };
var PGS  = { number: 4, type: 17, codec: 'S_HDMV/PGS',  lang: 'eng' };
function layout(over) {
    var l = { size: 3586297856, cuesPos: -1, cuesSize: 0, cuesElementPos: -1, chapters: [] };
    for (var k in over) l[k] = over[k];
    return l;
}
global.MkvSubs = {
    isSubtitleTrack:     function (t) { return t.type === 17; },
    isTextSubtitleTrack: function (t) { return /S_TEXT/.test(t.codec); },
    listTracks: function (src, cb) { if (header) header(cb); },
    extract: function (uri, cb, opts) {
        var load = { uri: uri, cb: cb, opts: opts, cancelled: false };
        loads.push(load);
        return { cancel: function () { load.cancelled = true; } };
    }
};
var Player = require('../../tizen-app/js/player.js');

var URI  = 'file:///opt/media/USBDriveA1/Series/Peacemaker.S02E05.2160p.mkv';
var FILE = { fileSize: 3586297856, toURI: function () { return URI; } };

function noIndex(cb) { cb(null, [TEXT], layout()); }
function open(opts, how) { loads.length = 0; header = how || noIndex; Player.open(URI, opts || {}); }

test('an MKV with a cue index is not loaded whole: its tracks are read one at a time', function () {
    open({ file: FILE }, function (cb) { cb(null, [TEXT], layout({ cuesElementPos: 3586000000 })); });
    assert.strictEqual(loads.length, 0, 'the index is named by the SeekHead');
    Player.stop();
    open({ file: FILE }, function (cb) { cb(null, [TEXT], layout({ cuesPos: 4096, cuesSize: 900 })); });
    assert.strictEqual(loads.length, 0, 'or sits in front of the media');
    Player.stop();
});

test('nor one with no text in it, or before its header is read', function () {
    open({ file: FILE }, function (cb) { cb(null, [PGS], layout()); });
    assert.strictEqual(loads.length, 0, 'pictures only');
    Player.stop();
    var later;
    open({ file: FILE }, function (cb) { later = cb; });
    assert.strictEqual(loads.length, 0, 'the header decides, and it is not in yet');
    Player.stop();
    later(null, [TEXT], layout());
    assert.strictEqual(loads.length, 0, 'a header that comes in after the player closed starts nothing');
});

test('one without a cue index is, and so is one whose header cannot be read', function () {
    open({ file: FILE });
    assert.strictEqual(loads.length, 1);
    Player.stop();
    open({ file: FILE }, function (cb) { cb(new Error('no Tracks element in the first 16 MB')); });
    assert.strictEqual(loads.length, 1);
    Player.stop();
});

test('the size is asked of the file itself', function () {
    open({ file: FILE });
    assert.strictEqual(loads.length, 1);
    assert.strictEqual(loads[0].uri, URI);
    assert.strictEqual(loads[0].opts.sizeFrom, FILE);
    Player.stop();
});

test('without a file object, of the address', function () {
    open({});
    assert.strictEqual(loads[0].opts.sizeFrom, URI);
    Player.stop();
});

test('closing the player stops the load', function () {
    open({ file: FILE });
    assert.strictEqual(loads[0].cancelled, false);
    Player.stop();
    assert.strictEqual(loads[0].cancelled, true);
});

test('so does opening the next file', function () {
    open({ file: FILE });
    Player.open(URI.replace('E05', 'E06'), {});
    assert.strictEqual(loads[0].cancelled, true);
    assert.strictEqual(loads[1].cancelled, false);
    Player.stop();
});

test('a load that ended is not cancelled afterwards', function () {
    open({ file: FILE });
    loads[0].cb(new Error('MKV too large for in-memory extraction: 3420 MB > 200 MB'));
    Player.stop();
    assert.strictEqual(loads[0].cancelled, false);
});
