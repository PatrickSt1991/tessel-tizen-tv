/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: Settings in two panes, with a line of help for the row or
 * header under the cursor and a switch for the settings that are on or off. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP  = path.join(__dirname, '../../tizen-app');
var HTML = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
var APPJS = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
var CSS  = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
var PAGE = HTML.slice(HTML.indexOf('<section id="view-settings"'), HTML.indexOf('id="picker"'));

function json(name) { return JSON.parse(fs.readFileSync(path.join(APP, 'i18n', name), 'utf8')); }
var en = json('en.json');

test('the page has a place for the pane title, the help line and the version', function () {
    ['id="settings-pane-title"', 'id="settings-help"', 'id="settings-help-text"', 'id="settings-version"']
        .forEach(function (id) { assert.ok(PAGE.indexOf(id) > 0, id); });
});

test('every help text a row asks for exists, and every setting row asks for one', function () {
    var asked = [], re = /data-help="([^"]+)"/g, m;
    while ((m = re.exec(PAGE))) asked.push(m[1]);
    asked.forEach(function (k) { assert.ok(en[k], k); });
    // The rows that open a picker: each explains itself.
    var rows = PAGE.match(/<button class="settings-row" data-action="setting-[a-z-]+"[^>]*>/g) || [];
    assert.ok(rows.length >= 28, 'found ' + rows.length);
    rows.forEach(function (r) { assert.ok(/ data-help="settings\.desc\.[A-Za-z]+"/.test(r), r); });
});

test('every help text for a group header belongs to a header on the page', function () {
    var block = APPJS.slice(APPJS.indexOf('var GROUP_HELP = {'), APPJS.indexOf('function showSettingsHelp'));
    var re = /'(grp-[a-z]+)': '(settings\.desc\.grp-[a-z]+)'/g, m, n = 0;
    while ((m = re.exec(block))) {
        n++;
        assert.strictEqual(m[2], 'settings.desc.' + m[1]);
        assert.ok(en[m[2]], m[2]);
        assert.ok(PAGE.indexOf('data-toggle="' + m[1] + '"') > 0, m[1] + ' is a header');
    }
    assert.strictEqual(n, 12);
});

test('no help text in English is left without a row or header, and German has them all', function () {
    var de = json('de-DE.json');
    Object.keys(en).filter(function (k) { return /^settings\.desc\./.test(k); }).forEach(function (k) {
        assert.ok(PAGE.indexOf('"' + k + '"') > 0 || APPJS.indexOf("'" + k + "'") > 0, k + ' is used');
        assert.ok(de[k], 'de-DE has ' + k);
    });
});

test('the switches are the settings that are only on or off', function () {
    var block = APPJS.slice(APPJS.indexOf('var SWITCH_VALUES = ['), APPJS.indexOf('function drawSettingsSwitches'));
    var ids = block.match(/setting-[a-z-]+-value/g);
    assert.strictEqual(ids.length, 13);
    ids.forEach(function (id) {
        assert.ok(PAGE.indexOf('id="' + id + '"') > 0, id + ' is on the page');
        // Set from a boolean, as On or Off and nothing else.
        var line = APPJS.split('\n').filter(function (l) { return l.indexOf("getElementById('" + id + "').textContent") >= 0; })[0];
        assert.ok(line && /\? 'common\.on' : 'common\.off'\)/.test(line), id);
    });
    assert.ok(ids.indexOf('setting-repeat-mode-value') < 0, 'Repeat mode has three values');
});

test('the Ko-fi block is in the General group, not above the page', function () {
    var general = PAGE.slice(PAGE.indexOf('id="grp-general"'), PAGE.indexOf('data-toggle="grp-playback"'));
    assert.ok(general.indexOf('id="support-block"') > general.indexOf('id="setting-show-support-value"'));
});

test('the two panes are laid out without grid', function () {
    var rule = /\.settings-content > \.settings-group \{[^}]*\}/.exec(CSS);
    assert.ok(rule && /position: absolute/.test(rule[0]) && /overflow-y: auto/.test(rule[0]));
});

/* ── What a reader found on 1.66.0 (issue #226) ─────────────────────── */

test('every row the cursor can land on has a help text of its own', function () {
    var rows = PAGE.match(/<(button|label)[^>]*class="settings-row[^"]*"[^>]*>/g) || [];
    assert.ok(rows.length >= 80, 'found ' + rows.length);
    var seen = {};
    rows.forEach(function (r) {
        var m = / data-help="(settings\.desc\.[A-Za-z0-9]+)"/.exec(r);
        assert.ok(m, r);
        // Not the text of the row above it: Save and test said what the key's field said.
        assert.ok(!seen[m[1]], m[1] + ' is used once');
        seen[m[1]] = true;
    });
});

test('a help text fits the three lines the box has', function () {
    // About 88 characters to a line at the pane's width; a text over that
    // ran up over the last row in view.
    Object.keys(en).filter(function (k) { return /^settings\.desc\./.test(k); }).forEach(function (k) {
        assert.ok(en[k].length <= 255, k + ' is ' + en[k].length + ' characters');
    });
    // And when one runs longer anyway, in another language or font, the
    // rows end where the box begins.
    var rule = /\.settings-content > \.settings-group \{[^}]*\}/.exec(CSS)[0];
    assert.ok(/bottom: 164px;[^}]*bottom: var\(--help-room, 164px\);/.test(rule));
    assert.ok(/setProperty\('--help-room'/.test(APPJS.slice(APPJS.indexOf('function showSettingsHelp'))));
});

test('a header inside a group is as high as the rows around it', function () {
    var row = /\n\.settings-row \{[^}]*\}/.exec(CSS)[0], head = /\n\.settings-section-toggle \{[^}]*\}/.exec(CSS)[0];
    assert.strictEqual(/min-height: (\d+)px/.exec(head)[1], /min-height: (\d+)px/.exec(row)[1]);
});
