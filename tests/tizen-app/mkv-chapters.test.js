/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #253: the chapters of an MKV, read with the rest of its header. */

var assert = require('assert');
var test   = require('node:test');
global.AssStyle = require('../../tizen-app/js/ass-style.js');
var MkvSubs = require('../../tizen-app/js/mkv-subs.js');

/* ── Minimal EBML writer (as in mkv-subs.test.js) ───────────────────── */

var ID = {
    EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74,
    INFO: 0x1549A966, TIMECODESCALE: 0x2AD7B1, DURATION: 0x4489,
    SEEK: 0x4DBB, SEEKID: 0x53AB, SEEKPOSITION: 0x53AC,
    TRACKS: 0x1654AE6B, TRACKENTRY: 0xAE, TRACKNUMBER: 0xD7, TRACKTYPE: 0x83, CODECID: 0x86,
    CLUSTER: 0x1F43B675,
    CHAPTERS: 0x1043A770, EDITION: 0x45B9, EDITIONORDERED: 0x45DD,
    ATOM: 0xB6, START: 0x91, END: 0x92, HIDDEN: 0x98, ENABLED: 0x4598,
    DISPLAY: 0x80, STRING: 0x85
};

function idBytes(id) {
    var out = [];
    var n = id;
    while (n > 0) { out.unshift(n & 0xff); n = Math.floor(n / 256); }
    return out;
}
// 4-byte vint: marker bit at 0x10, 28 bits of length.
function sizeBytes(len) {
    return [0x10 | ((len >>> 24) & 0x0f), (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff];
}
function concat() {
    var out = [];
    for (var i = 0; i < arguments.length; i++) out = out.concat(arguments[i]);
    return out;
}
function el(id, payload) { return concat(idBytes(id), sizeBytes(payload.length), payload); }
function str(s) { return Array.prototype.slice.call(Buffer.from(s, 'utf8')); }
function u8(n) { return [n & 0xff]; }
function filler(n) { var a = []; for (var i = 0; i < n; i++) a.push(0); return a; }
// An 8-byte big-endian integer: chapter times are nanoseconds.
function u64(n) {
    var out = [];
    for (var i = 0; i < 8; i++) { out.unshift(n % 256); n = Math.floor(n / 256); }
    return out;
}
function f64(x) {
    var b = Buffer.alloc(8); b.writeDoubleBE(x);
    return Array.prototype.slice.call(b);
}

function mkvFile(segmentChildren) {
    return Buffer.from(concat(el(ID.EBML, str('matroska')), el(ID.SEGMENT, segmentChildren)));
}
function tracksEl() {
    return el(ID.TRACKS, el(ID.TRACKENTRY, concat(
        el(ID.TRACKNUMBER, u8(1)), el(ID.TRACKTYPE, u8(1)), el(ID.CODECID, str('V_MPEGH/ISO/HEVC')))));
}
function infoEl(durationMs) {
    return el(ID.INFO, concat(el(ID.TIMECODESCALE, [0x0f, 0x42, 0x40]), el(ID.DURATION, f64(durationMs))));
}
function chapter(startMs, name, opts) {
    opts = opts || {};
    var body = el(ID.START, u64(startMs * 1e6));
    if (opts.endMs)             body = concat(body, el(ID.END, u64(opts.endMs * 1e6)));
    if (opts.hidden)            body = concat(body, el(ID.HIDDEN, u8(1)));
    if (opts.enabled === false) body = concat(body, el(ID.ENABLED, u8(0)));
    if (name) body = concat(body, el(ID.DISPLAY, el(ID.STRING, str(name))));
    return el(ID.ATOM, body);
}
function chaptersEl(atoms, editionExtra) {
    return el(ID.CHAPTERS, el(ID.EDITION, concat(editionExtra || [], atoms)));
}
function seekHeadTo(id, pos) {
    return el(ID.SEEKHEAD, el(ID.SEEK, concat(el(ID.SEEKID, idBytes(id)), el(ID.SEEKPOSITION, u64(pos)))));
}

/* declaredSize larger than the bytes on hand stands for the film behind
 * the header: a read out there fails, as it would past the end. */
function stubReader(buf, declaredSize) {
    return {
        getSize: function (cb) { setImmediate(function () { cb(null, declaredSize || buf.length); }); },
        readRange: function (off, len, cb) {
            var end = Math.min(off + len, buf.length);
            if (off >= buf.length) { setImmediate(function () { cb(Error('read past EOF')); }); return; }
            var slice = buf.subarray(off, end);
            setImmediate(function () {
                cb(null, slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength));
            });
        },
        close: function () {}
    };
}
function listLayout(reader) {
    return new Promise(function (resolve, reject) {
        MkvSubs.listTracks(reader, function (err, tracks, layout) {
            if (err) reject(err); else resolve(layout);
        });
    });
}

