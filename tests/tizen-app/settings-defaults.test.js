/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var SRC = fs.readFileSync(
    path.join(__dirname, '../../tizen-app/js/settings.js'), 'utf8');

/* settings.js reads localStorage as it loads; hand it a stored blob (or
 * none) and get the Settings object back. */
function loadSettings(stored) {
    var store = {};
    if (stored) store['vlctv_settings_v1'] = JSON.stringify(stored);
    var sandbox = {
        module: { exports: {} },
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function (k, v) { store[k] = String(v); }
        },
        navigator: { userAgent: 'test' },
        document:  { createElement: function () { return { canPlayType: function () { return ''; } }; } }
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return sandbox.module.exports.Settings;
}
function loadModules(extra) {
    var sandbox = {
        module: { exports: {} },
        localStorage: { getItem: function () { return null; }, setItem: function () {} },
        navigator: { userAgent: 'test' },
        document:  { createElement: function () { return { canPlayType: function () { return ''; } }; } }
    };
    Object.keys(extra || {}).forEach(function (k) { sandbox[k] = extra[k]; });
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return sandbox.module.exports;
}

test('a fresh install plays the next file automatically (issue #126)', function () {
    var s = loadSettings(null);
    assert.strictEqual(s.get('autoPlay'), true);
});

test('a TV that had auto-play switched off keeps it off', function () {
    var s = loadSettings({ autoPlay: false, repeatMode: 'off' });
    assert.strictEqual(s.get('autoPlay'), false);
});

test('a slideshow shows each picture for 5 seconds unless told otherwise', function () {
    assert.strictEqual(loadSettings(null).get('slideshowSeconds'), 5);
    assert.strictEqual(loadSettings({ slideshowSeconds: 30 }).get('slideshowSeconds'), 30);
});

test('a fresh install keeps a Recently Played list; a TV that switched it off stays off (issue #142)', function () {
    assert.strictEqual(loadSettings(null).get('recentHistory'), true);
    assert.strictEqual(loadSettings({ recentHistory: false }).get('recentHistory'), false);
    // A stored blob from before the setting existed gets the default.
    assert.strictEqual(loadSettings({ autoPlay: false }).get('recentHistory'), true);
});

test('dot-named files stay hidden unless switched on (issue #147)', function () {
    assert.strictEqual(loadSettings(null).get('showHidden'), false);
    assert.strictEqual(loadSettings({ showHidden: true }).get('showHidden'), true);
});

test('watched status is only shared between TVs when switched on (issue #217)', function () {
    assert.strictEqual(loadSettings(null).get('sharedHistory'), false);
    assert.strictEqual(loadSettings({ sharedHistory: true }).get('sharedHistory'), true);
});

test('folders show the Play all rows unless switched off (issue #174)', function () {
    assert.strictEqual(loadSettings(null).get('folderPlayRows'), true);
    assert.strictEqual(loadSettings({ folderPlayRows: false }).get('folderPlayRows'), false);
    // A stored blob from before the setting existed gets the default.
    assert.strictEqual(loadSettings({ autoPlay: false }).get('folderPlayRows'), true);
});

test('the app opens on Home unless a start screen was chosen (issue #149)', function () {
    assert.strictEqual(loadSettings(null).get('startScreen'), 'home');
    assert.strictEqual(loadSettings({ startScreen: 'smb' }).get('startScreen'), 'smb');
    assert.strictEqual(loadSettings({ autoPlay: false }).get('startScreen'), 'home');
});

test('every start screen is a Home tile, and Home itself fires nothing', function () {
    var StartScreen = loadModules().StartScreen;
    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    var tiles = {};
    var re = /<div class="tile" role="button" tabindex="0" data-action="([^"]+)"/g, m;
    while ((m = re.exec(html))) tiles[m[1]] = true;
    assert.strictEqual(StartScreen.actionFor('home'), '');
    StartScreen.forList().forEach(function (s) {
        if (s.code === 'home') return;
        assert.ok(tiles[s.action], s.code + ' → ' + s.action + ' is not a Home tile');
    });
    assert.strictEqual(StartScreen.actionFor('servers'), 'browse-servers');
    // The tiles the Servers tile replaced (1.31.0) still open as chosen,
    // but aren't on offer any more.
    assert.strictEqual(StartScreen.actionFor('smb'), 'browse-smb');
    assert.strictEqual(StartScreen.actionFor('webdav'), 'browse-webdav');
    assert.strictEqual(StartScreen.actionFor('dlna'), 'browse-dlna');
    assert.strictEqual(StartScreen.forList().filter(function (s) { return /smb|dlna|webdav/.test(s.code); }).length, 0);
    // A value from a build that no longer has it falls back to Home.
    assert.strictEqual(StartScreen.actionFor('nope'), '');
});

test('a pinned folder or server can be the start screen, until it is unpinned (issue #219)', function () {
    var favs = [{ id: 'k3j9x2ab', kind: 'dlna', name: 'Serviio', path: '0' },
                { id: 'p0q1r2s3', kind: 'smb', name: 'Films', path: '/Films' }];
    var StartScreen = loadModules({ Favorites: {
        list: function () { return favs.slice(); },
        get:  function (id) { return favs.filter(function (f) { return f.id === id; })[0] || null; }
    } }).StartScreen;
    var list = StartScreen.forList();
    // After the tiles, by name, with the mark they carry in the lists.
    assert.deepStrictEqual(Array.from(list.slice(-3), function (s) { return s.code + ' ' + s.name; }),
        ['servers Servers', 'fav:k3j9x2ab ♥ Serviio', 'fav:p0q1r2s3 ♥ Films']);
    assert.strictEqual(StartScreen.favoriteOf('fav:k3j9x2ab'), favs[0]);
    assert.strictEqual(StartScreen.nameFor('fav:p0q1r2s3'), '♥ Films');
    // Not a tile to press: the app opens the favorite itself.
    assert.strictEqual(StartScreen.actionFor('fav:k3j9x2ab'), '');
    assert.strictEqual(StartScreen.favoriteOf('servers'), null);
    // Unpinned since: Home.
    favs.shift();
    assert.strictEqual(StartScreen.favoriteOf('fav:k3j9x2ab'), null);
    assert.strictEqual(StartScreen.nameFor('fav:k3j9x2ab'), 'Home screen');
    assert.strictEqual(StartScreen.forList().length, list.length - 1);
});

