'use strict';

/* Issue #226: what the player's bars say about the file. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
var OsdFormat = require(path.join(APP, 'js/osd-format.js'));
var Icons     = require(path.join(APP, 'js/icons.js'));
var HTML      = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

test('the size of the picture as a badge', function () {
    assert.strictEqual(OsdFormat.resolution(3840, 2160), '4K');
    assert.strictEqual(OsdFormat.resolution(3840, 1600), '4K', 'a wide film');
    assert.strictEqual(OsdFormat.resolution(1920, 1080), '1080p');
    assert.strictEqual(OsdFormat.resolution(1920, 800), '1080p', 'a wide film');
    assert.strictEqual(OsdFormat.resolution(1440, 1080), '1080p', '4:3');
    assert.strictEqual(OsdFormat.resolution(1280, 720), '720p');
    assert.strictEqual(OsdFormat.resolution(720, 576), '');
    assert.strictEqual(OsdFormat.resolution(0, 0), '');
    assert.strictEqual(OsdFormat.resolution(undefined, null), '');
});

test('what is left follows the playback speed', function () {
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 1), 120000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 2), 60000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 0.5), 240000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 0), 120000, 'no speed: as at 1×');
    assert.strictEqual(OsdFormat.remaining(200000, 180000, 1), 0, 'past the end');
    assert.strictEqual(OsdFormat.remaining(60000, 0, 1), 0, 'a live stream');
});

test('the playhead in per cent, inside the bar', function () {
    assert.strictEqual(OsdFormat.percent(45000, 180000), 25);
    assert.strictEqual(OsdFormat.percent(999999, 180000), 100);
    assert.strictEqual(OsdFormat.percent(-5, 180000), 0);
    assert.strictEqual(OsdFormat.percent(1000, 0), 0);
    assert.strictEqual(OsdFormat.percent(undefined, undefined), 0);
});

test('the controls sit in three groups, each button with its action and a drawing or a word', function () {
    var bar = HTML.slice(HTML.indexOf('class="controls"'), HTML.indexOf('class="osd-keys"'));
    function actions(group) {
        var from = bar.indexOf('ctrl-group ' + group), to = bar.indexOf('ctrl-group', from + 1);
        var part = bar.slice(from, to < 0 ? bar.length : to), out = [], re = /data-action="([^"]+)"/g, m;
        while ((m = re.exec(part))) out.push(m[1]);
        return out;
    }
    assert.deepStrictEqual(actions('left'),  ['toggle-repeat', 'toggle-shuffle', 'stop']);
    assert.deepStrictEqual(actions('main'),  ['prev', 'rewind', 'play-pause', 'forward', 'next']);
    assert.deepStrictEqual(actions('right'), ['open-track-menu', 'open-speed-picker', 'open-aspect-picker', 'open-file-info']);
    var icons = [], re = /data-icon="([^"]+)"/g, m;
    while ((m = re.exec(bar))) icons.push(m[1]);
    icons.forEach(function (name) { assert.ok(Icons.has(name), name); });
    assert.ok(!/[⏮⏪▶⏩⏭⏹↻🔀⏸]/.test(bar), 'no media glyphs or emoji left');
});

test('play / pause carries both drawings, and the end time has its string everywhere English is the fallback', function () {
    assert.match(HTML, /id="btn-playpause"[^>]*><span class="i-play" data-icon="play"><\/span><span class="i-pause" data-icon="pause"><\/span>/);
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    assert.strictEqual(en['player.ends'], 'Ends {0}');
});