/* ── Tests ──────────────────────────────────────────────────────────── */

test('the chapters in front of the media come out with their names and times', async function () {
    var atoms = concat(
        chapter(0, 'Prologue'),
        chapter(60000, 'Opening', { endMs: 150000 }),
        chapter(150000, 'Episode'),
        chapter(1300000, 'Ending'));
    var buf = mkvFile(concat(infoEl(1420000), chaptersEl(atoms), tracksEl(), el(ID.CLUSTER, filler(16))));
    var layout = await listLayout(stubReader(buf));
    assert.deepStrictEqual(layout.chapters, [
        { start: 0,       end: 60000,   name: 'Prologue' },
        { start: 60000,   end: 150000,  name: 'Opening' },
        { start: 150000,  end: 1300000, name: 'Episode' },
        // No end of its own and no chapter after it: the end of the file.
        { start: 1300000, end: 1420000, name: 'Ending' }
    ]);
    assert.strictEqual(layout.tracks.length, 1);
});

test('chapters written after the media are found through the SeekHead', async function () {
    var tracks  = tracksEl();
    var cluster = el(ID.CLUSTER, filler(64));
    var info    = infoEl(600000);
    // SeekPosition counts from the Segment's first data byte.
    var pos = seekHeadTo(ID.CHAPTERS, 0).length + info.length + tracks.length + cluster.length;
    var buf = mkvFile(concat(seekHeadTo(ID.CHAPTERS, pos), info, tracks, cluster,
                             chaptersEl(concat(chapter(0, 'Intro'), chapter(30000, 'Show')))));
    var layout = await listLayout(stubReader(buf));
    assert.deepStrictEqual(layout.chapters, [
        { start: 0,     end: 30000,  name: 'Intro' },
        { start: 30000, end: 600000, name: 'Show' }
    ]);
});

test('hidden and disabled chapters are left out, and an ordered edition whole', async function () {
    var atoms = concat(
        chapter(0, 'Intro'),
        chapter(20000, 'Secret', { hidden: true }),
        chapter(40000, 'Off', { enabled: false }),
        chapter(60000, 'Show'));
    var plain = mkvFile(concat(infoEl(100000), chaptersEl(atoms), tracksEl()));
    assert.deepStrictEqual((await listLayout(stubReader(plain))).chapters, [
        { start: 0,     end: 60000,  name: 'Intro' },
        { start: 60000, end: 100000, name: 'Show' }
    ]);
    var ordered = mkvFile(concat(infoEl(100000), chaptersEl(atoms, el(ID.EDITIONORDERED, u8(1))), tracksEl()));
    assert.deepStrictEqual((await listLayout(stubReader(ordered))).chapters, []);
});

test('the last chapter of a file that gives no duration has no end', async function () {
    var buf = mkvFile(concat(chaptersEl(concat(chapter(0, 'Show'), chapter(50000, 'Credits'))), tracksEl()));
    assert.deepStrictEqual((await listLayout(stubReader(buf))).chapters, [
        { start: 0,     end: 50000, name: 'Show' },
        { start: 50000, end: 0,     name: 'Credits' }
    ]);
});

test('a file without chapters, or with chapters that cannot be read, still lists its tracks', async function () {
    var none = await listLayout(stubReader(mkvFile(tracksEl())));
    assert.deepStrictEqual(none.chapters, []);
    assert.strictEqual(none.tracks.length, 1);
    // The SeekHead points past what the reader can give.
    var buf = mkvFile(concat(seekHeadTo(ID.CHAPTERS, 5000000), tracksEl(), el(ID.CLUSTER, filler(16))));
    var lost = await listLayout(stubReader(buf, 6 * 1024 * 1024));
    assert.deepStrictEqual(lost.chapters, []);
    assert.strictEqual(lost.tracks.length, 1);
});
