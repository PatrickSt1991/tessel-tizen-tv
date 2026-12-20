/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* The audio track of a file that plays through the transcode server.  Its
 * stream carries one track.  A film with an Italian and an English DTS track
 * played in Italian, and the Tracks menu had nothing to switch to.  The
 * server now lists the file's tracks and plays the one asked for (audio=N),
 * so the TV chooses before it opens the file. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/server.js'), 'utf8');
var SERVER = 'http://192.168.1.20:8200';

var TWO = { direct: false, reason: 'copy video, transcode audio dts→ac3', video: 'h264', audio: 'dts',
            audioChannels: 6, audioIndex: 0,
            audioTracks: [
                { index: 0, codec: 'dts', channels: 6, lang: 'ita', title: '', 'default': false },
                { index: 1, codec: 'dts', channels: 6, lang: 'eng', title: '', 'default': false }
            ] };

/* reply: what /api/probe answers, { status, body } or 'network'. */
function loadServer(reply) {
    var store = { vlctv_server_v1: JSON.stringify({ url: SERVER, token: 'tok', name: 'box', api: 5 }) };
    var probes = [];
    function FakeXHR() {}
    FakeXHR.prototype.open = function (method, url) { this.url = url; };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function () {
        this.readyState = 4;
        if (this.url.indexOf('/api/probe') < 0) { this.status = 404; this.responseText = ''; return this.onreadystatechange(); }
        probes.push(this.url);
        if (reply === 'network') { this.status = 0; return this.onerror(); }
        this.status = reply.status;
        this.responseText = JSON.stringify(reply.body);
        this.onreadystatechange();
    };
    var sandbox = {
        module: { exports: {} },
        Settings: { get: function () { return false; }, set: function () {} },
        I18n: I18n,
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function (k, v) { store[k] = String(v); },
            removeItem: function (k) { delete store[k]; }
        },
        document: { readyState: 'complete', addEventListener: function () {}, getElementById: function () { return null; } },
        window: {},
        XMLHttpRequest: FakeXHR
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    var TS = sandbox.module.exports;
    return {
        TS: TS,
        probes: probes,
        audioFor: function (u, pick) {
            var out = null;
            TS.audioFor(u, pick || null, function (url, audio) { out = { url: url, audio: audio }; });
            assert.ok(out, 'audioFor must call back synchronously with these stubs');
            return out;
        }
    };
}

test('the file\'s default track keeps the URL it always had, and the tracks are handed on', function () {
    var t = loadServer({ status: 200, body: TWO });
    var uri = t.TS.playUrl('Movies/a.mkv');
    var r = t.audioFor(uri);
    assert.strictEqual(r.url, uri);
    assert.strictEqual(r.audio.active, 0);
    assert.strictEqual(r.audio.tracks.length, 2);
    assert.strictEqual(t.probes.length, 1);
    assert.strictEqual(t.probes[0], SERVER + '/api/probe?path=Movies%2Fa.mkv&token=tok');
});

test('the preferred track is asked for with audio=N', function () {
    var t = loadServer({ status: 200, body: TWO });
    var uri = t.TS.playUrl('Movies/a.mkv');
    var seen = null;
    var r = t.audioFor(uri, function (tracks, def) { seen = { n: tracks.length, def: def }; return 1; });
    assert.deepStrictEqual(seen, { n: 2, def: 0 });
    assert.strictEqual(r.url, uri + '&audio=1');
    assert.strictEqual(r.audio.active, 1);
});

test('a track picked by hand wins over the preference, and going back to the default drops audio=', function () {
    var t = loadServer({ status: 200, body: TWO });
    var uri = t.TS.playUrl('Movies/a.mkv');
    function preferSecond() { return 1; }
    t.TS.chooseAudio(uri + '&audio=1', 0);
    var r = t.audioFor(uri, preferSecond);
    assert.strictEqual(r.url, uri);
    assert.strictEqual(r.audio.active, 0);

    t.TS.chooseAudio(uri, 1);
    r = t.audioFor(uri, function () { return 0; });
    assert.strictEqual(r.url, uri + '&audio=1');
    // The probe names the file, never the track.
    t.probes.forEach(function (p) { assert.ok(p.indexOf('audio=') < 0, p); });
});

test('a pick for one file does not follow to the next', function () {
    var t = loadServer({ status: 200, body: TWO });
    t.TS.chooseAudio(t.TS.playUrl('Movies/a.mkv'), 1);
    var other = t.TS.playUrl('Movies/b.mkv');
    assert.strictEqual(t.audioFor(other).url, other);
});

test('a track the file does not have plays the default', function () {
    var t = loadServer({ status: 200, body: TWO });
    var uri = t.TS.playUrl('Movies/a.mkv');
    assert.strictEqual(t.audioFor(uri, function () { return 7; }).url, uri);
    t.TS.chooseAudio(uri, 9);
    assert.strictEqual(t.audioFor(uri).url, uri);
});

test('an older server, one track, or a probe that fails leave the URL alone', function () {
    var old = { direct: false, reason: 'x', video: 'h264', audio: 'dts', audioChannels: 6 };
    var one = { direct: false, reason: 'x', video: 'h264', audio: 'dts', audioChannels: 6, audioIndex: 0,
                audioTracks: [{ index: 0, codec: 'dts', channels: 6, lang: 'eng', title: '' }] };
    [{ status: 200, body: old }, { status: 200, body: one }, { status: 404, body: '' },
     { status: 502, body: 'probe failed' }, 'network'].forEach(function (reply) {
        var t = loadServer(reply);
        var uri = t.TS.playUrl('Movies/a.mkv');
        var r = t.audioFor(uri, function () { return 1; });
        assert.strictEqual(r.url, uri);
        assert.strictEqual(r.audio, null);
    });
});

test('a URL that is not the server\'s is not probed', function () {
    var t = loadServer({ status: 200, body: TWO });
    var u = 'http://127.0.0.1:8127/smb/stream?path=Movies%2Fa.mkv';
    var r = t.audioFor(u, function () { return 1; });
    assert.strictEqual(r.url, u);
    assert.strictEqual(r.audio, null);
    assert.strictEqual(t.probes.length, 0);
});

test('the Tracks menu rows name each track and mark the one playing', function () {
    global.document = { getElementById: function () { return null; }, createElement: function () { return {}; } };
    global.AssStyle = require('../../tizen-app/js/ass-style.js');
    global.OsdFormat = require('../../tizen-app/js/osd-format.js');
    global.I18n = I18n;
    var Player = require('../../tizen-app/js/player.js');
    var rows = Player.serverAudioRows({ active: 1, tracks: [
        { index: 0, codec: 'dts', channels: 6, lang: 'ita', title: '' },
        { index: 1, codec: 'truehd', channels: 8, lang: 'eng', title: 'Commentary' },
        { index: 2, codec: '', channels: 0, lang: '', title: '' }
    ] });
    assert.strictEqual(rows.length, 3);
    assert.strictEqual(rows[0].type, 'SERVER');
    assert.strictEqual(rows[0].active, false);
    assert.strictEqual(rows[1].active, true);
    assert.ok(/5\.1/.test(rows[0].name), rows[0].name);
    assert.ok(/7\.1/.test(rows[1].name) && /Commentary/.test(rows[1].name), rows[1].name);
    assert.ok(rows[2].name.length > 0, 'a track with nothing known still has a name');
    rows.forEach(function (r) { assert.strictEqual(r.unsupported, false); });
});
