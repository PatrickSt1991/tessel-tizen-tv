/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226, after 1.66.0: with the cursor of the player's controls in two
 * places (the bar and the row of buttons), a list of choices opened over
 * the player lost its keys.  Up went to the bar, Down to the row and OK
 * paused, so Speed and Picture could not be changed; and Left in File info
 * went to a button of the controls under it. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');
var vm     = require('vm');

var JS    = path.join(__dirname, '../../tizen-app/js');
var APPJS = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');
var UIJS  = fs.readFileSync(path.join(JS, 'ui.js'), 'utf8');

test('a picker over the player owns the arrows and OK, like the CC menu', function () {
    var handler = APPJS.slice(APPJS.indexOf('function globalKeyHandler('));
    handler = handler.slice(0, handler.indexOf('case K.INFO:'));
    assert.ok(/var menuUp = trackMenuOpen \|\| pickerOpen;/.test(handler));
    // Up, Down, Left, Right and OK: each leaves the key alone while one is up.
    var taken = handler.match(/state\.view === 'player' && !errorUp && !menuUp\)/g) || [];
    assert.strictEqual(taken.length, 5);
    assert.ok(!/state\.view === 'player' && !errorUp && !trackMenuOpen\)/.test(handler), 'none goes by the CC menu alone');
});

/* The elements ui.js asks for, by id: { id: { hidden, rows } }. */
function focusablesWith(up) {
    function el(id) {
        var o = up[id] || { hidden: true, rows: [] };
        return { classList: { contains: function (c) { return c === 'hidden' && !!o.hidden; } },
                 querySelectorAll: function () { return o.rows; } };
    }
    function row(name) {
        return { name: name, offsetParent: {}, classList: { contains: function () { return false; }, add: function () {}, remove: function () {} },
                 focus: function () {}, parentNode: null, tagName: 'BUTTON' };
    }
    Object.keys(up).forEach(function (id) { up[id].rows = (up[id].rows || []).map(row); });
    var focused = null;
    var sandbox = {
        document: { getElementById: el, activeElement: null,
                    querySelector: function () { return null; },
                    querySelectorAll: function () { return []; } },
        getComputedStyle: function () { return { overflowY: 'visible' }; },
        module: { exports: {} }
    };
    vm.runInNewContext(UIJS, sandbox);
    var UI = sandbox.module.exports;
    UI.onFocus(function (e) { focused = e.name; });
    return { UI: UI, focused: function () { return focused; } };
}

test('File info keeps the cursor to itself: the controls under it are not in reach', function () {
    assert.ok(/getElementById\('file-info'\)/.test(UIJS));
    var f = focusablesWith({ 'file-info': { hidden: false, rows: ['close'] } });
    f.UI.refreshFocusables();
    f.UI.moveFocusCyclic(+1);
    assert.strictEqual(f.focused(), 'close');
    // A picker over it comes first, as over any menu.
    var p = focusablesWith({ 'file-info': { hidden: false, rows: ['close'] }, 'picker': { hidden: false, rows: ['1.25×', '1.5×'] } });
    p.UI.refreshFocusables();
    p.UI.moveFocusCyclic(+1);
    assert.strictEqual(p.focused(), '1.5×');
});
