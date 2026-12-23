/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Settings → Subtitle files next to the video.  The case behind it: an
 * episode with English subtitles in the MKV and a Polish Show.S05E09.srt
 * beside it that names no language.  With Polish preferred and English as
 * the second choice, "By language" shows the English track; "First" shows
 * the subtitle file. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var LanguageList = require('../../tizen-app/js/settings.js').LanguageList;

var APPJS = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/app.js'), 'utf8');
function slice(from, to) {
    var a = APPJS.indexOf(from), b = APPJS.indexOf(to, a);
    assert.ok(a >= 0 && b > a, from);
    return APPJS.slice(a, b);
}
/* The choosing functions as app.js has them, with the player stubbed. */
function chooser(prefs) {
    var picked = [];
    var sb = {
        LanguageList: LanguageList, prefs: prefs,
        Settings: { get: function (k) { return prefs[k]; } },
        Player:   { setSubtitleTrack: function (t) { picked.push(t.name); } },
    };
    vm.runInNewContext('var subPrefSettled = false, subPrefSecondIdx = null;\n' +
        slice('    function applySubtitlePreferences(prefSub, tracks) {', '    /* Score every candidate and take the best.') +
        slice('    /* Score every candidate and take the best.', '    /* The container\'s own track list') +
        'this.run = function (t) { applySubtitlePreferences(prefs.subtitleLang, t); return subPrefSettled; };', sb);
    return function (tracks) { var settled = sb.run(tracks); return { picked: picked[picked.length - 1] || null, settled: settled }; };
}
function xfiles() {
    return { subtitle: [
        { index: 0, name: 'Off', off: true },
        { index: 1, name: 'English', lang: 'eng', type: 'AVPLAY' },
        { index: 'ext:0', name: 'The.X-Files.S05E09.srt', lang: '', type: 'AVPLAY_EXTERNAL' }
    ] };
}

test('By language: the file that names no language matches nothing, so the second choice shows', function () {
    var r = chooser({ subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'lang' })(xfiles());
    assert.strictEqual(r.picked, 'English');
    assert.strictEqual(r.settled, false);    // a Polish track listed late may still win
});

test('First: the subtitle file with no language counts as the preferred language', function () {
    var r = chooser({ subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'first' })(xfiles());
    assert.strictEqual(r.picked, 'The.X-Files.S05E09.srt');
    assert.strictEqual(r.settled, true);
});

test('First: a file in the preferred language beats the video\'s own track in it', function () {
    var t = { subtitle: [
        { index: 1, name: 'Polish', lang: 'pol', type: 'AVPLAY' },
        { index: 'ext:0', name: '[pl] Film.pl.srt', lang: 'pl', type: 'AVPLAY_EXTERNAL' }
    ] };
    assert.strictEqual(chooser({ subtitleLang: 'pl', subtitleFiles: 'first' })(t).picked, '[pl] Film.pl.srt');
});

test('First: a file in another language is no stand-in, the video\'s own track in the language wins', function () {
    var t = { subtitle: [
        { index: 1, name: 'Polish', lang: 'pol', type: 'AVPLAY' },
        { index: 'ext:0', name: '[en] Film.en.srt', lang: 'en', type: 'AVPLAY_EXTERNAL' }
    ] };
    assert.strictEqual(chooser({ subtitleLang: 'pl', subtitleFiles: 'first' })(t).picked, 'Polish');
});

test('First: a loosely matched file (another video\'s name) is not taken', function () {
    var t = { subtitle: [
        { index: 1, name: 'English', lang: 'eng', type: 'AVPLAY' },
        { index: 'ext:0', name: 'Other.srt', lang: '', loose: true, type: 'AVPLAY_EXTERNAL' }
    ] };
    assert.strictEqual(chooser({ subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'first' })(t).picked, 'English');
});

test('First: the untagged file beats the video\'s own track in the preferred language', function () {
    // The case from the review: an MKV with its own Polish track and an
    // untagged Film.srt beside it.  The pick before play() takes the file;
    // this one must not switch to the embedded track afterwards.
    var t = { subtitle: [
        { index: 1, name: 'Polish', lang: 'pol', type: 'AVPLAY' },
        { index: 'ext:0', name: 'Film.srt', lang: '', type: 'AVPLAY_EXTERNAL' }
    ] };
    var r = chooser({ subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'first' })(t);
    assert.strictEqual(r.picked, 'Film.srt');
    assert.strictEqual(r.settled, true);
    // By language keeps today's behaviour: the untagged file matches nothing.
    assert.strictEqual(chooser({ subtitleLang: 'pl', subtitleFiles: 'lang' })(t).picked, 'Polish');
});

test('First: with no file at all, the video\'s own track in the language is still taken', function () {
    var t = { subtitle: [
        { index: 1, name: 'English', lang: 'eng', type: 'AVPLAY' },
        { index: 2, name: 'Polish', lang: 'pol', type: 'AVPLAY' }
    ] };
    assert.strictEqual(chooser({ subtitleLang: 'pl', subtitleFiles: 'first' })(t).picked, 'Polish');
});

/* The pick player.js makes before app.js has the track list must keep the
 * same order, or playback starts on one subtitle and changes to another. */
var PLAYERJS = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/player.js'), 'utf8');
function playerPick(prefs, subs) {
    var a = PLAYERJS.indexOf('    function pickBestExternalSubtitle('), b = PLAYERJS.indexOf('    function uiLanguage()', a);
    assert.ok(a >= 0 && b > a, 'pickBestExternalSubtitle');
    var sb = { LanguageList: LanguageList, Settings: { get: function (k) { return prefs[k]; } }, playerSubtitles: subs };
    vm.runInNewContext(PLAYERJS.slice(a, b) + 'this.run = pickPreferredExternalSubtitle;', sb);
    var got = sb.run();
    return got ? got.name : null;
}

test('First, before play: the untagged file beats a Polish track read out of the MP4', function () {
    var subs = [
        { name: 'Embedded 1 (MP4)', lang: 'pl', _extracted: true },
        { name: 'Film.srt', lang: '' }
    ];
    assert.strictEqual(playerPick({ subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'first' }, subs), 'Film.srt');
    // By language keeps today's behaviour: the untagged file matches nothing.
    assert.strictEqual(playerPick({ subtitleLang: 'pl', subtitleFiles: 'lang' }, subs), 'Embedded 1 (MP4)');
});

test('First, before play: a file in the language, then the track in the MP4, then the second choice', function () {
    var first = { subtitleLang: 'pl', subtitleLang2: 'en', subtitleFiles: 'first' };
    assert.strictEqual(playerPick(first, [
        { name: 'Embedded 1 (MP4)', lang: 'pl', _extracted: true },
        { name: 'Film.pl.srt', lang: 'pl' }
    ]), 'Film.pl.srt');
    // A file in another language is no stand-in for the preferred one.
    assert.strictEqual(playerPick(first, [
        { name: 'Film.en.srt', lang: 'en' },
        { name: 'Embedded 1 (MP4)', lang: 'pl', _extracted: true }
    ]), 'Embedded 1 (MP4)');
    assert.strictEqual(playerPick(first, [
        { name: 'Embedded 1 (MP4)', lang: 'en', _extracted: true },
        { name: 'Other.srt', lang: '', loose: true }
    ]), 'Embedded 1 (MP4)');
});
