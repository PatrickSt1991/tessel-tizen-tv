/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');
var SubMatch = require('../../tizen-app/js/sub-match.js');

function sub(name, dir) { var s = { name: name }; if (dir) s.dir = dir; return s; }
function names(list) {
    return (list || []).map(function (s) { return (s.dir ? s.dir + '/' : '') + s.name + (s.loose ? '~' : ''); }).join(' ');
}

test('an episode number is read off both spellings, a picture size is not one', function () {
    assert.strictEqual(SubMatch.episode('Show.S01E02.1080p.mkv'), '1x2');
    assert.strictEqual(SubMatch.episode('show s1 e02.srt'), '1x2');
    assert.strictEqual(SubMatch.episode('Show 1x02 Title.srt'), '1x2');
    assert.strictEqual(SubMatch.episode('Film.1920x1080.x264.mkv'), '');
    assert.strictEqual(SubMatch.episode('Film.mkv'), '');
});

test('the strict rule is unchanged: exact name first, then dot-continued names', function () {
    var got = SubMatch.pair(['Movie.mkv', 'Other.mkv'],
        [sub('Movie.en.srt'), sub('Movie.srt'), sub('Other.srt'), sub('Movie 2.srt')]);
    assert.strictEqual(names(got['Movie.mkv']), 'Movie.srt Movie.en.srt');
    assert.strictEqual(names(got['Other.mkv']), 'Other.srt');
});

test('a folder with one video offers it every left-over subtitle, flagged loose', function () {
    var got = SubMatch.pair(['Film.2019.1080p.mkv'],
        [sub('Film.2019.1080p.nl.srt'), sub('English.srt'), sub('subs-fr.ass'), sub('readme.txt')]);
    assert.strictEqual(names(got['Film.2019.1080p.mkv']), 'Film.2019.1080p.nl.srt English.srt~ subs-fr.ass~',
                       'named ones first; a stray .txt is not taken for a subtitle');
});

test('a lone episode does not take another episode\'s subtitle', function () {
    var got = SubMatch.pair(['Show.S01E02.mkv'], [sub('show 1x02.srt'), sub('show 1x03.srt')]);
    assert.strictEqual(names(got['Show.S01E02.mkv']), 'show 1x02.srt~');
});

test('several videos: a left-over file goes to the video with its episode number, others to nobody', function () {
    var got = SubMatch.pair(['Show.S01E01.720p.mkv', 'Show.S01E02.720p.mkv', 'cover.mp3'],
        [sub('show - 1x01 - Pilot.srt'), sub('Show.S01E02.WEB.en.srt'), sub('English.srt')]);
    assert.strictEqual(names(got['Show.S01E01.720p.mkv']), 'show - 1x01 - Pilot.srt~');
    assert.strictEqual(names(got['Show.S01E02.720p.mkv']), 'Show.S01E02.WEB.en.srt~');
    assert.strictEqual(got['cover.mp3'], undefined, 'loose matching is for video only');
});

test('music keeps the strict rule only', function () {
    var got = SubMatch.pair(['Song.mp3'], [sub('Song.srt'), sub('Other.srt')]);
    assert.strictEqual(names(got['Song.mp3']), 'Song.srt');
});

test('withSubsFolder reads a Subs folder only when there is one and a video', function () {
    var calls = [];
    function lister(names, cb) { calls.push(names.join('/')); cb(null, [{ name: '2_English.srt', isDir: false }]); }
    var a = [{ name: 'Film.mkv', isDir: false }, { name: 'Subs', isDir: true }];
    SubMatch.withSubsFolder(a, lister, function (e) {
        assert.strictEqual(e.subsFolder.name, 'Subs');
        assert.strictEqual(e.subsFolder.entries.length, 1);
    });
    var b = [{ name: 'Song.mp3', isDir: false }, { name: 'Subtitles', isDir: true }];
    SubMatch.withSubsFolder(b, lister, function (e) { assert.strictEqual(e.subsFolder, undefined); });
    var c = [{ name: 'Film.mkv', isDir: false }, { name: 'Extras', isDir: true }];
    SubMatch.withSubsFolder(c, lister, function (e) { assert.strictEqual(e.subsFolder, undefined); });
    assert.deepStrictEqual(calls, ['Subs']);
    // A Subs folder that cannot be read leaves the listing as it was.
    var d = [{ name: 'Film.mkv', isDir: false }, { name: 'subs', isDir: true }];
    SubMatch.withSubsFolder(d, function (x, cb) { cb(new Error('denied')); }, function (e) {
        assert.strictEqual(e.subsFolder, undefined);
    });
});

