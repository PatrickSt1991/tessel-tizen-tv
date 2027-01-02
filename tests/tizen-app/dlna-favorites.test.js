/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #219: a DLNA server or folder pinned to Favorites opens without a
 * search, and is found again when the server has moved to another address. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/dlna.js'), 'utf8');

var OLD = 'http://192.168.1.20:8895/ctl', NEW = 'http://192.168.1.77:8895/ctl';
var SERVIIO = { id: 'f1', kind: 'dlna', srv: 'uuid:serviio', srvName: 'Serviio', control: OLD, path: '0', name: 'Serviio' };
var MOVIES  = { id: 'f2', kind: 'dlna', srv: 'uuid:serviio', srvName: 'Serviio', control: OLD, path: 'R2', name: 'Movies' };

/* dlna.js against a fake service: `answer(method, url, body)` returns the
 * reply, or null for a request that fails.  Requests land in `calls`. */
function load(answer, favs) {
    var rows = [], calls = [], handlers = [], relocated = [], left = [], heads = {};
    var started = { n: 0 };
    function el() {
        var e = { dataset: {}, handlers: {}, classes: [],
                  classList: { add: function (c) { e.classes.push(c); } },
                  addEventListener: function (ev, fn) { e.handlers[ev] = fn; },
                  click: function () { e.handlers.click(); } };
        Object.defineProperty(e, 'innerHTML', {
            get: function () { return e._html || ''; },
            set: function (v) { e._html = v; if (v === '' && e === list) rows.length = 0; }
        });
        return e;
    }
    var list = el();
    list.appendChild = function (li) { rows.push(li); };
    function XHR() {}
    XHR.prototype.open = function (m, u) { this.m = m; this.u = u; };
    XHR.prototype.setRequestHeader = function () {};
    XHR.prototype.send = function (body) {
        var q = body ? JSON.parse(body) : null;
        calls.push(this.u.replace('http://svc', '') + (q ? ' ' + q.control + ' ' + q.id : ''));
        var res = answer(this.m, this.u, q);
        if (res === null) { this.onerror(); return; }
        this.responseText = JSON.stringify(res);
        this.onload();
    };
    var sandbox = {
        module: { exports: {} },
        XMLHttpRequest: XHR,
        I18n: I18n,
        SMB: { getBase: function () { return 'http://svc'; }, ensureService: function (cb) { started.n++; cb(null); } },
        Settings: { get: function () { return 'all'; } },
        FileTypes: { kind: function () { return 'video'; }, shown: function () { return true; }, icon: function (k) { return k === 'dir' ? '📁' : '🎬'; } },
        Favorites: {
            find: function (f) {
                return (favs || []).filter(function (x) { return x.srv === f.srv && x.path === f.path; })[0] || null;
            },
            relocate: function (srv, control) { relocated.push(srv + ' ' + control); }
        },
        UI: { showView: function () {}, focusInList: function () {}, toast: function () {} },
        Remote: {
            KEY: { BACK: 10009 },
            push: function (fn) { handlers.unshift(fn); return fn; },
            pop:  function (fn) { var i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); }
        },
        document: {
            createElement: function () { return el(); },
            getElementById: function (id) { return id === 'browse-list' ? list : (heads[id] = heads[id] || el()); }
        },
        window: {}
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC + '\nvar D_ = DLNA;', sandbox);
    return {
        D: sandbox.D_, calls: calls, relocated: relocated, left: left,
        started: started,
        rows:  function () { return rows.map(function (r) { return r.innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }); },
        row:   function (i) { return rows[i]; },
        path:  function () { return heads['browse-path'].textContent; },
        title: function () { return heads['browse-title'].textContent; },
        back:  function () { return handlers.length ? handlers[0](10009) : false; },
        leave: function () { left.push('back'); }
    };
}

