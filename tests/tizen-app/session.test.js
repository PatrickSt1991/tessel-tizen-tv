/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #219: the TV closes the app while another app is on screen, and
 * coming back starts it from scratch.  It then opens where it was. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');
var Session = require('../../tizen-app/js/session.js');

var JS = path.join(__dirname, '../../tizen-app/js');
var HOUR = 60 * 60 * 1000;

function storage() {
    var s = {};
    return {
        getItem:    function (k) { return k in s ? s[k] : null; },
        setItem:    function (k, v) { s[k] = String(v); },
        removeItem: function (k) { delete s[k]; },
        has:        function (k) { return k in s; }
    };
}

test('the folder the app was hidden in is handed back at the next start, once', function () {
    var st = storage();
    var before = Session.create(st);
    before.at({ kind: 'smb', srv: '', path: '/Shows/Foo' });
    before.save(1000);

    var after = Session.create(st);
    assert.deepStrictEqual(after.take(1000 + HOUR), { kind: 'smb', srv: '', path: '/Shows/Foo' });
    assert.strictEqual(after.take(1000 + HOUR), null, 'a second start is a fresh one');
    assert.strictEqual(st.has(Session.KEY), false);
});

test('an app that came back on screen was not closed: nothing to restore', function () {
    var st = storage();
    var s = Session.create(st);
    s.at({ kind: 'favorites' });
    s.save(1000);
    s.clear();
    assert.strictEqual(Session.create(st).take(2000), null);
});

test('closing the app is a goodbye, also when the TV hides it right after', function () {
    var st = storage();
    var s = Session.create(st);
    s.at({ kind: 'usb', path: '/opt/media/USBDriveA1/Films' });
    s.end();
    s.save(1000);   // the visibilitychange that follows exit()
    assert.strictEqual(Session.create(st).take(2000), null);
});

test('after hours away the start screen is due, not the old folder', function () {
    var st = storage();
    var s = Session.create(st);
    s.at({ kind: 'recent' });
    s.save(1000);
    assert.strictEqual(Session.create(st).take(1000 + Session.MAX_AGE_MS + 1), null);
    s.save(1000);
    assert.deepStrictEqual(Session.create(st).take(1000 + Session.MAX_AGE_MS), { kind: 'recent' });
    // A clock set back in between is no reason to trust the entry.
    s.save(5000);
    assert.strictEqual(Session.create(st).take(1000), null);
});

test('a DLNA folder keeps the folders above it, for Back', function () {
    var st = storage();
    var s = Session.create(st);
    var place = { kind: 'dlna', srv: 'uuid:1', srvName: 'Serviio', control: 'http://10.0.0.2:8895/c', path: '42',
                  name: 'Movies', above: [{ id: '0', title: 'Serviio' }, { id: '7', title: 'Video' }] };
    s.at(place);
    s.save(1);
    assert.deepStrictEqual(Session.create(st).take(2), place);
});

test('nothing reported, a place of no known kind, or damaged storage: no restore', function () {
    var st = storage();
    var s = Session.create(st);
    s.save(1);
    assert.strictEqual(st.has(Session.KEY), false);
    s.at({ kind: 'player' });
    assert.strictEqual(s.here(), null);
    s.at({ kind: 'dlna', path: '42' });   // no address to read it from
    assert.strictEqual(s.here(), null);
    st.setItem(Session.KEY, '{not json');
    assert.strictEqual(Session.create(st).take(2), null);
    st.setItem(Session.KEY, JSON.stringify({ ts: 1, place: { kind: 'usb' } }));
    assert.strictEqual(Session.create(st).take(2), null);
    assert.strictEqual(Session.create(null).take(2), null);
});

test('the app stores the place when hidden, drops it when shown or closed, and reopens it at start', function () {
    var app = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');
    var vis = app.slice(app.indexOf('function onVisibilityChange('), app.indexOf('function playUri('));
    var save = vis.indexOf("Session.save(Date.now())");
    assert.ok(save > 0, 'saved on hidden');
    assert.ok(save < vis.indexOf('!state.playingUri) return;'), 'on every screen, not only while playing');
    assert.ok(/'visible'\) Session\.clear\(\)/.test(vis), 'dropped when shown again');
    var exit = app.slice(app.indexOf('function exitApp('));
    assert.ok(exit.indexOf('Session.end()') > 0 && exit.indexOf('Session.end()') < exit.indexOf('.exit()'), 'ended before exit()');
    assert.ok(/var left = Session\.take\(Date\.now\(\)\);\s*if \(!left \|\| !reopenPlace\(left\)\) openStartScreen\(\);/.test(app));
});

test('every folder browser reports where it is, and the page loads the module before the app', function () {
    [['app.js', "kind: 'usb'"], ['smb.js', "kind: 'smb'"], ['webdav.js', "kind: 'webdav'"], ['dlna.js', 'Session.at(place)']]
        .forEach(function (f) {
            var src = fs.readFileSync(path.join(JS, f[0]), 'utf8');
            assert.ok(src.indexOf('Session.at(') > 0 && src.indexOf(f[1]) > 0, f[0] + ' reports its folder');
        });
    var html = fs.readFileSync(path.join(JS, '../index.html'), 'utf8');
    assert.ok(html.indexOf('js/session.js') > 0 && html.indexOf('js/session.js') < html.indexOf('js/app.js'));
});