test('a season pack\'s Subs/<episode>/ folders are read, each for its own video', function () {
    var tree = {
        'Subs': [{ name: 'Show.S01E01.720p', isDir: true }, { name: 'show.s01e02.720P', isDir: true },
                 { name: 'Show.S01E09.720p', isDir: true }, { name: 'Extras', isDir: true }],
        'Subs/Show.S01E01.720p': [{ name: '2_English.srt', isDir: false }, { name: 'info.txt', isDir: false }],
        'Subs/show.s01e02.720P': [{ name: '2_English.srt', isDir: false }, { name: '3_Dutch.srt', isDir: false }]
    };
    var calls = [];
    var entries = [{ name: 'Show.S01E01.720p.mkv', isDir: false }, { name: 'Show.S01E02.720p.mkv', isDir: false },
                   { name: 'Subs', isDir: true }];
    SubMatch.withSubsFolder(entries, function (names, cb) {
        var k = names.join('/'); calls.push(k);
        if (tree[k]) cb(null, tree[k]); else cb(new Error('nope'));
    }, function () {});
    assert.deepStrictEqual(calls, ['Subs', 'Subs/Show.S01E01.720p', 'Subs/show.s01e02.720P'],
                           'only folders named after a video here are opened');
    var eps = entries.subsFolder.episodes;
    assert.deepStrictEqual(eps.map(function (e) { return e.video + ':' + e.entries.length; }),
                           ['Show.S01E01.720p.mkv:2', 'Show.S01E02.720p.mkv:2']);

    // …and pair() gives each video its own folder's files, nothing else.
    var subs = [];
    eps.forEach(function (ep) {
        ep.entries.forEach(function (e) { subs.push({ name: e.name, dir: 'Subs', video: ep.video }); });
    });
    var got = SubMatch.pair(['Show.S01E01.720p.mkv', 'Show.S01E02.720p.mkv'], subs);
    assert.strictEqual(names(got['Show.S01E01.720p.mkv']), 'Subs/2_English.srt~');
    assert.strictEqual(names(got['Show.S01E02.720p.mkv']), 'Subs/2_English.srt~ Subs/3_Dutch.srt~');
});

test('a share streams an episode folder\'s subtitle from inside that folder', function () {
    var SMB = loadSmb();
    var entries = [{ name: 'Show.S01E01.mkv', isDir: false }, { name: 'Show.S01E02.mkv', isDir: false }, { name: 'Subs', isDir: true }];
    entries.subsFolder = { name: 'Subs', entries: [{ name: 'Show.S01E02', isDir: true }],
        episodes: [{ name: 'Show.S01E02', video: 'Show.S01E02.mkv', entries: [{ name: '2_English.srt', isDir: false }] }] };
    var got = SMB.siblingSubtitles(entries, '/TV/Show');
    assert.strictEqual(got['Show.S01E01.mkv'], undefined);
    var list = Array.from(got['Show.S01E02.mkv']);
    assert.strictEqual(names(list), 'Subs/2_English.srt~');
    assert.strictEqual(list[0].uri, 'http://127.0.0.1:8127/smb/stream?path=' + encodeURIComponent('/TV/Show/Subs/Show.S01E02/2_English.srt'));
});

/* ── through the share browser ─────────────────────────────────────────── */

