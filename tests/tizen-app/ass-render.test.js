/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Full ASS typesetting (issue #241): the parts of ass-render.js that run
 * without a browser.  The renderer itself is libass in a worker. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var AssRender = require('../../tizen-app/js/ass-render.js');

var HEADER = '[Script Info]\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\n' +
             'Format: Name, Fontname, Fontsize\nStyle: Default,Arial,60\n';

test('an MKV track becomes a script: Dialogue lines in the order the script had them', function () {
    var text = AssRender.buildAss(HEADER + '\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n', [
        { start: 61230, end: 65009, raw: '7,0,Default,,0,0,0,,{\\pos(100,200)}Second, with a comma' },
        { start: 3723450, end: 3725000, raw: '2,5,Sign,Name,10,20,30,fx,First' }
    ]);
    var lines = text.trim().split('\n');
    assert.strictEqual(lines[lines.length - 2], 'Dialogue: 5,1:02:03.45,1:02:05.00,Sign,Name,10,20,30,fx,First');
    assert.strictEqual(lines[lines.length - 1], 'Dialogue: 0,0:01:01.23,0:01:05.00,Default,,0,0,0,,{\\pos(100,200)}Second, with a comma');
    assert.strictEqual(text.match(/^Format: Layer/gm).length, 1, 'the header\'s own Format line is kept, not doubled');
});

test('a header without [Events], or without its Format line, gets one', function () {
    var a = AssRender.buildAss(HEADER, [{ start: 0, end: 1000, raw: '0,0,Default,,0,0,0,,Hi' }]);
    assert.ok(/\[Events\]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Hi\n$/.test(a), a);
    var b = AssRender.buildAss(HEADER + '[Events]\n\u0000', []);
    assert.ok(/\[Events\]\nFormat: Layer/.test(b), b);
});

test('an SSA line\'s Marked=0 is its layer, and a line break inside a block does not end the line', function () {
    var t = AssRender.buildAss(HEADER, [{ start: 0, end: 10, raw: '0,Marked=0,Default,,0,0,0,,one\ntwo' }]);
    assert.ok(/Dialogue: 0,0:00:00.00,0:00:00.01,Default,,0,0,0,,one\\Ntwo\n$/.test(t), t);
});

test('the canvas lies on the picture, not on the black bars', function () {
    assert.deepStrictEqual(AssRender.videoRect(16 / 9, 1920, 1080, false), { x: 0, y: 0, w: 1920, h: 1080 });
    assert.deepStrictEqual(AssRender.videoRect(4 / 3, 1920, 1080, false),  { x: 240, y: 0, w: 1440, h: 1080 });
    assert.deepStrictEqual(AssRender.videoRect(2.4, 1920, 1080, false),    { x: 0, y: 140, w: 1920, h: 800 });
    assert.deepStrictEqual(AssRender.videoRect(4 / 3, 1920, 1080, true),   { x: 0, y: 0, w: 1920, h: 1080 }, 'stretched or cropped: the whole screen');
    assert.deepStrictEqual(AssRender.videoRect(0, 1920, 1080, false),      { x: 0, y: 0, w: 1920, h: 1080 }, 'shape not known yet');
});

test('without a browser it is not wanted, and starting it reports the failure once', function (t, done) {
    assert.strictEqual(AssRender.wanted(), false);
    var calls = 0;
    AssRender.start({ content: HEADER }, function () { calls++; });
    setTimeout(function () { assert.strictEqual(calls, 1); assert.strictEqual(AssRender.active(), false); done(); }, 10);
});

test('the renderer\'s files are in the package, and the page loads none of them at start', function () {
    var dir = path.join(__dirname, '../../tizen-app/vendor/jassub');
    ['jassub.umd.js', 'jassub-worker.js', 'jassub-worker.wasm', 'jassub-worker-modern.wasm',
     'default.woff2', 'tessel-worker.js', 'COPYRIGHT', 'OFL.txt', 'README.md'].forEach(function (f) {
        assert.ok(fs.statSync(path.join(dir, f)).size > 0, f);
    });
    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    assert.ok(/<script src="js\/ass-render\.js"><\/script>/.test(html));
    assert.ok(!/vendor\/jassub/.test(html), 'loaded on demand only');
});

test('the setting ships off', function () {
    global.localStorage = { getItem: function () { return null; }, setItem: function () {} };
    var src = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/settings.js'), 'utf8');
    assert.ok(/subtitleAss:\s+'simple'/.test(src));
});

test('the third-party files go out with their licences, unchanged', function () {
    var crypto = require('crypto');
    var dir = path.join(__dirname, '../../tizen-app/vendor/jassub');
    var readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
    // The README records what came out of the npm package, and the cut-down
    // Japanese font: an edit to any of them would make the README untrue.
    var sums = readme.match(/^[0-9a-f]{64}  \S+$/gm) || [];
    assert.strictEqual(sums.length, 7);
    sums.forEach(function (line) {
        var want = line.slice(0, 64), name = line.slice(66);
        var got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
        assert.strictEqual(got, want, name);
    });
    var copyright = fs.readFileSync(path.join(dir, 'COPYRIGHT'), 'latin1');
    assert.ok(/GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/.test(copyright), 'the LGPL text is in the package');
    assert.ok(/SIL OPEN FONT LICENSE/.test(fs.readFileSync(path.join(dir, 'OFL.txt'), 'utf8')));
    assert.ok(/FreeType Project/.test(readme) && /LGPL/.test(readme) && /tag\s+`1\.8\.8`/.test(readme));
    assert.ok(/vendor\/jassub/.test(fs.readFileSync(path.join(__dirname, '../../README.md'), 'utf8')), 'the main README points at the notices');
    // The source goes out with every release: the build fetches the archive
    // the README names, and stops when it can't.
    var workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/build-wgt.yml'), 'utf8');
    assert.ok(/jassub-1\.8\.8-source\.tar\.xz/.test(readme) && /sources-jassub-1\.8\.8/.test(readme));
    assert.ok(/SOURCES_TAG: sources-jassub-1\.8\.8/.test(workflow) && /SOURCES_FILE: jassub-1\.8\.8-source\.tar\.xz/.test(workflow));
    assert.ok(/SOURCES_SHA256: [0-9a-f]{64}/.test(workflow) && /sha256sum -c/.test(workflow));
});

test('Japanese text in a script asks for the Japanese fallback font; Latin text does not (issue #241)', function () {
    assert.strictEqual(AssRender.hasCjk('{\\k20}wa{\\k30}ra'), false);
    assert.strictEqual(AssRender.hasCjk('Dialogue: 0,0:00:01.00,0:00:02.00,OP,,0,0,0,,{\\k20}笑'), true);
    assert.strictEqual(AssRender.hasCjk('ルフィ'), true);
    assert.strictEqual(AssRender.hasCjk('わらって'), true);
    assert.strictEqual(AssRender.hasCjk('Ação, não'), false);
    assert.strictEqual(AssRender.hasCjk(null), false);
});

test('the Japanese fallback font is in the package, with its licence', function () {
    var dir = path.join(__dirname, '../../tizen-app/vendor/jassub');
    assert.ok(fs.statSync(path.join(dir, 'cjk.woff2')).size > 1000000);
    assert.ok(/SIL Open Font License/.test(fs.readFileSync(path.join(dir, 'OFL-NotoSansJP.txt'), 'utf8')));
});
