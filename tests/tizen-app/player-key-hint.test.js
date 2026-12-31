/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #219: the player's controls say which key does what. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP  = path.join(__dirname, '../../tizen-app');
var HTML = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

test('the bar with the player controls names the keys, in every language', function () {
    var bar = HTML.slice(HTML.indexOf('id="osd-bottom"'), HTML.indexOf('id="track-menu"'));
    // Between the two times since 1.65.0 (issue #226), not in a row of
    // their own under the buttons; RETURN went, to fit there.
    var keys = bar.slice(bar.indexOf('class="osd-keys"'), bar.indexOf('id="time-duration"'));
    assert.ok(bar.indexOf('id="time-current"') < bar.indexOf('class="osd-keys"'), 'after the position');
    assert.ok(bar.indexOf('id="time-duration"') < bar.indexOf('class="controls"'), 'above the buttons');
    var named = (keys.match(/data-i18n="([^"]+)"/g) || []).map(function (m) { return m.slice(11, -1); });
    // Three sets, shown by where the cursor is (issue #226): on the
    // progress bar, on the row of buttons, in the More menu.
    assert.deepStrictEqual(named, ['hint.seek', 'hint.controls', 'hint.playPause',
                                   'hint.navigate', 'hint.seek', 'hint.select',
                                   'hint.navigate', 'hint.change', 'hint.back']);
    assert.deepStrictEqual((keys.match(/data-for="([^"]+)"/g) || []), ['data-for="bar"', 'data-for="row"', 'data-for="menu"']);
    fs.readdirSync(path.join(APP, 'i18n')).forEach(function (f) {
        var t = JSON.parse(fs.readFileSync(path.join(APP, 'i18n', f), 'utf8'));
        named.forEach(function (k) { assert.ok(t[k], f + ' has ' + k); });
    });
});

/* Issue #226: filled in the accent colour, play / pause looked selected
 * while the progress bar had the cursor. */
test('play / pause is grey like the other buttons until the cursor is on it', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var big = /\.ctrl\.big\s*\{([^}]*)\}/.exec(css);
    assert.ok(big, '.ctrl.big');
    assert.ok(!/background|(^|[\s;])color/.test(big[1]), big[1]);
});

/* Issue #226: the bar and the times of the previous film stayed for a
 * second or two under the title of the next. */
test('a file that opens starts with an empty bar, one opened again where it was keeps it', function () {
    var js = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var at = js.indexOf('lastProgress = { time: 0, duration: 0 };', js.indexOf('function playUri'));
    assert.ok(at > 0);
    assert.ok(/if \(!opts\.resume\) updateProgress\(0, 0\);/.test(js.slice(at, at + 500)));
});
