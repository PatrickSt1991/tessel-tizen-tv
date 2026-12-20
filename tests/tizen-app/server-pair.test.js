/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Pairing a transcode server by code.  The server's announcement used to be
 * on ntfy.sh alone, which has said more of its anonymous use may be closed.
 * A server now also tells the relay of our own, and the TV asks there first;
 * ntfy.sh second, where a server of before announces itself.
 *
 * The network is a table here: what each address answers. */

var assert = require('assert');
var test   = require('node:test');

var RELAY = 'https://tessel-send.patrick-stel.workers.dev/vlctv-abc123defg-srv/json?poll=1';
var NTFY  = 'https://ntfy.sh/vlctv-abc123defg-srv/json?poll=1';

var net, asked, stored = {};
global.XMLHttpRequest = function () {
    var x = this;
    x.open = function (method, url) { x.url = url; };
    x.setRequestHeader = function () {};
    x.send = function () {
        asked.push(x.url);
        var a = net[x.url];
        setImmediate(function () {
            if (!a) { if (x.onerror) x.onerror(); return; }
            x.readyState = 4; x.status = a.status; x.responseText = a.body || '';
            if (x.onreadystatechange) x.onreadystatechange();
            if (x.onload) x.onload();
        });
    };
};
global.localStorage = {
    getItem:    function (k) { return k in stored ? stored[k] : null; },
    setItem:    function (k, v) { stored[k] = String(v); },
    removeItem: function (k) { delete stored[k]; }
};
global.I18n = { t: function (k) { return k; } };
global.document = { readyState: 'complete', getElementById: function () { return null; }, addEventListener: function () {} };
global.UrlDrop = { code: function () { return 'abc123defg'; } };
var Server = require('../../tizen-app/js/server.js');

function line(ann) { return JSON.stringify({ event: 'message', message: JSON.stringify(ann) }) + '\n'; }
function box(url) { return { type: 'vlc-tv-transcode-server', url: url, token: 'c0ffee', name: 'nas' }; }
function pair(table) {
    net = table; asked = []; stored = {};
    return new Promise(function (resolve) {
        Server.pair(function (err, ann) { resolve({ err: err, ann: ann, asked: asked.slice(0, 2) }); });
    });
}

test('the announcement is read from the relay, and ntfy.sh is not asked', async function () {
    var r = await pair({ [RELAY]: { status: 200, body: line(box('http://192.168.1.50:8200')) } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.ann.url, 'http://192.168.1.50:8200');
    assert.strictEqual(asked[0], RELAY);
    assert.ok(asked.indexOf(NTFY) < 0);
    assert.strictEqual(JSON.parse(stored.vlctv_server_v1).url, 'http://192.168.1.50:8200');
});

test('a server of before only tells ntfy.sh: it is still found', async function () {
    var r = await pair({ [RELAY]: { status: 200, body: '' }, [NTFY]: { status: 200, body: line(box('http://10.0.0.7:8200')) } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.ann.url, 'http://10.0.0.7:8200');
    assert.deepStrictEqual(r.asked, [RELAY, NTFY]);
});

test('either one away is not pairing broken', async function () {
    var r = await pair({ [NTFY]: { status: 200, body: line(box('http://10.0.0.7:8200')) } });
    assert.strictEqual(r.ann.url, 'http://10.0.0.7:8200');
    r = await pair({ [RELAY]: { status: 200, body: '' } });
    assert.strictEqual(r.err.message, 'srv.err.noAnnounce', 'ntfy.sh away and nothing on the relay: no server found');
});

test('both away is an error of the network, not "no server found"', async function () {
    var r = await pair({});
    assert.ok(r.err);
    assert.notStrictEqual(r.err.message, 'srv.err.noAnnounce');
});
