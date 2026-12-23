/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* The language of a subtitle track inside an MP4 or MKV.  A 2020 set
 * (Q80T, Tizen 5.5) cuts the code AVPlay reports to two letters and pads
 * it: "pol" in the file comes back as "po  ", "und" as "un  ".  That used
 * to win over the file's own code, so with Polish preferred a Polish track
 * was not found (found while checking #269 on a TV).
 *
 * The real player runs here against stand-ins for AVPlay and the two
 * container readers; the TV's answers are the ones the Q80T gave. */

var assert = require('assert');
var test   = require('node:test');

function el() {
    return { style: {}, children: [], className: '', textContent: '',
             classList: { add: function () {}, remove: function () {}, contains: function () { return false; }, toggle: function () {} },
             appendChild: function () {}, removeChild: function () {},
             querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
}
var els = {};
global.document = { getElementById: function (id) { return els[id] || (els[id] = el()); }, createElement: el };
global.window = { innerWidth: 1920, innerHeight: 1080 };
global.I18n = { t: function (key) { return [].slice.call(arguments).join(' '); } };
global.OsdFormat = require('../../tizen-app/js/osd-format.js');
var LanguageList = global.LanguageList = require('../../tizen-app/js/settings.js').LanguageList;

var tvLangs, tvReady, tvReadyAtPrepare;
function text(lang, i) {
    return { index: i + 2, type: 'TEXT',
             extra_info: JSON.stringify({ track_lang: lang, subtitle_type: '0', fourCC: lang }) };
}
var known = {
    prepareAsync:         function (ok) { if (tvReadyAtPrepare) tvReady = true; ok(); },
    getState:             function () { return 'PLAYING'; },
    getCurrentTime:       function () { return 0; },
    getDuration:          function () { return 60000; },
    getTotalTrackInfo:    function () { return tvReady ? tvLangs.map(text) : []; },
    getCurrentStreamInfo: function () { return []; }
};
global.webapis = { avplay: new Proxy({}, { get: function (_, name) {
    return function () { return known[name] ? known[name].apply(null, arguments) : undefined; };
} }) };

var fileLangs;
global.Mp4Subs = { extractIncremental: function (src, opts) {
    opts.onTracks(fileLangs.map(function (l, i) { return { id: i + 3, lang: l, cues: [] }; }));
    return { cancel: function () {} };
} };
global.MkvSubs = {
    isSubtitleTrack:     function (t) { return t.type === 17; },
    isTextSubtitleTrack: function () { return true; },
    readFonts:           function (src, layout, cb) { cb(null, []); },
    listTracks: function (src, cb) {
        if (fileLangs) cb(null, fileLangs.map(function (l, i) { return { number: i + 3, type: 17, codec: 'S_TEXT/UTF8', lang: l }; }), { size: 1 });
    }
};
var Player = require('../../tizen-app/js/player.js');

/* Open a file and list its subtitle tracks, Off left out.  late: AVPlay
 * knows its tracks only once prepared, after the file has been read. */
function tracks(t, name, inFile, fromTv, late) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    t.after(function () { Player.stop(); });
    fileLangs = inFile; tvLangs = fromTv;
    tvReady = !late; tvReadyAtPrepare = !!late;
    Player.open('http://127.0.0.1:8127/smb/stream?path=' + encodeURIComponent('/' + name), {});
    return Player.getTracks().subtitle.filter(function (s) { return !s.off && !s.muted; });
}
function langs(list) { return list.map(function (s) { return s.lang; }); }
function finds(pref, list) {
    return list.filter(function (s) { return LanguageList.matchScore(pref, s.lang, s.name) > 0; }).length;
}

[false, true].forEach(function (late) {
    var when = late ? ', AVPlay after the file' : ', AVPlay before the file';
    test('MP4: the file\'s language counts, not the TV\'s cut one' + when, function (t) {
        var list = tracks(t, 'Film.mp4', ['ger', 'pol'], ['de  ', 'po  '], late);
        assert.deepStrictEqual(langs(list), ['ger', 'pol']);
        assert.strictEqual(finds('pl', list), 1);
        assert.strictEqual(finds('de', list), 1);
        assert.ok(/\[POL\]/.test(list[1].name), list[1].name);
    });
    test('MP4: a language the file does not name still comes from the TV' + when, function (t) {
        assert.deepStrictEqual(langs(tracks(t, 'Film.mp4', ['und', ''], ['eng', 'en  '], late)), ['eng', 'en']);
    });
    test('MP4: a cut "und" is no language' + when, function (t) {
        assert.deepStrictEqual(langs(tracks(t, 'Film.mp4', ['und', ''], ['un  ', 'un  '], late)), ['und', '']);
    });
});

test('MKV: the header\'s language counts once it is read, and names the row', function (t) {
    var list = tracks(t, 'Film.mkv', ['eng', 'pol', 'pol'], ['en  ', 'po  ', 'po  ']);
    assert.deepStrictEqual(langs(list), ['eng', 'pol', 'pol']);
    assert.strictEqual(finds('pl', list), 2);
    assert.ok(/\[ENG\]/.test(list[0].name), list[0].name);
    assert.ok(/\[POL\]/.test(list[1].name), list[1].name);
    assert.notStrictEqual(list[1].name, list[2].name);   // told apart by track number
    assert.deepStrictEqual(list.map(function (s) { return s.index; }), ['embed:2', 'embed:3', 'embed:4']);
});

test('MKV: a track the header names no language for keeps the TV\'s', function (t) {
    var list = tracks(t, 'Film.mkv', ['', 'und'], ['eng', 'eng']);
    assert.deepStrictEqual(langs(list), ['eng', 'eng']);
});

test('MKV: without the header, or with another number of tracks in it, the TV\'s language stays', function (t) {
    assert.deepStrictEqual(langs(tracks(t, 'Film.mkv', null, ['eng'])), ['eng']);
    Player.stop();
    fileLangs = ['pol']; tvLangs = ['eng', 'ger'];
    Player.open('http://127.0.0.1:8127/smb/stream?path=%2FOther.mkv', {});
    assert.deepStrictEqual(langs(Player.getTracks().subtitle.filter(function (s) { return !s.off && !s.muted; })), ['eng', 'ger']);
});
