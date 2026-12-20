/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var HdrSei  = require('../../tizen-app/js/hdr-sei.js');
var Mp4Subs = require('../../tizen-app/js/mp4-subs.js');
var MkvSubs = require('../../tizen-app/js/mkv-subs.js');

/* ── byte builders ─────────────────────────────────────────────────── */
function bytes() {
    var out = [];
    for (var i = 0; i < arguments.length; i++) {
        var a = arguments[i];
        if (typeof a === 'string') for (var j = 0; j < a.length; j++) out.push(a.charCodeAt(j));
        else if (typeof a === 'number') out.push(a & 0xff);
        else out = out.concat(a);
    }
    return out;
}
function u32(v) { return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]; }
function u16(v) { return [(v >>> 8) & 0xff, v & 0xff]; }
function zeros(n) { var a = []; while (n-- > 0) a.push(0); return a; }

/* HEVC: a NAL unit behind its length, and SEI messages. */
function nal(type, body, lengthSize) {
    var all = bytes((type << 1) & 0x7e, 1, body);
    return bytes(u32(all.length).slice(4 - (lengthSize || 4)), all);
}
function message(type, payload) {
    var head = [];
    while (type >= 255) { head.push(255); type -= 255; }
    return bytes(head, type, payload.length, payload);
}
function sei() { return nal(39, bytes(bytes.apply(null, arguments), 0x80)); }
var HDR10_PLUS    = message(4, bytes(0xB5, 0x00, 0x3C, 0x00, 0x01, 0x04, 0x01, zeros(20)));
var OTHER_T35     = message(4, bytes(0xB5, 0x00, 0x31, 'GA94', zeros(8)));   // closed captions
var MASTERING     = message(137, zeros(24));
var LIGHT_LEVEL   = message(144, u16(1000).concat(u16(400)));
var ALT_HLG       = message(147, [18]);
var AUD = nal(35, [0x50]), SPS = nal(33, zeros(40)), SLICE = nal(19, zeros(600));
function scan(arr, lengthSize) { return HdrSei.scan(new Uint8Array(arr), lengthSize); }

test('the SEI messages in front of the first slice name the dynamic range', function () {
    assert.strictEqual(scan(bytes(AUD, SPS, sei(MASTERING, LIGHT_LEVEL), sei(HDR10_PLUS), SLICE)), 'HDR10+');
    assert.strictEqual(scan(bytes(AUD, sei(HDR10_PLUS), SLICE)), 'HDR10+', 'no static metadata needed');
    assert.strictEqual(scan(bytes(sei(MASTERING), SLICE)), 'HDR10');
    assert.strictEqual(scan(bytes(sei(LIGHT_LEVEL), SLICE)), 'HDR10');
    assert.strictEqual(scan(bytes(sei(ALT_HLG), SLICE)), 'HLG');
    assert.strictEqual(scan(bytes(AUD, SPS, sei(OTHER_T35), sei(message(147, [1])), SLICE)), '', 'captions and BT.709 are not HDR');
    assert.strictEqual(scan(bytes(AUD, SPS, SLICE)), '');
    assert.strictEqual(scan([]), '');
    assert.strictEqual(HdrSei.scan(null), '');
});

test('the scan copes with a cut-off sample, other length sizes and escaped bytes', function () {
    var frame = bytes(AUD, sei(HDR10_PLUS), SLICE);
    assert.strictEqual(scan(frame.slice(0, frame.length - 300)), 'HDR10+', 'the slice is cut off, the SEI is whole');
    assert.strictEqual(scan(frame.slice(0, AUD.length + 12)), '', 'the SEI itself is cut off');
    var two = bytes(nal(35, [0x50], 2), nal(39, bytes(MASTERING, 0x80), 2));
    assert.strictEqual(scan(two, 2), 'HDR10');
    // An encoder writes 00 00 03 for 00 00 0x: the mastering payload is all zeros.
    var escaped = nal(39, bytes(137, 24, [0, 0, 3, 0, 0, 3, 0, 0, 3, 0, 0, 3], zeros(16), HDR10_PLUS, 0x80));
    assert.strictEqual(scan(escaped), 'HDR10+');
    assert.strictEqual(scan(bytes(u32(1), 0)), '', 'a unit too short to have a header');
});