var FOLDERS = {
    '0':  [{ id: 'R1', title: 'Music', isDir: true }, { id: 'R2', title: 'Movies', isDir: true }],
    'R2': [{ id: 'R2a', title: 'Sci Fi', isDir: true },
           { id: 'm1', title: 'Arrival', isDir: false, kind: 'video', url: 'http://192.168.1.20:8895/m1.mkv', duration: 6960 }],
    'R2a': []
};
function serviioAt(control) {
    return function (method, url, q) {
        if (/discover/.test(url)) return { ok: true, servers: [{ id: 'uuid:serviio', name: 'Serviio', control: control }] };
        if (q.control !== control) return { ok: false, error: 'connect ECONNREFUSED' };
        return { ok: true, entries: FOLDERS[q.id] };
    };
}

test('a pinned server opens from its saved address, without searching the network', function () {
    var t = load(serviioAt(OLD), [MOVIES]);
    t.D.openFolder(SERVIIO, t.leave);
    assert.deepStrictEqual(t.calls, ['/dlna/browse ' + OLD + ' 0']);
    assert.deepStrictEqual(t.rows(), ['📁 Music ♥', '📁 Movies ♥']);
    assert.deepStrictEqual([t.row(0).classes, t.row(1).classes], [[], ['is-fav']], 'the pinned folder shows its mark');
    assert.deepStrictEqual(JSON.parse(t.row(0).dataset.fav),
        // up: the folders above it, none at the top of the server (issue #293).
        { kind: 'dlna', srv: 'uuid:serviio', srvName: 'Serviio', control: OLD, path: 'R1', name: 'Music', up: [] });
    assert.strictEqual(t.path(), 'Serviio');
    // Back from its top goes where the caller said, not to a search.
    assert.strictEqual(t.back(), true);
    assert.deepStrictEqual(t.left, ['back']);
    assert.strictEqual(t.back(), false, 'the Back handler is gone');
});

test('a pinned folder is the top of what is shown, and the path names the way down from it', function () {
    var t = load(serviioAt(OLD));
    t.D.openFolder(MOVIES, t.leave);
    assert.deepStrictEqual(t.calls, ['/dlna/browse ' + OLD + ' R2']);
    assert.deepStrictEqual([t.title(), t.path()], ['Movies', 'Serviio / Movies']);
    assert.deepStrictEqual(t.rows(), ['📁 Sci Fi ♥', '🎬 Arrival 1:56:00']);
    assert.strictEqual(t.row(1).dataset.fav, undefined, 'a file is not something to pin');
    t.row(0).click();
    assert.strictEqual(t.path(), 'Serviio / Movies / Sci Fi');
    t.back();
    assert.strictEqual(t.path(), 'Serviio / Movies');
    assert.deepStrictEqual(t.left, []);
    t.back();
    assert.deepStrictEqual(t.left, ['back'], 'Back from the pinned folder leaves, it does not climb to the server');
});

test('a server that moved to another address is searched for once and its favorites updated', function () {
    var t = load(serviioAt(NEW));
    t.D.openFolder(MOVIES, t.leave);
    assert.deepStrictEqual(t.calls, ['/dlna/browse ' + OLD + ' R2', '/dlna/discover', '/dlna/browse ' + NEW + ' R2']);
    assert.deepStrictEqual(t.relocated, ['uuid:serviio ' + NEW]);
    assert.deepStrictEqual(t.rows(), ['📁 Sci Fi ♥', '🎬 Arrival 1:56:00']);
    // What is pinned from here on carries the new address.
    assert.strictEqual(JSON.parse(t.row(0).dataset.fav).control, NEW);
    assert.deepStrictEqual(Array.from(t.D.found(), function (s) { return s.control; }), [NEW], 'the Servers list gets what the search found');
});

