/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var UI     = require('../../tizen-app/js/ui.js');

/* Rows of 70 px in a list 700 px high: ten rows on screen. */
var ROW = 70, VIEW = 700;
function scrollFor(index, rows) {
    return UI.centredScrollTop(index * ROW, ROW, VIEW, rows * ROW);
}

test('centredScrollTop: a row mid-list is centred', function () {
    var top = scrollFor(50, 100);
    assert.equal(50 * ROW + ROW / 2 - top, VIEW / 2);
});

test('centredScrollTop: rows near the start leave the list at the top', function () {
    assert.equal(scrollFor(0, 100), 0);
    assert.equal(scrollFor(3, 100), 0);
    assert.equal(scrollFor(5, 100), ROW / 2);
});

test('centredScrollTop: rows near the end leave the list at the bottom', function () {
    var max = 100 * ROW - VIEW;
    assert.equal(scrollFor(99, 100), max);
    assert.equal(scrollFor(96, 100), max);
    assert.equal(scrollFor(94, 100), max - ROW / 2);
});

test('centredScrollTop: a list that fits does not scroll', function () {
    for (var i = 0; i < 6; i++) assert.equal(scrollFor(i, 6), 0);
    assert.equal(scrollFor(9, 10), 0);
});

/* Up and Down in a menu walk it in its own order (issue #200). */
test('menuStep: one entry up or down inside the menu', function () {
    assert.deepStrictEqual(UI.menuStep(3, 10, 'down'), { index: 4, wrapped: false });
    assert.deepStrictEqual(UI.menuStep(3, 10, 'up'),   { index: 2, wrapped: false });
});

test('menuStep: Up on the first entry goes to the last, Down on the last to the first', function () {
    assert.deepStrictEqual(UI.menuStep(0, 10, 'up'),   { index: 9, wrapped: true });
    assert.deepStrictEqual(UI.menuStep(9, 10, 'down'), { index: 0, wrapped: true });
});

test('menuStep: Up from the button under a list is the last row of the list, however far it is scrolled', function () {
    // 40 languages and Cancel: Cancel is entry 40, the last language 39.
    assert.deepStrictEqual(UI.menuStep(40, 41, 'up'),   { index: 39, wrapped: false });
    assert.deepStrictEqual(UI.menuStep(40, 41, 'down'), { index: 0,  wrapped: true });
});

test('menuStep: a menu of one entry stays on it, an empty one has nowhere to go', function () {
    assert.deepStrictEqual(UI.menuStep(0, 1, 'up'),   { index: 0, wrapped: true });
    assert.deepStrictEqual(UI.menuStep(0, 1, 'down'), { index: 0, wrapped: true });
    assert.strictEqual(UI.menuStep(0, 0, 'down').index, -1);
    assert.strictEqual(UI.menuStep(-1, 5, 'up').index, 0, 'the cursor was not in the menu');
});

/* The CC menu scrolls only as far as needed.  A view 400 px high. */
test('nearestScrollTop: a row in view leaves the menu where it is', function () {
    assert.equal(UI.nearestScrollTop(120, 170, 400, 100), 100);
    assert.equal(UI.nearestScrollTop(100, 150, 400, 100), 100);
    assert.equal(UI.nearestScrollTop(450, 500, 400, 100), 100);
});

test('nearestScrollTop: a row above comes to the top, one below to the bottom', function () {
    assert.equal(UI.nearestScrollTop(40, 90, 400, 100), 40);
    assert.equal(UI.nearestScrollTop(600, 650, 400, 100), 250);
    // The last row of a 900 px menu, from the top: the end of the scroll range.
    assert.equal(UI.nearestScrollTop(850, 900, 400, 0), 500);
});

test('nearestScrollTop: the first row of a section brings its heading along', function () {
    // Heading from 0, its first row ends at 80; the menu was scrolled to 300.
    assert.equal(UI.nearestScrollTop(0, 80, 400, 300), 0);
    // A heading 30 px above the fold with its row in view comes back too.
    assert.equal(UI.nearestScrollTop(270, 350, 400, 300), 270);
});

test('nearestScrollTop: something taller than the view shows its top', function () {
    assert.equal(UI.nearestScrollTop(500, 1000, 400, 0), 500);
});

/* The same list with Settings → Scrolling in lists on 'edge'. */
function edgeFor(index, rows, current) {
    return UI.edgeScrollTop(index * ROW, ROW, VIEW, rows * ROW, current);
}

test('edgeScrollTop: a row in view leaves the list where it is', function () {
    for (var i = 20; i < 30; i++) assert.equal(edgeFor(i, 100, 20 * ROW), 20 * ROW);
});

test('edgeScrollTop: a step past the bottom or top moves the list one row', function () {
    assert.equal(edgeFor(30, 100, 20 * ROW), 21 * ROW);
    assert.equal(edgeFor(19, 100, 20 * ROW), 19 * ROW);
});

test('edgeScrollTop: going round from one end lands on the other', function () {
    assert.equal(edgeFor(99, 100, 0), 100 * ROW - VIEW);
    assert.equal(edgeFor(0, 100, 100 * ROW - VIEW), 0);
});

test('edgeScrollTop: a row far out of view is centred', function () {
    assert.equal(edgeFor(50, 100, 0), scrollFor(50, 100));
    assert.equal(edgeFor(50, 100, 80 * ROW), scrollFor(50, 100));
});

test('edgeScrollTop: a list that fits does not scroll', function () {
    for (var i = 0; i < 6; i++) assert.equal(edgeFor(i, 6, 0), 0);
});

/* Issue #226: OK on a Continue watching card asks Continue / Start over.
 * The question holds the cursor when the player opens, so the home screen
 * had no cursor of its own to remember and came back on an older one. */
test('a view left from under a question remembers where its cursor was', function () {
    var src = require('fs').readFileSync(require('path').join(__dirname, '../../tizen-app/js/ui.js'), 'utf8');
    assert.match(src, /if \(currentView && currentView\.contains && currentView\.contains\(el\)\) viewFocus = el;/);
    assert.match(src, /var was = currentView\.querySelector\('\.focused'\) \|\|\n\s*\(viewFocus && currentView\.contains\(viewFocus\) \? viewFocus : null\);/);
});

/* Issue #226: the Ko-fi picture under the last row of General could not
 * be scrolled to, nothing in it takes the cursor. */
test('a block under a row comes into view with the row', function () {
    var src = require('fs').readFileSync(require('path').join(__dirname, '../../tizen-app/js/ui.js'), 'utf8');
    assert.match(src, /under\.classList\.contains\('support-block'\) && under\.offsetParent !== null/);
    // Six rows of 98 px and the block of 250 in a pane 710 high, cursor on the last row.
    assert.strictEqual(UI.nearestScrollTop(490, 838, 710, 0), 128);
    // A block taller than the pane keeps its row on screen.
    assert.strictEqual(UI.nearestScrollTop(490, 1400, 710, 0), 490);
});
