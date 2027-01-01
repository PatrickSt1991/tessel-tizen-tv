/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: the TMDB and OpenSubtitles keys typed on a phone or PC.  The
 * service serves a page on the home network while the app asks for it; a
 * key is taken only with the code on the TV and handed to the app once. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
var SRC = fs.readFileSync(path.join(APP, 'service/service.js'), 'utf8');
var KEY = '0123456789abcdef0123456789abcdef';

function load(opts) {
    opts = opts || {};
    var servers = [], timers = [];
    var fakeHttp = { createServer: function (fn) {
        var s = { fn: fn, port: 0, host: '', closed: false,
                  listen: function (p, h, cb) { s.port = p; s.host = h; if (typeof cb === 'function') cb(); },
                  on: function () {}, close: function () { s.closed = true; } };
        servers.push(s);
        return s;
    } };
    var fakeOs = { networkInterfaces: function () {
        return opts.noLan ? { lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }
                          : { eth0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }] };
    } };
    var sandbox = {
        module: { exports: {} },
        Buffer: Buffer, console: { log: function () {} },
        setTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
        clearTimeout: function (id) { if (timers[id - 1]) timers[id - 1].fn = null; },
        process: { on: function () {} },
        require: function (name) { return name === 'http' ? fakeHttp : name === 'os' ? fakeOs : require(name); }
    };
    vm.runInNewContext(SRC, sandbox);
    return { servers: servers, timers: timers, main: servers[0].fn,
             page: function () { return servers[servers.length - 1]; } };
}

function call(handler, method, url, body, from) {
    var out = { code: 0, body: '', headers: {} };
    var listeners = {};
    var req = { method: method, url: url, headers: {}, socket: { remoteAddress: from || '127.0.0.1' },
                on: function (ev, fn) { listeners[ev] = fn; } };
    var res = { writeHead: function (code, h) { out.code = code; out.headers = h || {}; }, end: function (b) { out.body = String(b || ''); } };
    handler(req, res);
    if (body !== undefined && listeners.data) { listeners.data(typeof body === 'string' ? body : JSON.stringify(body)); listeners.end(); }
    return out;
}
function open(s, code, texts) {
    var r = call(s.main, 'POST', '/keys/open', { code: code || '123456', texts: texts });
    assert.strictEqual(r.code, 200, r.body);
    return JSON.parse(r.body);
}
function poll(s) { return JSON.parse(call(s.main, 'GET', '/keys/poll').body); }
function send(s, form, from) { return call(s.page().fn, 'POST', '/send', form, from || '192.168.1.44'); }

test('the page opens on its own port only when the app asks, and says where it is', function () {
    var s = load();
    assert.strictEqual(s.servers.length, 1, 'no listener before it is asked for');
    assert.strictEqual(poll(s).open, false);
    var r = open(s);
    assert.strictEqual(r.url, 'http://192.168.1.20:8129/');
    assert.strictEqual(s.page().port, 8129);
    assert.strictEqual(poll(s).open, true);
    // Asked again: the same listener, with the new code.
    open(s, '654321');
    assert.strictEqual(s.servers.length, 2);
    assert.strictEqual(send(s, 'code=123456&tmdb=' + KEY).code, 403);
    assert.strictEqual(send(s, 'code=654321&tmdb=' + KEY).code, 200);
});

test('the app\'s port does not serve the page, and the page\'s port none of the app\'s', function () {
    var s = load();
    open(s);
    assert.strictEqual(call(s.main, 'POST', '/send', 'code=123456&tmdb=' + KEY).code, 404);
    assert.strictEqual(call(s.page().fn, 'POST', '/keys/open', { code: '111111' }, '192.168.1.44').code, 404);
    assert.strictEqual(call(s.page().fn, 'GET', '/keys/poll', undefined, '192.168.1.44').code, 404);
    assert.strictEqual(call(s.page().fn, 'GET', '/smb/debug/logs', undefined, '192.168.1.44').code, 404);
    // And the app's side of it answers this TV alone, like the rest of that port.
    assert.strictEqual(call(s.main, 'GET', '/keys/poll', undefined, '192.168.1.44').code, 403);
    assert.strictEqual(call(s.main, 'POST', '/keys/open', { code: '111111' }, '192.168.1.44').code, 403);
});

