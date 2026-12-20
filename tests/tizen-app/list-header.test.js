/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: what sits beside a list's title (how many entries, Play all
 * and Shuffle all as buttons), what is left of a started file, PLAY on a
 * Continue watching card, and the track badges in the player. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP   = path.join(__dirname, '../../tizen-app');
var HTML  = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
var APPJS = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
var UIJS  = fs.readFileSync(path.join(APP, 'js/ui.js'), 'utf8');
var FPJS  = fs.readFileSync(path.join(APP, 'js/folder-play.js'), 'utf8');
var CSS   = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');

function json(name) { return JSON.parse(fs.readFileSync(path.join(APP, 'i18n', name), 'utf8')); }
function fn(src, name) {
    var at = src.indexOf('function ' + name + '(');
    assert.ok(at > 0, name + ' exists');
    return src.slice(at, src.indexOf('\n    }\n', at));
}

test('the count sits beside the title and has a singular', function () {
    var head = HTML.slice(HTML.indexOf('class="browse-head"'), HTML.indexOf('id="browse-path"'));
    assert.ok(head.indexOf('id="browse-title"') > 0 && head.indexOf('id="browse-count"') > head.indexOf('id="browse-title"'));
    ['en.json', 'de-DE.json', 'nl-NL.json'].forEach(function (f) {
        var d = json(f);
        assert.ok(/\{0\}/.test(d['browse.items']), f);
        assert.ok(d['browse.oneItem'] && !/\{0\}/.test(d['browse.oneItem']), f);
    });
});

test('Play all and Shuffle all are not counted and not where the cursor starts', function () {
    var draw = fn(APPJS, 'drawBrowseSummary');
    assert.ok(/classList\.contains\('folder-play'\)\) \{ actions = true; continue; \}/.test(draw));
    assert.ok(/classList\.toggle\('has-actions', actions\)/.test(draw));
    var focus = fn(UIJS, 'focusInList');
    assert.ok(/contains\('folder-play'\)/.test(focus) && /nextElementSibling/.test(focus));
});

test('they are lifted out of the list by the stylesheet, and their labels fit a button', function () {
    var rule = /\.browse-list li\.folder-play \{[^}]*\}/.exec(CSS);
    assert.ok(rule && /position: absolute/.test(rule[0]));
    assert.ok(/#view-browse\.has-actions \.browse-head \{ padding-right: \d+px; \}/.test(CSS), 'the title makes room');
    ['en.json', 'de-DE.json', 'nl-NL.json'].forEach(function (f) {
        var d = json(f);
        ['folderPlay.playAll', 'folderPlay.shuffleAll'].forEach(function (k) {
            assert.ok(d[k].length <= 18, f + ' ' + k + ': ' + d[k]);
        });
    });
});

test('the button widens for the count while it looks for music, and goes back', function () {
    assert.ok(/classList\.add\('scanning'\)/.test(FPJS) && /classList\.remove\('scanning'\)/.test(FPJS));
    assert.ok(/\.browse-list li\.folder-play\.scanning \{[^}]*width: \d+px/.test(CSS));
});

test('a started file says what is left, once, and hides its length', function () {
    var draw = fn(APPJS, 'drawBrowseSummary');
    assert.ok(/li\.querySelector\('\.left'\)/.test(draw), 'not twice');
    assert.ok(/seen\.left === null \|\| seen\.finished/.test(draw));
    assert.ok(/leftText\(seen\.left\)/.test(draw));
    var text = fn(APPJS, 'leftText');
    assert.ok(/'home\.hoursLeft'/.test(text) && /'home\.minLeft'/.test(text));
    ['en.json', 'de-DE.json', 'nl-NL.json'].forEach(function (f) {
        assert.ok(/\{0\}/.test(json(f)['home.hoursLeft']), f);
    });
    assert.ok(/\.browse-list li\.has-left \.length \{ display: none; \}/.test(CSS));
});

test('PLAY on a Continue watching card skips the question, for that file and once', function () {
    assert.ok(/state\.view === 'home' && resumeFocusedCard\(\)/.test(APPJS));
    assert.ok(/skipResumeAskFor = UsbPaths\.key\(c\.item\.uri\);\s+playContinue\(c\.item\.uri\);/.test(APPJS));
    var at = APPJS.indexOf('var resumeNow = !!skipResumeAskFor && UsbPaths.key(uri) === skipResumeAskFor;');
    assert.ok(at > 0);
    var after = APPJS.slice(at, at + 400);
    assert.ok(/skipResumeAskFor = null;/.test(after), 'used up by the first file opened');
    assert.ok(/opts\.askResume && !opts\.resume && !resumeNow &&/.test(after));
    assert.ok(HTML.indexOf('id="hint-resume"') > 0 && /data-i18n="hint\.resume"/.test(HTML));
});

test('a Continue watching card plays from the home screen, not by way of Recently Played', function () {
    var play = fn(APPJS, 'playContinue');
    assert.ok(/playFromList\('home', playlist, i, null\)/.test(play), 'leaving the player comes back home');
    assert.ok(!/openRecent\(/.test(play));
    assert.ok(/UsbPaths\.relocate\(/.test(play), 'a USB file is found on the drive as it is mounted now');
    assert.ok(/state\.view !== 'home'/.test(play), 'not when the screen was left meanwhile');
    assert.ok(/card\.addEventListener\('click', function \(\) \{ playContinue\(c\.item\.uri\); \}\);/.test(APPJS));
    // Its one argument is the row to put the cursor on (after → took one away).
    assert.ok(/function openRecent\(focusAt\) \{/.test(APPJS), 'the list no longer starts a file by itself');
});

test('the player has a badge for the audio track and one for the subtitle', function () {
    var top = HTML.slice(HTML.indexOf('class="osd-badges"'), HTML.indexOf('osd-clock'));
    assert.ok(top.indexOf('id="osd-audio"') > top.indexOf('id="osd-hdr"'));
    assert.ok(top.indexOf('id="osd-sub"') > top.indexOf('id="osd-audio"'));
    var draw = fn(APPJS, 'updateOsdTracks');
    assert.ok(/t\.subtitle\[i\]\.active && !t\.subtitle\[i\]\.off/.test(draw), 'nothing while subtitles are off');
    assert.ok(/escapeHtml\(sub\)/.test(draw), 'a track name is text, not markup');
});