test('subtitles are white and normal weight unless changed; yellow is on offer (issue #149)', function () {
    assert.strictEqual(loadSettings(null).get('subtitleColor'), 'white');
    assert.strictEqual(loadSettings(null).get('subtitleWeight'), 'normal');
    assert.strictEqual(loadSettings({ subtitleColor: 'yellow' }).get('subtitleColor'), 'yellow');
    var SubtitleStyle = loadModules().SubtitleStyle;
    var codes = SubtitleStyle.forColor().map(function (c) { return c.code; });
    assert.ok(codes.indexOf('yellow') >= 0, 'yellow missing from ' + codes);
    assert.strictEqual(SubtitleStyle.nameForColor('yellow'), 'Yellow');
    assert.strictEqual(SubtitleStyle.nameForWeight('bold'), 'Bold');
    // Unknown codes fall back to the first entry rather than throwing.
    assert.strictEqual(SubtitleStyle.nameForColor('purple'), 'White');
});

test('the Ko-fi banner shows until switched off', function () {
    assert.strictEqual(loadSettings(null).get('showSupport'), true);
    assert.strictEqual(loadSettings({ showSupport: false }).get('showSupport'), false);
});

/* Issue #208: Settings is a short list of groups, not one long list of rows. */
test('every settings row sits in a group that starts collapsed behind its own header', function () {
    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    var page = html.slice(html.indexOf('<section id="view-settings"'), html.indexOf('id="picker"'));
    var toggles = [], m;
    var reT = /<button class="settings-section-toggle" data-toggle="([^"]+)" aria-expanded="false"( data-focus)?>/g;
    while ((m = reT.exec(page))) toggles.push({ id: m[1], first: !!m[2] });
    var groups = [];
    var reG = /<div class="settings-group([^"]*)"(?: id="([^"]+)")?>/g;
    while ((m = reG.exec(page))) groups.push({ id: m[2] || '', collapsed: / is-collapsed/.test(m[1]) });

    assert.deepStrictEqual(groups.filter(function (g) { return !g.id || !g.collapsed; }), []);
    assert.deepStrictEqual(groups.map(function (g) { return g.id; }), toggles.map(function (t) { return t.id; }));
    assert.deepStrictEqual(toggles.slice(0, 4).map(function (t) { return t.id; }),
                           ['grp-general', 'grp-playback', 'grp-subs', 'grp-browse']);
    // The cursor starts on the first header: nothing else is marked.
    assert.deepStrictEqual(toggles.map(function (t) { return t.first; }).indexOf(true), 0);
    assert.strictEqual(page.split(' data-focus').length - 1, 1);

    // The servers share a group, and casting and the TV's details have
    // one each: nothing is on the page before a header is opened.
    var servers = page.slice(page.indexOf('id="grp-servers"'), page.indexOf('data-toggle="grp-cast"'));
    assert.deepStrictEqual(servers.match(/data-toggle="[^"]+"/g),
        ['data-toggle="grp-smb"', 'data-toggle="grp-dav"', 'data-toggle="grp-srv"']);
    assert.deepStrictEqual(toggles.slice(4).map(function (t) { return t.id; }),
        ['grp-servers', 'grp-smb', 'grp-dav', 'grp-srv', 'grp-cast', 'grp-backup', 'grp-dbg', 'grp-tvinfo']);
    assert.ok(page.indexOf('id="pair-qr"') > page.indexOf('id="grp-cast"'));
    assert.ok(page.indexOf('id="tvinfo"') > page.indexOf('id="grp-tvinfo"'));
    assert.strictEqual(page.indexOf('<h2 class="settings-section-title"'), -1);

    // No row outside a group, and the subtitle rows are together.
    var outside = page.replace(/<div class="settings-group[^>]*>[\s\S]*?\n        <\/div>/g, '');
    assert.strictEqual(outside.indexOf('settings-row'), -1);
    var subs = page.slice(page.indexOf('id="grp-subs"'), page.indexOf('data-toggle="grp-browse"'));
    assert.deepStrictEqual(subs.match(/data-action="setting-[a-z-]+"/g).map(function (a) { return a.slice(21, -1); }),
        ['subtitle-lang', 'subtitle-files', 'save-subs', 'subtitle-size', 'subtitle-font', 'subtitle-color', 'subtitle-weight', 'subtitle-position', 'subtitle-bg', 'subtitle-ass', 'subtitle-ass-hold']);
});

test('the offer to skip an intro is on unless switched off (issue #253)', function () {
    assert.strictEqual(loadSettings(null).get('skipChapters'), true);
    assert.strictEqual(loadSettings({ skipChapters: false }).get('skipChapters'), false);
    assert.strictEqual(loadSettings({ autoPlay: false }).get('skipChapters'), true);
});

test('the player names its keys unless switched off (issue #219)', function () {
    assert.strictEqual(loadSettings(null).get('keyHints'), true);
    assert.strictEqual(loadSettings({ keyHints: false }).get('keyHints'), false);
    // A stored blob from before the setting existed gets the default.
    assert.strictEqual(loadSettings({ autoPlay: false }).get('keyHints'), true);
});
