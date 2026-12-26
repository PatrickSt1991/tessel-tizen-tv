/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #255: what an HLS manifest says about the stream, for the debug log
 * and for the player's UHD decoder question.  The master playlist is the one
 * from the issue, with the addresses as they were. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');
var vm     = require('vm');

var ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../tizen-app/js/playlist.js'), 'utf8') +
                '\nthis.Playlist = Playlist;', ctx);
var Playlist = ctx.Playlist;
var APP = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/app.js'), 'utf8');

var MASTER = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-MEDIA:LANGUAGE="ko",AUTOSELECT=YES,CHANNELS="2",TYPE=AUDIO,URI="index_u0ixmp.m3u8",GROUP-ID="audio_0",DEFAULT=YES,NAME="ko"',
    '#EXT-X-MEDIA:LANGUAGE="en",AUTOSELECT=YES,CHANNELS="2",TYPE=AUDIO,URI="index_jh5czn.m3u8",GROUP-ID="audio_0",DEFAULT=NO,NAME="en"',
    '#EXT-X-STREAM-INF:CODECS="mp4a.40.2,hev1.1.6.L153.B0",AVERAGE-BANDWIDTH=16711200,RESOLUTION=3840x2160,VIDEO-RANGE=SDR,FRAME-RATE=59.94,BANDWIDTH=16711200,AUDIO="audio_0"',
    'index_zueyg7.m3u8',
    '#EXT-X-STREAM-INF:CODECS="mp4a.40.2,hev1.1.6.L123.B0",AVERAGE-BANDWIDTH=7911200,RESOLUTION=1920x1080,VIDEO-RANGE=SDR,FRAME-RATE=59.94,BANDWIDTH=7911200,AUDIO="audio_0"',
    'index_wn7rs1.m3u8',
    '#EXT-X-STREAM-INF:CODECS="mp4a.40.2,hev1.1.6.L90.B0",AVERAGE-BANDWIDTH=486182,RESOLUTION=640x360,VIDEO-RANGE=SDR,FRAME-RATE=59.94,BANDWIDTH=486182,AUDIO="audio_0"',
    'index_2nbis7.m3u8'
].join('\r\n');

var FMP4 = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:812',
            '#EXT-X-MAP:URI="init_2nbis7.mp4?token=secret"', '#EXTINF:6.006,', 'seg_812.m4s?token=secret',
            '#EXTINF:6.006,', 'seg_813.m4s?token=secret'].join('\n');
var TS   = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10',
            '#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key?token=secret"',
            '#EXTINF:10,', 'https://example.com/a/seg1.ts', '#EXTINF:10,', 'seg2.ts', '#EXTINF:10,', 'seg3.ts'].join('\n');

test('a master playlist gives its variants, how high they go and the audio renditions', function () {
    var i = Playlist.hlsInfo(MASTER);
    assert.strictEqual(i.master, true);
    assert.strictEqual(i.version, 6);
    assert.strictEqual(i.variants.length, 3);
    assert.strictEqual(i.maxHeight, 2160);
    assert.strictEqual(i.audio.length, 2);
    assert.strictEqual(i.audio[0].uri, 'index_u0ixmp.m3u8');
    var low = i.variants[2];
    // A quoted value keeps its comma; the unquoted ones stop at theirs.
    assert.strictEqual(low.codecs, 'mp4a.40.2,hev1.1.6.L90.B0');
    assert.strictEqual(low.bandwidth, 486182);
    assert.strictEqual(low.width + 'x' + low.height, '640x360');
    assert.strictEqual(low.range, 'SDR');
    assert.strictEqual(low.frameRate, '59.94');
    assert.strictEqual(low.uri, 'index_2nbis7.m3u8');
    assert.strictEqual(i.segments, 0, 'the variants are not segments');
});

test('a media playlist tells fragmented MP4 from MPEG-TS, and whether it is encrypted', function () {
    var f = Playlist.hlsInfo(FMP4);
    assert.strictEqual(f.master, false);
    assert.strictEqual(f.map, true);
    assert.strictEqual(f.mapExt, 'mp4');
    assert.strictEqual(f.segExt, 'm4s');
    assert.strictEqual(f.segments, 2);
    assert.strictEqual(f.target, 6);
    assert.strictEqual(f.key, '');
    var t = Playlist.hlsInfo(TS);
    assert.strictEqual(t.map, false);
    assert.strictEqual(t.segExt, 'ts');
    assert.strictEqual(t.segments, 3);
    assert.strictEqual(t.key, 'AES-128');
    assert.strictEqual(Playlist.hlsInfo('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\na.ts').key, '');
});

