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
    var keys = bar.slice(bar.indexOf('class="osd-keys"'));
    assert.ok(bar.indexOf('class="osd-keys"') > bar.indexOf('class="controls"'), 'below the buttons');
    var named = (keys.match(/data-i18n="([^"]+)"/g) || []).map(function (m) { return m.slice(11, -1); });
    assert.deepStrictEqual(named, ['hint.seek', 'hint.controls', 'hint.select', 'hint.back']);
    fs.readdirSync(path.join(APP, 'i18n')).forEach(function (f) {
        var t = JSON.parse(fs.readFileSync(path.join(APP, 'i18n', f), 'utf8'));
        named.forEach(function (k) { assert.ok(t[k], f + ' has ' + k); });
    });
});