test('a key sent with the code is handed to the app once, spaces taken out', function () {
    var s = load();
    open(s);
    var page = call(s.page().fn, 'GET', '/?c=123456', undefined, '192.168.1.44');
    assert.strictEqual(page.code, 200);
    assert.ok(/text\/html/.test(page.headers['Content-Type']));
    assert.ok(/name="code" value="123456"/.test(page.body), 'the code from the QR code is filled in');
    assert.ok(/name="tmdb"/.test(page.body) && /name="osub"/.test(page.body));
    assert.strictEqual(page.headers['Access-Control-Allow-Origin'], undefined, 'no other site reads this page');

    var r = send(s, 'code=123+456&tmdb=' + KEY.slice(0, 16) + '+' + KEY.slice(16) + '%0A&osub=');
    assert.strictEqual(r.code, 200);
    assert.ok(!/<form/.test(r.body));
    var got = poll(s);
    assert.strictEqual(got.keys.tmdb, KEY);
    assert.strictEqual(got.keys.osub, '');
    assert.strictEqual(poll(s).keys, null, 'handed out once');
});

test('without the code nothing is taken, and five wrong codes close the page', function () {
    var s = load();
    open(s);
    assert.strictEqual(send(s, 'tmdb=' + KEY).code, 403);
    assert.strictEqual(send(s, 'code=000000&tmdb=' + KEY).code, 403);
    assert.strictEqual(poll(s).keys, null);
    assert.strictEqual(send(s, 'code=123456').code, 400, 'two empty fields are nothing to send');
    for (var i = 0; i < 3; i++) send(s, 'code=99999' + i + '&tmdb=' + KEY);
    var p = poll(s);
    assert.strictEqual(p.open, false);
    assert.strictEqual(p.ended, 'wrong');
    assert.strictEqual(s.page().closed, true);
    // The right code comes too late.
    assert.strictEqual(send(s, 'code=123456&tmdb=' + KEY).code, 410);
    assert.strictEqual(poll(s).keys, null);
});

test('the page closes by itself after ten minutes, and when the app says so', function () {
    var s = load();
    open(s);
    var t = s.timers.filter(function (x) { return x.fn && x.ms === 600000; });
    assert.strictEqual(t.length, 1);
    t[0].fn();
    assert.deepStrictEqual([poll(s).open, poll(s).ended], [false, 'time']);
    assert.strictEqual(s.page().closed, true);

    var again = load();
    open(again);
    send(again, 'code=123456&tmdb=' + KEY);
    assert.strictEqual(call(again.main, 'POST', '/keys/close', {}).code, 200);
    var p = poll(again);
    assert.strictEqual(p.open, false);
    assert.strictEqual(p.keys, null, 'what was not fetched is dropped with it');
});

test('only a sender in the home network is answered', function () {
    var s = load();
    open(s);
    assert.strictEqual(call(s.page().fn, 'GET', '/', undefined, '203.0.113.9').code, 403);
    assert.strictEqual(send(s, 'code=123456&tmdb=' + KEY, '203.0.113.9').code, 403);
    assert.strictEqual(poll(s).keys, null);
    ['10.0.0.7', '172.20.1.1', '192.168.178.30', '::ffff:192.168.1.44'].forEach(function (a) {
        assert.strictEqual(call(s.page().fn, 'GET', '/', undefined, a).code, 200, a);
    });
    assert.strictEqual(call(s.page().fn, 'GET', '/', undefined, '172.32.0.1').code, 403);
});

test('the page speaks the app\'s language, and what the app sent cannot break out of it', function () {
    var s = load();
    open(s, '123456', { title: 'Tessel: API-Schlüssel <b>eingeben</b>', send: 'An den TV "senden"' });
    var page = call(s.page().fn, 'GET', '/', undefined, '192.168.1.44').body;
    assert.ok(page.indexOf('API-Schlüssel &lt;b&gt;eingeben&lt;/b&gt;') > 0);
    assert.ok(page.indexOf('An den TV &quot;senden&quot;') > 0);
    assert.ok(page.indexOf('Code shown on the TV') > 0, 'a text that was not sent stays English');
    // A code that is no code is not echoed into the page.
    assert.ok(call(s.page().fn, 'GET', '/?c=%22%3E%3Cscript%3E', undefined, '192.168.1.44').body.indexOf('<script>') < 0);
});

test('a key never reaches the service log, and a TV without a LAN address says so', function () {
    var s = load();
    open(s);
    send(s, 'code=123456&tmdb=' + KEY + '&osub=SECRETOSUBKEY');
    var logs = JSON.parse(call(s.main, 'GET', '/smb/debug/logs').body).logs.join('\n');
    assert.ok(/KEYS_RECEIVED tmdb osub/.test(logs), logs);
    assert.ok(logs.indexOf(KEY) < 0 && logs.indexOf('SECRETOSUBKEY') < 0);

    var alone = load({ noLan: true });
    var r = call(alone.main, 'POST', '/keys/open', { code: '123456' });
    assert.strictEqual(r.code, 503);
    assert.strictEqual(alone.servers.length, 1);
    assert.strictEqual(call(s.main, 'POST', '/keys/open', { code: '12345' }).code, 400);
});
