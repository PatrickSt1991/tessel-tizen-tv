/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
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

test('a language has one code, whichever of its two the file uses', function () {
    assert.strictEqual(OsdFormat.langCode('ger'), 'DEU');
    assert.strictEqual(OsdFormat.langCode('deu'), 'DEU');
    assert.strictEqual(OsdFormat.langCode('FRE'), 'FRA');
    assert.strictEqual(OsdFormat.langCode('dut'), 'NLD');
    assert.strictEqual(OsdFormat.langCode('eng'), 'ENG');
    assert.strictEqual(OsdFormat.langCode('es-419'), 'ES-419');
    assert.strictEqual(OsdFormat.langCode(''), '');
    assert.strictEqual(OsdFormat.langCode(undefined), '');
    // Not a code: a name from Object.prototype stays what it is.
    assert.strictEqual(OsdFormat.langCode('constructor'), 'CONSTRUCTOR');
});

test('the subtitle badge is the language, or a short name where the track has none', function () {
    assert.strictEqual(OsdFormat.subtitle('es-419', '[ES-419] Latino Forced'), 'ES-419');
    assert.strictEqual(OsdFormat.subtitle('ger', '(embedded) [GER] Deutsch'), 'DEU');
    assert.strictEqual(OsdFormat.subtitle('', 'Subs/English.srt'), 'English');
    assert.strictEqual(OsdFormat.subtitle('und', 'Film.srt'), 'Film');
    var long = OsdFormat.subtitle('', 'A very long name for a subtitle track without a language');
    assert.strictEqual(long.length, 24);
    assert.strictEqual(long.charAt(23), '…');
    assert.strictEqual(OsdFormat.subtitle('', ''), '');
});

test('speed and aspect ratio have a drawing before their value, which the app writes beside it', function () {
    assert.match(HTML, /id="btn-speed"[^>]*><span data-icon="gauge"><\/span><span class="ctrl-value">/);
    assert.match(HTML, /id="btn-aspect"[^>]*><span data-icon="aspect"><\/span><span class="ctrl-value">/);
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.ok(!/getElementById\('btn-(speed|aspect)'\)\.textContent\s*=/.test(app));
    assert.ok(!/\bbtn\.textContent\s*=/.test(app), 'writing the button itself would take the drawing out');
});

test('the badges are read again once a file plays, not only when its container was parsed', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var playing = app.slice(app.indexOf("if (s === 'playing') {"), app.indexOf("Player.setListener('onerror'"));
    assert.match(playing, /updateOsdHdr\(false\)/);
    var show = app.slice(app.indexOf('function showOSD('), app.indexOf('function scheduleOSDHide('));
    assert.match(show, /updateOsdHdr\(false\)/);
});

test('every settings group in the left pane has a line of help, in English and German', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    var de = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/de-DE.json'), 'utf8'));
    var help = app.slice(app.indexOf('var GROUP_HELP = {'), app.indexOf('};', app.indexOf('var GROUP_HELP = {')));
    var re = /<button class="settings-section-toggle" data-toggle="([^"]+)"/g, m, n = 0;
    while ((m = re.exec(HTML))) {
        n++;
        assert.ok(help.indexOf("'" + m[1] + "': 'settings.desc." + m[1] + "'") >= 0, m[1]);
        assert.ok(en['settings.desc.' + m[1]], 'en ' + m[1]);
        assert.ok(de['settings.desc.' + m[1]], 'de ' + m[1]);
    }
    assert.ok(n >= 12);
});

test('the Network stream screen has the title of the other screens and no emoji in its buttons', function () {
    var view = HTML.slice(HTML.indexOf('id="view-url"'), HTML.indexOf('id="view-browse"'));
    assert.match(view, /<header class="view-head">\s*<h1 data-i18n="home.url">/);
    assert.ok(view.indexOf('icon.png') < 0);
    assert.ok(!/[☆★]|\uD83D[\uDC00-\uDFFF]/.test(view));
    fs.readdirSync(path.join(APP, 'i18n')).forEach(function (f) {
        var t = JSON.parse(fs.readFileSync(path.join(APP, 'i18n', f), 'utf8'));
        ['saved.save', 'url.fromDevice'].forEach(function (k) {
            if (t[k] !== undefined) assert.ok(!/^[^\wÀ-￿]|[☆]|\uD83D/.test(t[k]), f + ' ' + k + ': ' + t[k]);
        });
    });
});

test('nothing that takes the focus fades into it', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var re = /([^{}]+)\{([^{}]*)\}/g, m;
    while ((m = re.exec(css))) {
        if (!/transition\s*:/.test(m[2]) || /transition\s*:\s*none/.test(m[2])) continue;
        var what = /transition\s*:\s*([^;]+)/.exec(m[2])[1];
        assert.ok(!/background|border-color|\bcolor\b/.test(what), m[1].trim() + ' { transition: ' + what + ' }');
    }
});

test('the page stays hidden until app.js is done, and is shown even when starting up throws', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.match(HTML, /<html[^>]*\sclass="[^"]*\bapp-pending\b/);
    assert.match(css, /html\.app-pending body\s*\{\s*visibility:\s*hidden;?\s*\}/);
    assert.match(app, /try \{ start\(\); \}\s*finally \{ document\.documentElement\.classList\.remove\('app-pending'\); \}/);
});
