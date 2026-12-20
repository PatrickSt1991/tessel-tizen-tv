/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #253: an offer to skip the intro, the recap or the credits, from
 * the chapters the file itself carries and from nothing else. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var Chapters = require('../../tizen-app/js/chapters.js');

var APP_DIR = path.join(__dirname, '../../tizen-app');
var APP     = fs.readFileSync(path.join(APP_DIR, 'js/app.js'), 'utf8');
var HTML    = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');

test('chapter names say what a chapter is, in the forms muxers and fansubs write', function () {
    ['Intro', 'OP', 'Opening', 'opening credits', 'Main Titles', 'Title Sequence', 'OP1', 'NCOP',
     'Chapter 02: Opening', '02. Intro', 'Vorspann', 'Générique']
        .forEach(function (n) { assert.strictEqual(Chapters.kindOf(n), 'intro', n); });
    ['Recap', 'Previously on Lost', 'Previously', 'Rückblick']
        .forEach(function (n) { assert.strictEqual(Chapters.kindOf(n), 'recap', n); });
    ['Credits', 'End Credits', 'ED', 'Ending', 'Outro', 'ED2', 'Closing Credits', 'Abspann', 'Aftiteling']
        .forEach(function (n) { assert.strictEqual(Chapters.kindOf(n), 'credits', n); });
});

test('a chapter that is part of the story is never offered', function () {
    ['', 'Chapter 1', 'Chapter 02', '00:01:30.000', 'Episode', 'Part A', 'Prologue', 'Preview',
     'Opening the Vault', 'The Ending of Everything', 'Operation', 'Edward', 'Introducing Sam',
     'Credits Roll Over the Final Scene', 'Open']
        .forEach(function (n) { assert.strictEqual(Chapters.kindOf(n), null, n); });
});

test('only named chapters of a believable length become an offer', function () {
    var segs = Chapters.skippable([
        { start: 0,       end: 2000,    name: 'Intro' },      // a two-second bumper
        { start: 2000,    end: 60000,   name: 'Recap' },
        { start: 60000,   end: 150000,  name: 'Opening' },
        { start: 150000,  end: 1300000, name: 'Episode' },
        { start: 1300000, end: 1390000, name: 'Ending' },
        { start: 1390000, end: 0,       name: 'Credits' },    // no end known
        { start: 2000000, end: 4000000, name: 'Intro' }       // half an hour is no intro
    ]);
    assert.deepStrictEqual(segs, [
        { kind: 'recap',   start: 2000,    end: 60000 },
        { kind: 'intro',   start: 60000,   end: 150000 },
        { kind: 'credits', start: 1300000, end: 1390000 }
    ]);
    assert.deepStrictEqual(Chapters.skippable([]), []);
    assert.deepStrictEqual(Chapters.skippable(null), []);
});

test('the playhead is in a segment from its start up to its end', function () {
    var segs = Chapters.skippable([{ start: 60000, end: 150000, name: 'OP' }]);
    assert.strictEqual(Chapters.at(segs, 59999), null);
    assert.strictEqual(Chapters.at(segs, 60000), segs[0]);
    assert.strictEqual(Chapters.at(segs, 149999), segs[0]);
    assert.strictEqual(Chapters.at(segs, 150000), null);
    assert.strictEqual(Chapters.at([], 1000), null);
});

test('the player carries the offer, and every language names all three kinds', function () {
    var player = HTML.slice(HTML.indexOf('id="view-player"'), HTML.indexOf('id="track-menu"'));
    assert.ok(/id="skip-offer"/.test(player), 'the offer is in the player view');
    assert.ok(HTML.indexOf('js/chapters.js') > 0 && HTML.indexOf('js/chapters.js') < HTML.indexOf('js/app.js'),
        'chapters.js loads before app.js');
    var keys = ['skip.intro', 'skip.recap', 'skip.credits', 'settings.skipChapters', 'settings.desc.skipChapters'];
    fs.readdirSync(path.join(APP_DIR, 'i18n')).forEach(function (f) {
        var t = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'i18n', f), 'utf8'));
        keys.forEach(function (k) { assert.ok(t[k], f + ' has ' + k); });
    });
});

test('OK takes the offer only while it shows and the controls are away', function () {
    var handler = APP.slice(APP.indexOf('function globalKeyHandler('));
    var enter = handler.slice(handler.indexOf('case K.ENTER:'), handler.indexOf('case K.INFO:'));
    var take  = enter.indexOf('if (!osdVisible && skipOfferUp() && takeSkipOffer()) return true;');
    assert.ok(take > 0, 'OK goes to the offer');
    assert.ok(take > enter.indexOf('if (scrub.active)'), 'after a scrub in progress');
    assert.ok(take < enter.indexOf('Player.togglePause()'), 'ahead of play / pause');
    // The offer steps aside for the controls and the menus.
    var update = APP.slice(APP.indexOf('function updateSkipOffer('), APP.indexOf('function takeSkipOffer('));
    ['osd-bottom', 'track-menu', 'file-info', 'picker', 'error-overlay'].forEach(function (id) {
        assert.ok(update.indexOf("isUp('" + id + "')") > 0, 'hidden while ' + id + ' is up');
    });
});
