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

test('12 or 24 hours follows the TV setting', function () {
    function tv(fmt) { return { time: { getTimeFormat: function () { return fmt; } } }; }
    assert.strictEqual(Clock.usesTwelveHour(tv('h:m:s ap'), 'de-DE'), true);
    assert.strictEqual(Clock.usesTwelveHour(tv('H:m:s'), 'en-US'), false);
});

test('off a TV, or when the TV will not say, the language decides', function () {
    var broken = { time: { getTimeFormat: function () { throw new Error('no'); } } };
    assert.strictEqual(Clock.usesTwelveHour(null, 'de-DE'), false);
    assert.strictEqual(Clock.usesTwelveHour(null, 'en-US'), true);
    assert.strictEqual(Clock.usesTwelveHour(broken, 'de-DE'), false);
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