function loadSmb() {
    var sandbox = {
        module: { exports: {} },
        Debug:  { send: function () {} },
        I18n:   I18n,
        FileTypes: require('../../tizen-app/js/filetypes.js'),
        SubMatch: SubMatch,
        UI:     { toast: function () {} },
        localStorage: { getItem: function () { return null; }, setItem: function () {} },
        document: { readyState: 'complete', addEventListener: function () {}, getElementById: function () { return null; } },
        window: {},
        XMLHttpRequest: function () { this.open = function () {}; this.setRequestHeader = function () {}; this.send = function () {}; }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../tizen-app/js/smb.js'), 'utf8'), sandbox);
    return sandbox.module.exports;
}

test('a share folder\'s Subs folder is offered to its one film, streamed from inside that folder', function () {
    var SMB = loadSmb();
    var entries = [{ name: 'Film.2019.mkv', isDir: false }, { name: 'Subs', isDir: true }];
    entries.subsFolder = { name: 'Subs', entries: [{ name: '2_English.srt', isDir: false }, { name: '5_Dutch.srt', isDir: false },
                                                   { name: 'English.idx', isDir: false }] };
    var got = SMB.siblingSubtitles(entries, '/Films/Film');
    var list = Array.from(got['Film.2019.mkv']);
    assert.strictEqual(names(list), 'Subs/2_English.srt~ Subs/5_Dutch.srt~');
    assert.strictEqual(list[0].uri, 'http://127.0.0.1:8127/smb/stream?path=' + encodeURIComponent('/Films/Film/Subs/2_English.srt'));
});

/* ── a renamed film takes its own subtitle files along ─────────────────── */

test('ownSubs: the files carrying the video\'s name, not a loose one and not one in a Subs folder', function () {
    var inSubs = sub('Film.de.srt'); inSubs.dir = 'Subs';
    var pairs = SubMatch.pair(['Film.mkv'], [sub('Film.srt'), sub('film.EN.srt'), sub('English.srt'), inSubs]);
    assert.deepStrictEqual(SubMatch.ownSubs('Film.mkv', pairs), ['Film.srt', 'film.EN.srt']);
    assert.deepStrictEqual(SubMatch.ownSubs('Other.mkv', pairs), []);
    assert.deepStrictEqual(SubMatch.ownSubs('Film.mkv', null), []);
});

test('ownSubs: a file two videos claim goes with the longer name, and stays when the names are as long', function () {
    var pairs = SubMatch.pair(['Show.mkv', 'Show.S01E02.mkv'], [sub('Show.srt'), sub('Show.S01E02.srt'), sub('Show.S01E02.en.srt')]);
    assert.deepStrictEqual(SubMatch.ownSubs('Show.mkv', pairs), ['Show.srt']);
    assert.deepStrictEqual(SubMatch.ownSubs('Show.S01E02.mkv', pairs), ['Show.S01E02.srt', 'Show.S01E02.en.srt']);
    var twins = SubMatch.pair(['Film.mkv', 'Film.mp4'], [sub('Film.srt')]);
    assert.deepStrictEqual(SubMatch.ownSubs('Film.mkv', twins), []);
    assert.deepStrictEqual(SubMatch.ownSubs('Film.mp4', twins), []);
});

test('renamedSub: the video\'s part of the name is replaced, language and extension kept', function () {
    assert.strictEqual(SubMatch.renamedSub('Film.mkv', 'The Film (1999).mkv', 'Film.srt'), 'The Film (1999).srt');
    assert.strictEqual(SubMatch.renamedSub('Film.mkv', 'New.mkv', 'film.pt-BR.forced.ass'), 'New.pt-BR.forced.ass');
    assert.strictEqual(SubMatch.renamedSub('Show.S01E02.mkv', 'Show.S01E03.mkv', 'Show.S01E02.en.srt'), 'Show.S01E03.en.srt');
    assert.strictEqual(SubMatch.renamedSub('Film.mkv', 'Film.mp4', 'Film.srt'), null);      // only the extension changed
    assert.strictEqual(SubMatch.renamedSub('Film.mkv', 'New.mkv', 'Filmography.srt'), null); // not the video's name
    assert.strictEqual(SubMatch.renamedSub('Film.mkv', 'New.mkv', 'English.srt'), null);
});