test('the frame refines what the header declared', function () {
    var sdr = { kind: 'SDR', profile: 0 }, hdr10 = { kind: 'HDR10', profile: 0 }, dv = { kind: 'DV', profile: 8 };
    assert.deepStrictEqual(HdrSei.refine(sdr, 'HDR10+'), { kind: 'HDR10+', profile: 0 });
    assert.deepStrictEqual(HdrSei.refine(hdr10, 'HDR10+'), { kind: 'HDR10+', profile: 0 });
    assert.deepStrictEqual(HdrSei.refine(sdr, 'HDR10'), { kind: 'HDR10', profile: 0 }, 'a file with no colour information');
    assert.deepStrictEqual(HdrSei.refine(sdr, 'HLG'), { kind: 'HLG', profile: 0 });
    assert.strictEqual(HdrSei.refine({ kind: 'HLG', profile: 0 }, 'HDR10').kind, 'HLG', 'the header keeps what it declared');
    assert.strictEqual(HdrSei.refine(sdr, ''), sdr);
    assert.strictEqual(HdrSei.refine(dv, 'HDR10'), dv, 'Dolby Vision keeps its warning');
    assert.deepStrictEqual(HdrSei.refine(dv, 'HDR10+'), { kind: 'DV', profile: 8, base: 'HDR10+' },
                           'Dolby Vision with HDR10+ along says so');
    var dv5 = { kind: 'DV', profile: 5 };
    assert.strictEqual(HdrSei.refine(dv5, 'HDR10+'), dv5, 'profile 5 has no layer a TV without Dolby Vision plays');
    assert.strictEqual(HdrSei.refine(null, 'HDR10+'), null, 'no video track');
});

/* A reader over a byte array, counting the ranges it served. */
function reader(arr) {
    var data = new Uint8Array(arr);
    var r = {
        reads: [],
        getSize:   function (cb) { cb(null, data.length); },
        readRange: function (off, len, cb) {
            r.reads.push([off, len]);
            cb(null, data.slice(off, off + len).buffer);
        }
    };
    return r;
}

