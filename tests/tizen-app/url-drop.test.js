/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* "Get URL from device" (issue #256).  The phone page can no longer post to
 * ntfy.sh, so it sends the address to a relay of our own and the TV asks
 * there first.  ntfy.sh is still asked when the relay has nothing: that is
 * where an address sent by hand ends up.
 *
 * The network is a table here: what each address answers. */

var assert = require('assert');
var test   = require('node:test');

var RELAY = 'https://tessel-send.patrick-stel.workers.dev/vlctv-abc123defg/json?poll=1';
var NTFY  = 'https://ntfy.sh/vlctv-abc123defg/json?poll=1';

var net, asked;
global.XMLHttpRequest = function () {
    var x = this;
    x.open = function (method, url) { x.url = url; };
    x.send = function () {
        asked.push(x.url);
        var a = net[x.url];
        setImmediate(function () {
            if (!a) { x.onerror(); return; }
            x.readyState = 4; x.status = a.status; x.responseText = a.body || '';
            x.onreadystatechange();
        });
    };
};
global.Settings = { get: function () { return 'abc123defg'; }, set: function () {} };
var UrlDrop = require('../../tizen-app/js/url-drop.js');

function msg(url) { return JSON.stringify({ event: 'message', message: url }) + '\n'; }
function latest(table) {
    net = table; asked = [];
    return new Promise(function (resolve) {
        UrlDrop.fetchLatest(function (err, url) { resolve({ err: err, url: url }); });
    });
}

test('the address is read from the relay, and ntfy.sh is not asked', async function () {
    var r = await latest({ [RELAY]: { status: 200, body: msg('https://example.com/a.mkv') } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.url, 'https://example.com/a.mkv');
    assert.deepStrictEqual(asked, [RELAY]);
});

test('nothing on the relay: an address sent to ntfy.sh by hand is still found', async function () {
    var r = await latest({ [RELAY]: { status: 200, body: '' }, [NTFY]: { status: 200, body: msg('rtsp://cam.local/1') } });
    assert.strictEqual(r.url, 'rtsp://cam.local/1');
    assert.deepStrictEqual(asked, [RELAY, NTFY]);
});

test('the relay down: ntfy.sh alone still works', async function () {
    var r = await latest({ [NTFY]: { status: 200, body: msg('https://example.com/b.mp4') } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.url, 'https://example.com/b.mp4');
    r = await latest({ [RELAY]: { status: 503 }, [NTFY]: { status: 200, body: '' } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.url, null, 'nothing waiting, not an error');
});

test('ntfy.sh down and nothing on the relay is "nothing waiting"', async function () {
    var r = await latest({ [RELAY]: { status: 200, body: '' } });
    assert.strictEqual(r.err, null);
    assert.strictEqual(r.url, null);
});

test('only both down is the service down', async function () {
    var r = await latest({});
    assert.ok(r.err);
});

test('the Network access check is asked about the relay', function () {
    assert.strictEqual(UrlDrop.service(), 'https://tessel-send.patrick-stel.workers.dev');
});
