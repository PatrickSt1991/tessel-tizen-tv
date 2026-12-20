/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: the app installs on Tizen 4.0 (2018 sets), whose engine is
 * Chromium 56.  The stylesheet stays clear of what that engine lacks, or
 * a screen falls apart there with nobody to see it. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var CSS = fs.readFileSync(path.join(__dirname, '../../tizen-app/css/style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');          // comments may name what is avoided

function rules() {
    var out = [], re = /([^{}]+)\{([^{}]*)\}/g, m;
    while ((m = re.exec(CSS))) out.push({ selector: m[1].trim(), body: m[2] });
    return out;
}

test('no CSS grid (Chromium 57) and no gap (flexbox gap: Chromium 84)', function () {
    assert.ok(!/display\s*:\s*(inline-)?grid/.test(CSS), 'display: grid');
    assert.ok(!/(^|[;{\s])(grid-[a-z-]+|gap|row-gap|column-gap)\s*:/.test(CSS), 'grid-* or gap');
});

test('no inset or aspect-ratio (Chromium 87, 88)', function () {
    assert.ok(!/(^|[;{\s])(inset|aspect-ratio)\s*:/.test(CSS));
});

test('a selector the engine may not know stands in a rule of its own', function () {
    // One unknown selector makes the engine drop the whole rule.
    rules().forEach(function (r) {
        if (!/:focus-within|::placeholder|:focus-visible/.test(r.selector)) return;
        assert.ok(r.selector.indexOf(',') < 0, r.selector);
    });
});

test('nothing is set smaller than 24px', function () {
    rules().forEach(function (r) {
        var m = /font-size\s*:\s*(\d+)px/.exec(r.body);
        if (!m || m[1] === '0') return;         // 0 hides the glyph under a thumbnail
        assert.ok(Number(m[1]) >= 24, r.selector + ' is ' + m[1] + 'px');
    });
});
