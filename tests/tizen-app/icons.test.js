/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: one set of outline icons, drawn as inline SVG, in place of
 * the emoji, glyphs and words the app used side by side. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP   = path.join(__dirname, '../../tizen-app');
var Icons = require(path.join(APP, 'js/icons.js'));
var HTML  = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

function sources() {
    return fs.readdirSync(path.join(APP, 'js')).map(function (f) {
        return { name: f, text: fs.readFileSync(path.join(APP, 'js', f), 'utf8') };
    });
}

test('an icon is an SVG that takes the colour of the text around it', function () {
    var svg = Icons.svg('folder');
    assert.match(svg, /^<svg class="ic ic-folder" viewBox="0 0 24 24"/);
    assert.match(svg, /stroke="currentColor"/);
    assert.match(svg, /fill="none"/);
    assert.match(svg, /aria-hidden="true"/);
    assert.strictEqual(Icons.svg('no-such-icon'), '');
});

test('every glyph stands for an icon that is in the set', function () {
    Icons.glyphs().forEach(function (g) {
        assert.ok(Icons.has(Icons.forGlyph(g)), g + ' → ' + Icons.forGlyph(g));
    });
    assert.strictEqual(Icons.forGlyph(' 📁 '), 'folder');
    assert.strictEqual(Icons.forGlyph('Films'), null);
    assert.strictEqual(Icons.forGlyph('toString'), null);
});

test('every icon the markup asks for by name is in the set', function () {
    var asked = [], re = /data-icon="([^"]+)"/g, m;
    while ((m = re.exec(HTML))) asked.push(m[1]);
    assert.ok(asked.length >= 6, 'the home screen uses them');
    asked.forEach(function (name) { assert.ok(Icons.has(name), name); });
});

test('every icon a file type gets in a list has a drawing', function () {
    var FileTypes = require(path.join(APP, 'js/filetypes.js'));
    ['dir', 'video', 'audio', 'image', 'text', 'playlist', 'other'].forEach(function (kind) {
        assert.ok(Icons.forGlyph(FileTypes.icon(kind)), kind + ' ' + FileTypes.icon(kind));
    });
});

test('every glyph a list module writes into an icon slot has a drawing', function () {
    var re = /<span class="(?:icon|glyph|fav-mark|saved-mark)"(?: title="[^>]*)?>([^<' ]+)<\/span>/g;
    sources().forEach(function (src) {
        var m;
        while ((m = re.exec(src.text))) assert.ok(Icons.forGlyph(m[1]), src.name + ': ' + m[1]);
    });
});

test('the page loads the icons before the app', function () {
    assert.ok(HTML.indexOf('js/icons.js') > 0 && HTML.indexOf('js/icons.js') < HTML.indexOf('js/app.js'));
});
