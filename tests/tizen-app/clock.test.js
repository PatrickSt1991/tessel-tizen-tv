/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #227: the time of day on the home screen and in the player's top bar. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP   = path.join(__dirname, '../../tizen-app');
var Clock = require(path.join(APP, 'js/clock.js'));
var HTML  = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

test('24 hours: two digits each, midnight is 00', function () {
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 20, 15), false), '20:15');
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 0, 5), false), '00:05');
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 9, 0), false), '09:00');
});

test('12 hours: no leading zero, midnight and noon are 12', function () {
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 20, 15), true), '8:15 PM');
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 0, 5), true), '12:05 AM');
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 12, 0), true), '12:00 PM');
    assert.strictEqual(Clock.format(new Date(2026, 11, 11, 11, 59), true), '11:59 AM');
});

/* Issue #226: a TV with German menus and a 24-hour clock showed "1:07 PM",
 * because tizen.time.getTimeFormat() gives the locale's pattern and not
 * what the TV's clock shows.  The app's language decides now. */
test('12 or 24 hours is the habit of the language', function () {
    assert.strictEqual(Clock.usesTwelveHour('auto', 'de-DE'), false);
    assert.strictEqual(Clock.usesTwelveHour('auto', 'en-US'), true);
    assert.strictEqual(Clock.usesTwelveHour(undefined, 'nl-NL'), false);
});

test('the setting overrules the language', function () {
    assert.strictEqual(Clock.usesTwelveHour('24', 'en-US'), false);
    assert.strictEqual(Clock.usesTwelveHour('12', 'de-DE'), true);
});

test('the app language is asked, in the system\'s variant when it is the same language', function () {
    assert.strictEqual(Clock.localeFor('de-DE', 'en-US'), 'de-DE');
    assert.strictEqual(Clock.localeFor('en', 'en-GB'), 'en-GB');
    assert.strictEqual(Clock.localeFor('en', 'de-DE'), 'en');
    assert.strictEqual(Clock.localeFor('', 'fr-FR'), 'fr-FR');
});

test('what Tizen calls the time format is only logged, and there is a setting', function () {
    var SRC = fs.readFileSync(path.join(APP, 'js/clock.js'), 'utf8');
    assert.strictEqual(SRC.split('getTimeFormat()').length, 3, 'in the comment and in the log line');
    assert.ok(/Debug\.send\('CLOCK'/.test(SRC));
    assert.ok(/data-action="setting-time-format" data-help="settings\.desc\.timeFormat"/.test(HTML));
    var Settings = fs.readFileSync(path.join(APP, 'js/settings.js'), 'utf8');
    assert.ok(/timeFormat:\s+'auto'/.test(Settings));
});

test('the next tick lands just after the minute turns over', function () {
    assert.strictEqual(Clock.untilNextMinute(new Date(2026, 11, 11, 20, 15, 0, 0)), 60050);
    assert.strictEqual(Clock.untilNextMinute(new Date(2026, 11, 11, 20, 15, 59, 900)), 150);
});

test('a clock on the home screen and in the player top bar, and the script is loaded', function () {
    var home = HTML.slice(HTML.indexOf('id="view-home"'), HTML.indexOf('id="view-url"'));
    var top  = HTML.slice(HTML.indexOf('id="osd-top"'), HTML.indexOf('id="spinner"'));
    assert.ok(/class="clock[ "]/.test(home), 'home');
    assert.ok(/class="clock[ "]/.test(top), 'player');
    assert.ok(HTML.indexOf('js/clock.js') > 0 && HTML.indexOf('js/clock.js') < HTML.indexOf('js/app.js'));
});