test('the lines for the debug log say what matters and carry no address', function () {
    var m = Array.from(Playlist.hlsSummary(Playlist.hlsInfo(MASTER)));
    assert.strictEqual(m[0], 'HLS master playlist v6: 3 variants, up to 2160p, 2 audio renditions');
    assert.strictEqual(m[1], '  3840x2160 16711 kbit/s mp4a.40.2,hev1.1.6.L153.B0 SDR 59.94 fps');
    assert.strictEqual(m.length, 4);
    assert.deepStrictEqual(Array.from(Playlist.hlsSummary(Playlist.hlsInfo(FMP4))),
        ['HLS media playlist v6: 2 segments, fragmented MP4 (.m4s, EXT-X-MAP .mp4), target 6 s, not encrypted']);
    assert.deepStrictEqual(Array.from(Playlist.hlsSummary(Playlist.hlsInfo(TS))),
        ['HLS media playlist v3: 3 segments, MPEG-TS (.ts, no EXT-X-MAP), target 10 s, key AES-128']);
    [MASTER, FMP4, TS].forEach(function (text) {
        var all = Array.from(Playlist.hlsSummary(Playlist.hlsInfo(text))).join('\n');
        assert.doesNotMatch(all, /token|secret|example\.com|index_|seg_|seg\d/);
    });
    var many = '#EXTM3U\n';
    for (var n = 1; n <= 30; n++) many += '#EXT-X-STREAM-INF:BANDWIDTH=' + n * 1000 + '\nv' + n + '.m3u8\n';
    assert.strictEqual(Playlist.hlsSummary(Playlist.hlsInfo(many)).length, 13, 'a long ladder is cut off');
});

test('nothing useful in, nothing thrown out', function () {
    assert.doesNotThrow(function () { Playlist.hlsSummary(Playlist.hlsInfo('')); });
    assert.doesNotThrow(function () { Playlist.hlsSummary(Playlist.hlsInfo(null)); });
    assert.strictEqual(Playlist.hlsInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n').variants.length, 0, 'a variant without an address is not one');
});

test('HEVC in fragmented MP4 is told apart from what the TV may well play', function () {
    var master = Playlist.hlsInfo(MASTER), fmp4 = Playlist.hlsInfo(FMP4), ts = Playlist.hlsInfo(TS);
    assert.strictEqual(Playlist.hlsHevcFmp4(master, [fmp4]), true, 'the stream from the issue');
    assert.strictEqual(Playlist.hlsHevcFmp4(master, [ts, fmp4]), true, 'one fragmented playlist is enough');
    assert.strictEqual(Playlist.hlsHevcFmp4(master, [ts]), false, 'HEVC in MPEG-TS');
    assert.strictEqual(Playlist.hlsHevcFmp4(master, []), false, 'segments not read');
    assert.strictEqual(Playlist.hlsHevcFmp4(master, undefined), false);
    var h264 = Playlist.hlsInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2,avc1.640028"\na.m3u8');
    assert.strictEqual(Playlist.hlsHevcFmp4(h264, [fmp4]), false, 'H.264 in fragmented MP4');
    var mixed = Playlist.hlsInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028"\na.m3u8\n' +
                                 '#EXT-X-STREAM-INF:BANDWIDTH=2,CODECS="hvc1.1.6.L93.B0"\nb.m3u8');
    assert.strictEqual(Playlist.hlsHevcFmp4(mixed, [fmp4]), false, 'a ladder with an H.264 quality in it');
    var bare = Playlist.hlsInfo('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8');
    assert.strictEqual(Playlist.hlsHevcFmp4(bare, [fmp4]), false, 'no CODECS listed');
    assert.strictEqual(Playlist.hlsHevcFmp4(fmp4, [fmp4]), false, 'a media playlist opened by itself');
    assert.strictEqual(Playlist.hlsHevcFmp4(null, [fmp4]), false);
});

test('the error message of a refused HLS stream waits for the playlists behind it', function () {
    var onerr = APP.indexOf("Player.setListener('onerror'");
    var wait  = APP.indexOf('whenHlsProbed(function () { if (state.playingUri === failed) showError(text); });', onerr);
    var probe = APP.indexOf('probeHlsAfterError();', onerr);
    assert.ok(wait > probe && wait - onerr < 2500, 'after the probe was started, in the error listener');
    var show  = APP.indexOf('function showError(');
    var own   = APP.indexOf("hlsRefusedAsHevcFmp4()) {", show);
    var codec = APP.indexOf("I18n.t('err.codecHint'", show);
    assert.ok(own > show && own < codec, 'its own message comes before the general codec hint');
    assert.ok(/setTimeout\(settle, HLS_PROBE_WAIT_MS\)/.test(APP), 'and it does not wait for ever');
});

test('the app notes a manifest before it plays it, and reads the playlists behind it only after an error', function () {
    var note  = APP.indexOf('noteHlsManifest(parsed && src.url, d && d.text);');
    var play  = APP.indexOf('src.playAsStream();', note);
    assert.ok(note > 0 && play > note && play - note < 80, 'noted right before playAsStream');
    var onerr = APP.indexOf("Player.setListener('onerror'");
    var probe = APP.indexOf('probeHlsAfterError();', onerr);
    assert.ok(onerr > 0 && probe > onerr && probe - onerr < 400, 'probed from the error listener');
    assert.strictEqual(APP.split('probeHlsAfterError()').length - 1, 2, 'and from nowhere else');
});