/* ── Matroska ──────────────────────────────────────────────────────── */
function el(idBytes, body, unknownSize) {
    var n = body.length;
    var size = unknownSize ? [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
             : n < 127 ? [0x80 | n]
             : [0x01, 0, 0, 0, 0, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    return bytes(idBytes, size, body);
}
var EBML_HEAD = el([0x1A, 0x45, 0xDF, 0xA3], el([0x42, 0x82], bytes('matroska')));
function hvcC(lengthSize) { return bytes(zeros(21), 0xFC | (lengthSize - 1), 0); }
function track(number, type, codec, extra) {
    return el([0xAE], bytes(el([0xD7], [number]), el([0x83], [type]), el([0x86], bytes(codec)), extra || []));
}
function videoTrack(codec, lengthSize) {
    return track(1, 1, codec, bytes(el([0xE0], bytes(el([0xB0], u16(3840)), el([0xBA], u16(2160)))),
                                    el([0x63, 0xA2], hvcC(lengthSize || 4))));
}
function simpleBlock(trackNumber, frame) { return el([0xA3], bytes(0x80 | trackNumber, 0, 0, 0x80, frame)); }
function blockGroup(trackNumber, frame) { return el([0xA0], el([0xA1], bytes(0x80 | trackNumber, 0, 0, 0, frame))); }
function mkv(tracks, clusterBody, unknownSize) {
    var cluster = el([0x1F, 0x43, 0xB6, 0x75], bytes(el([0xE7], [0]), clusterBody), unknownSize);
    return bytes(EBML_HEAD, el([0x18, 0x53, 0x80, 0x67], bytes(el([0x16, 0x54, 0xAE, 0x6B], tracks), cluster), unknownSize));
}
function mkvFrame(file) {
    return new Promise(function (resolve) {
        var r = reader(file);
        MkvSubs.listTracks(r, function (err, tracks, layout) {
            assert.ifError(err);
            var before = r.reads.length;
            MkvSubs.readFirstVideoFrame(r, layout, function (e, frame, lengthSize) {
                resolve({ err: e, kind: frame ? HdrSei.scan(frame, lengthSize) : null, lengthSize: lengthSize,
                          header: MkvSubs.describeHdr(tracks), reads: r.reads.length - before });
            });
        });
    });
}
var AUDIO = track(2, 2, 'A_EAC3');
var HDR10_PLUS_FRAME = bytes(AUD, SPS, sei(MASTERING), sei(HDR10_PLUS), SLICE);

test('an HDR10+ MKV without a Colour element reads as HDR10+ from its first frame', async function () {
    var file = mkv(bytes(videoTrack('V_MPEGH/ISO/HEVC'), AUDIO),
                   bytes(simpleBlock(2, zeros(300)), simpleBlock(1, HDR10_PLUS_FRAME), simpleBlock(1, SLICE)));
    var res = await mkvFrame(file);
    assert.strictEqual(res.err, null);
    assert.deepStrictEqual(res.header, { kind: 'SDR', profile: 0 }, 'all the header can say');
    assert.strictEqual(res.kind, 'HDR10+');
    assert.strictEqual(res.reads, 1, 'one read');
    assert.strictEqual(HdrSei.refine(res.header, res.kind).kind, 'HDR10+');
});

test('the MKV frame is found in a block group, in a cluster of unknown size, and behind 2-byte lengths', async function () {
    var grouped = await mkvFrame(mkv(videoTrack('V_MPEGH/ISO/HEVC'), blockGroup(1, HDR10_PLUS_FRAME), true));
    assert.strictEqual(grouped.kind, 'HDR10+');
    var short = bytes(nal(35, [0x50], 2), nal(39, bytes(MASTERING, 0x80), 2), nal(19, zeros(50), 2));
    var res = await mkvFrame(mkv(videoTrack('V_MPEGH/ISO/HEVC', 2), simpleBlock(1, short)));
    assert.strictEqual(res.lengthSize, 2);
    assert.strictEqual(res.kind, 'HDR10');
});

test('a first keyframe longer than the read still gives up its SEI', async function () {
    var big = bytes(AUD, sei(HDR10_PLUS), nal(19, zeros(200 * 1024)));
    var res = await mkvFrame(mkv(videoTrack('V_MPEGH/ISO/HEVC'), simpleBlock(1, big)));
    assert.strictEqual(res.kind, 'HDR10+');
});

test('an MKV that is not HEVC, or has no cluster, is not read', async function () {
    var avc = await mkvFrame(mkv(videoTrack('V_MPEG4/ISO/AVC'), simpleBlock(1, HDR10_PLUS_FRAME)));
    assert.strictEqual(avc.kind, null);
    assert.strictEqual(avc.reads, 0);
    var onlyAudio = await mkvFrame(mkv(videoTrack('V_MPEGH/ISO/HEVC'), simpleBlock(2, zeros(40))));
    assert.strictEqual(onlyAudio.kind, null, 'no video block in the window');
});

/* ── MP4 ───────────────────────────────────────────────────────────── */
function box(type, body) { return bytes(u32(8 + body.length), type, body); }
function visual(fourcc, children) {
    return bytes(u32(86 + children.length), fourcc, zeros(24), u16(3840), u16(2160), zeros(50), children);
}
function videoTrak(fourcc, lengthSize, firstSampleAt, firstSampleSize) {
    var stbl = bytes(box('stsd', bytes(zeros(4), u32(1), visual(fourcc, box('hvcC', hvcC(lengthSize))))),
                     box('stsz', bytes(zeros(4), u32(0), u32(1), u32(firstSampleSize))),
                     firstSampleAt ? box('stco', bytes(zeros(4), u32(1), u32(firstSampleAt))) : []);
    return box('trak', bytes(box('tkhd', zeros(84)),
               box('mdia', bytes(box('mdhd', zeros(24)), box('hdlr', bytes(zeros(8), 'vide', zeros(13))),
                                 box('minf', box('stbl', stbl))))));
}
function mp4Frame(traks, file) {
    return new Promise(function (resolve) {
        var tracks = Mp4Subs._parseMp4(new Uint8Array(traks).buffer);
        var r = reader(file);
        Mp4Subs.readFirstVideoFrame(r, tracks, function (err, frame, lengthSize) {
            resolve({ err: err, kind: frame ? HdrSei.scan(frame, lengthSize) : null, lengthSize: lengthSize,
                      header: Mp4Subs.describeHdr(tracks), reads: r.reads });
        });
    });
}

test('an HDR10+ MP4 without a colr box reads as HDR10+ from its first sample', async function () {
    var file = bytes(zeros(100), HDR10_PLUS_FRAME, zeros(50));
    var res = await mp4Frame(videoTrak('hvc1', 4, 100, HDR10_PLUS_FRAME.length), file);
    assert.strictEqual(res.err, null);
    assert.deepStrictEqual(res.header, { kind: 'SDR', profile: 0 });
    assert.strictEqual(res.kind, 'HDR10+');
    assert.deepStrictEqual(res.reads, [[100, HDR10_PLUS_FRAME.length]], 'only the first sample');
});

test('an MP4 that is not HEVC, or does not place its samples, is not read', async function () {
    var avc = await mp4Frame(videoTrak('avc1', 4, 100, 50), zeros(200));
    assert.strictEqual(avc.kind, null);
    assert.deepStrictEqual(avc.reads, []);
    var fragmented = await mp4Frame(videoTrak('hvc1', 4, 0, 0), zeros(200));
    assert.strictEqual(fragmented.kind, null);
    assert.deepStrictEqual(fragmented.reads, []);
});

test('the overlay tag names what the TV shows, and nothing for SDR', function () {
    assert.strictEqual(HdrSei.badge(null), '');
    assert.strictEqual(HdrSei.badge({ kind: 'SDR', profile: 0 }), '');
    assert.strictEqual(HdrSei.badge({ kind: 'HDR10', profile: 0 }), 'HDR10');
    assert.strictEqual(HdrSei.badge({ kind: 'HDR10+', profile: 0 }), 'HDR10+');
    assert.strictEqual(HdrSei.badge({ kind: 'HLG', profile: 0 }), 'HLG');
    assert.strictEqual(HdrSei.badge({ kind: 'DV', profile: 8 }), 'HDR10', 'the HDR10 layer is what plays');
    assert.strictEqual(HdrSei.badge({ kind: 'DV', profile: 5 }), '', 'profile 5 has no HDR10 layer');
    assert.strictEqual(HdrSei.badge({ kind: 'DV', profile: 8, base: 'HDR10+' }), 'HDR10+',
                       'the HDR10+ in a Dolby Vision file is what plays');
});
