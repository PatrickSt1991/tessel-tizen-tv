/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #219: a DLNA folder shows what was watched and what was started,
 * as a USB or SMB folder does, and ← on such a row can forget it. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');
var WatchHistory = require('../../tizen-app/js/watch-history.js');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/dlna.js'), 'utf8');

var CONTROL = 'http://192.168.1.20:8895/ctl';
var SERVIIO = { id: 'f1', kind: 'dlna', srv: 'uuid:serviio', srvName: 'Serviio', control: CONTROL, path: 'R2', name: 'Movies' };
var URL_OF  = { seen: 'http://192.168.1.20:8895/seen.mkv', half: 'http://192.168.1.20:8895/half.mkv',
                fresh: 'http://192.168.1.20:8895/fresh.mkv' };
var MOVIES = [
    { id: 'd1', title: 'Sci Fi', isDir: true },
    { id: 'm1', title: 'Arrival', isDir: false, kind: 'video', url: URL_OF.seen,  duration: 6960 },
    { id: 'm2', title: 'Dune',    isDir: false, kind: 'video', url: URL_OF.half,  duration: 9300 },
    { id: 'm3', title: 'Solaris', isDir: false, kind: 'video', url: URL_OF.fresh, duration: 9960 }
];

function memory() {
    var s = {};
    return { getItem: function (k) { return k in s ? s[k] : null; }, setItem: function (k, v) { s[k] = String(v); } };
}

/* dlna.js showing MOVIES, with `history` (or none) as the app's WatchHistory. */
function open(history) {
    var rows = [], heads = {}, browses = 0;
    function el() {
        var e = { dataset: {}, classes: [],
                  classList: { add: function (c) { e.classes.push(c); } },
                  addEventListener: function () {} };
        Object.defineProperty(e, 'innerHTML', {
            get: function () { return e._html || ''; },
            set: function (v) { e._html = v; if (v === '' && e === list) rows.length = 0; }
        });
        return e;
    }
    var list = el();
    list.appendChild = function (li) { rows.push(li); };
    function XHR() {}
    XHR.prototype.open = function () {};
    XHR.prototype.setRequestHeader = function () {};
    XHR.prototype.send = function () {
        browses++;
        this.responseText = JSON.stringify({ ok: true, entries: MOVIES });
        this.onload();
    };
    var sandbox = {
        XMLHttpRequest: XHR,
        I18n: I18n,
        SMB: { getBase: function () { return 'http://svc'; }, ensureService: function (cb) { cb(null); } },
        Settings: { get: function () { return 'all'; } },
        FileTypes: { kind: function () { return 'video'; }, shown: function () { return true; },
                     icon: function (k) { return k === 'dir' ? '📁' : '🎬'; } },
        Favorites: { find: function () { return null; } },
        UI: { showView: function () {}, focusInList: function () {}, toast: function () {} },
        Remote: { KEY: { BACK: 10009 }, push: function (fn) { return fn; }, pop: function () {} },
        document: {
            createElement: function () { return el(); },
            getElementById: function (id) { return id === 'browse-list' ? list : (heads[id] = heads[id] || el()); }
        },
        window: {}
    };
    if (history) sandbox.WatchHistory = history;
    vm.createContext(sandbox);
    vm.runInContext(SRC + '\nvar D_ = DLNA;', sandbox);
    sandbox.D_.openFolder(SERVIIO, function () {});
    return {
        D: sandbox.D_,
        browses: function () { return browses; },
        row: function (title) {
            return rows.filter(function (r) { return r.innerHTML.indexOf('>' + title) >= 0; })[0];
        }
    };
}

function someHistory() {
    var h = WatchHistory.create(memory(), function () { return 1700000000000; });
    h.markWatched(URL_OF.seen);
    h.saveResumePos(URL_OF.half, 3100000, 9300000);
    return h;
}

test('a watched file has a check and is dimmed, a started one has a bar', function () {
    var t = open(someHistory());
    var seen = t.row('Arrival'), half = t.row('Dune'), fresh = t.row('Solaris');
    assert.match(seen.innerHTML, /<span class="icon" title="[^"]+">✓<\/span>/);
    assert.deepStrictEqual(seen.classes, ['watched-item']);
    assert.doesNotMatch(seen.innerHTML, /class="progress"/);
    assert.match(half.innerHTML, /<span class="icon">🎬<\/span>/);
    assert.match(half.innerHTML, /<span class="progress"><i style="width:33%"><\/i><\/span>/);
    assert.deepStrictEqual(half.classes, []);
    assert.doesNotMatch(fresh.innerHTML, /✓|class="progress"/);
    assert.deepStrictEqual(fresh.classes, []);
});

test('only a row with history is one ← can forget, and it names the file to forget', function () {
    var t = open(someHistory());
    assert.deepStrictEqual(JSON.parse(JSON.stringify(t.row('Arrival').dataset)),
        { dir: '0', seen: '1', history: 'dlna', name: 'Arrival', uri: URL_OF.seen });
    assert.strictEqual(t.row('Dune').dataset.history, 'dlna');
    assert.strictEqual(t.row('Solaris').dataset.history, undefined);
    assert.strictEqual(t.row('Sci Fi').dataset.history, undefined, 'a folder has no history of its own');
});

test('after its history is forgotten, redraw shows the file as new', function () {
    var h = someHistory(), t = open(h);
    h.forget([URL_OF.seen]);
    t.D.redraw('Arrival');
    assert.strictEqual(t.browses(), 2);
    assert.doesNotMatch(t.row('Arrival').innerHTML, /✓/);
    assert.strictEqual(t.row('Arrival').dataset.history, undefined);
    assert.strictEqual(t.row('Dune').dataset.history, 'dlna', 'the other file keeps its own');
});

test('only a file that is not finished is one → can mark watched, and it names the file to mark', function () {
    var t = open(someHistory());
    assert.strictEqual(t.row('Arrival').dataset.unfinished, undefined, 'a watched file is finished already');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(t.row('Dune').dataset)),
        { dir: '0', seen: '1', history: 'dlna', name: 'Dune', unfinished: 'dlna', uri: URL_OF.half });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(t.row('Solaris').dataset)),
        { dir: '0', unfinished: 'dlna', name: 'Solaris', uri: URL_OF.fresh });
    assert.strictEqual(t.row('Sci Fi').dataset.unfinished, undefined, 'a folder is not marked');
});

test('after it is marked watched, redraw shows the file with a check', function () {
    var h = someHistory(), t = open(h);
    h.markWatched(URL_OF.half);
    t.D.redraw('Dune');
    assert.strictEqual(t.browses(), 2);
    assert.match(t.row('Dune').innerHTML, /✓/);
    assert.doesNotMatch(t.row('Dune').innerHTML, /class="progress"/);
    assert.deepStrictEqual(t.row('Dune').classes, ['watched-item']);
    assert.strictEqual(t.row('Dune').dataset.unfinished, undefined);
    assert.strictEqual(t.row('Dune').dataset.history, 'dlna', '← can forget it again');
    assert.strictEqual(t.row('Solaris').dataset.unfinished, 'dlna', 'the other file keeps its own');
});

test('without WatchHistory the folder is listed as before', function () {
    var t = open(null);
    assert.match(t.row('Arrival').innerHTML, /<span class="icon">🎬<\/span><span class="name">Arrival<\/span>/);
    assert.strictEqual(t.row('Arrival').dataset.history, undefined);
    assert.strictEqual(t.row('Arrival').dataset.unfinished, undefined);
});