test('a server that is not on the network says so and offers another try', function () {
    var up = false;
    var t = load(function (method, url, q) {
        if (/discover/.test(url)) return { ok: true, servers: up ? [{ id: 'uuid:serviio', name: 'Serviio', control: OLD }] : [] };
        return up ? { ok: true, entries: FOLDERS[q.id] } : { ok: false, error: 'connect EHOSTUNREACH' };
    });
    t.D.openFolder(SERVIIO, t.leave);
    assert.deepStrictEqual(t.rows(), ['! connect EHOSTUNREACH', '↻ Search again']);
    assert.deepStrictEqual(t.relocated, []);
    up = true;
    t.row(1).click();
    assert.deepStrictEqual(t.rows(), ['📁 Music ♥', '📁 Movies ♥']);
    t.back();
    assert.deepStrictEqual(t.left, ['back']);
});

test('a server without an id of its own is found again by its name, when only one has it', function () {
    var byName = { id: 'f3', kind: 'dlna', srv: OLD, srvName: 'Serviio', control: OLD, path: '0', name: 'Serviio' };
    function at(servers) {
        return function (method, url, q) {
            if (/discover/.test(url)) return { ok: true, servers: servers };
            return q.control === NEW ? { ok: true, entries: FOLDERS[q.id] } : { ok: false, error: 'timeout' };
        };
    }
    var t = load(at([{ id: NEW, name: 'Serviio', control: NEW }, { id: 'uuid:mini', name: 'mini', control: 'http://192.168.1.10:8200/ctl' }]));
    t.D.openFolder(byName, t.leave);
    assert.deepStrictEqual(t.rows(), ['📁 Music ♥', '📁 Movies ♥']);
    // Two servers by that name: no telling which one was pinned.
    t = load(at([{ id: NEW, name: 'Serviio', control: NEW }, { id: 'x', name: 'Serviio', control: 'http://192.168.1.78:8895/ctl' }]));
    t.D.openFolder(byName, t.leave);
    assert.deepStrictEqual(t.rows(), ['! timeout', '↻ Search again']);
});

test('servers found by a search can be pinned from the list of servers', function () {
    var t = load(function (method, url, q) {
        if (/discover/.test(url)) return { ok: true, servers: [{ id: 'uuid:serviio', name: 'Serviio', control: OLD },
                                                              { id: 'uuid:mini', name: 'mini', control: 'http://192.168.1.10:8200/ctl' }] };
        return { ok: true, entries: [] };
    }, [SERVIIO]);
    t.D.openBrowser(t.leave);
    assert.deepStrictEqual(t.rows(), ['📁 Serviio ♥', '📁 mini ♥', '↻ Search again']);
    assert.deepStrictEqual([t.row(0).classes, t.row(1).classes], [['is-fav'], []]);
    assert.deepStrictEqual(JSON.parse(t.row(1).dataset.fav),
        { kind: 'dlna', srv: 'uuid:mini', srvName: 'mini', control: 'http://192.168.1.10:8200/ctl', path: '0', name: 'mini' });
});

/* The TV can stop the background service while the app is off screen (the
 * Home button, another app).  The next folder then gets no answer at all. */
test('a folder the service does not answer for starts the service again and asks once more', function () {
    var down = true;
    var t = load(function (method, url, q) {
        if (down) { down = false; return null; }
        return serviioAt(OLD)(method, url, q);
    });
    t.D.openFolder(MOVIES, t.leave);
    assert.deepStrictEqual(t.calls, ['/dlna/browse ' + OLD + ' R2', '/dlna/browse ' + OLD + ' R2']);
    assert.strictEqual(t.started.n, 2, 'once to open, once more when nothing answered');
    assert.deepStrictEqual(t.rows(), ['📁 Sci Fi ♥', '🎬 Arrival 1:56:00']);
    assert.strictEqual(t.path(), 'Serviio / Movies');
    assert.deepStrictEqual(t.relocated, [], 'the server did not move, so no search of the network');
});

test('a service that stays silent is asked twice, not for ever', function () {
    var t = load(function () { return null; });
    t.D.openFolder(MOVIES, t.leave);
    assert.deepStrictEqual(t.calls, ['/dlna/browse ' + OLD + ' R2', '/dlna/browse ' + OLD + ' R2', '/dlna/discover']);
    assert.deepStrictEqual(t.rows(), ['! service unreachable', '↻ Search again']);
});
