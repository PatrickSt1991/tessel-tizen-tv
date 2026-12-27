/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Two reads over the network took in whatever the server sent and cut it
 * to size afterwards: a playlist address that is really a film, or a
 * server that answers a request for a file's start with the whole file,
 * came into memory entire.  The same kind of read closed the app on a film
 * on a drive (issue #273).  Both now drop the request once it has plainly
 * run over.  The functions are taken out of their files and run against a
 * stand-in for XMLHttpRequest. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

function source(file, name) {
    var src = fs.readFileSync(path.join(__dirname, '../../tizen-app/js', file), 'utf8');
    var at = src.indexOf('    function ' + name + '(');
    assert.ok(at >= 0, name + ' in ' + file);
    var end = src.indexOf('\n    }\n', at);
    return src.slice(at, end + 7);
}

/* An answer of `sent` bytes in four parts; says its total when `total` is given. */
function makeXhr(sent, opts) {
    opts = opts || {};
    var made = [];
    function Xhr() { made.push(this); this.aborted = false; this.headers = {}; }
    Xhr.made = made;
    Xhr.prototype.open = function () {};
    Xhr.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
    Xhr.prototype.getResponseHeader = function () { return opts.contentRange || null; };
    Xhr.prototype.abort = function () { this.aborted = true; };
    Xhr.prototype.send = function () {
        var self = this, loaded = 0, step = Math.ceil(sent / 4);
        self.progressSeen = 0;
        function part() {
            if (self.aborted) return;
            loaded = Math.min(loaded + step, sent);
            self.progressSeen = loaded;
            if (self.onprogress) self.onprogress({ lengthComputable: !!opts.total, total: opts.total || 0, loaded: loaded });
            if (self.aborted) return;
            if (loaded < sent) { setImmediate(part); return; }
            self.status = opts.status || 200;
            self.response = new ArrayBuffer(Math.min(sent, 64 * 1024 * 1024));
            self.onload();
        }
        setImmediate(part);
    };
    return Xhr;
}
function run(file, name, Xhr, extra, args) {
    var sandbox = { XMLHttpRequest: Xhr, Uint8Array: Uint8Array, ArrayBuffer: ArrayBuffer, Math: Math, Error: Error,
                    String: String, parseInt: parseInt, setImmediate: setImmediate };
    Object.keys(extra || {}).forEach(function (k) { sandbox[k] = extra[k]; });
    vm.createContext(sandbox);
    vm.runInContext(source(file, name) + '\nthis.fn = ' + name + ';', sandbox);
    return new Promise(function (resolve) {
        sandbox.fn.apply(null, args.concat(function (err, bytes, total) { resolve({ err: err, bytes: bytes, total: total }); }));
    });
}
var MB = 1024 * 1024;

test('a playlist is read, and a long one is cut to the limit as before', async function () {
    var small = await run('app.js', 'fetchBytes', makeXhr(40 * 1024), { MAX_PLAYLIST_BYTES: 8 * MB }, ['http://tv.example/list.m3u']);
    assert.ifError(small.err);
    assert.strictEqual(small.bytes.length, 40 * 1024);
    var long = await run('app.js', 'fetchBytes', makeXhr(20 * MB), { MAX_PLAYLIST_BYTES: 8 * MB }, ['http://tv.example/list.m3u']);
    assert.ifError(long.err);
    assert.strictEqual(long.bytes.length, 8 * MB);
});

test('an address that is a film is dropped on its announced size, before it is taken in', async function () {
    var Xhr = makeXhr(3400 * MB, { total: 3400 * MB });
    var res = await run('app.js', 'fetchBytes', Xhr, { MAX_PLAYLIST_BYTES: 8 * MB }, ['http://tv.example/film.mkv']);
    assert.ok(/too large to be a playlist: 3400 MB/.test(res.err.message), res.err.message);
    assert.strictEqual(Xhr.made[0].aborted, true);
    assert.ok(Xhr.made[0].progressSeen <= 850 * MB, 'at the first event');
});

test('an endless stream with no size is dropped once it has run over', async function () {
    var Xhr = makeXhr(400 * MB);
    var res = await run('app.js', 'fetchBytes', Xhr, { MAX_PLAYLIST_BYTES: 8 * MB }, ['http://tv.example/live.ts']);
    assert.ok(/too large to be a playlist/.test(res.err.message));
    assert.strictEqual(Xhr.made[0].aborted, true);
});

test('the start of a file is read with one ranged request', async function () {
    var Xhr = makeXhr(2 * MB, { status: 206, total: 2 * MB, contentRange: 'bytes 0-2097151/734003200' });
    var res = await run('browser.js', 'readHeadHttp', Xhr, { HEAD_OVERRUN_BYTES: 32 * MB }, ['http://nas/log.txt', 2 * MB]);
    assert.ifError(res.err);
    assert.strictEqual(res.bytes.length, 2 * MB);
    assert.strictEqual(res.total, 734003200);
    assert.strictEqual(Xhr.made[0].headers.Range, 'bytes=0-2097151');
});

test('a server that ignores Range and sends a little more is still cut to size', async function () {
    var res = await run('browser.js', 'readHeadHttp', makeXhr(20 * MB, { total: 20 * MB }), { HEAD_OVERRUN_BYTES: 32 * MB }, ['http://nas/log.txt', 2 * MB]);
    assert.ifError(res.err);
    assert.strictEqual(res.bytes.length, 2 * MB);
});

test('one that sends a whole film is dropped, with or without a total', async function () {
    var withTotal = makeXhr(3400 * MB, { total: 3400 * MB });
    var a = await run('browser.js', 'readHeadHttp', withTotal, { HEAD_OVERRUN_BYTES: 32 * MB }, ['http://nas/film.mkv', 2 * MB]);
    assert.ok(/sent the whole file \(3400 MB\)/.test(a.err.message), a.err.message);
    assert.strictEqual(withTotal.made[0].aborted, true);

    var noTotal = makeXhr(400 * MB);
    var b = await run('browser.js', 'readHeadHttp', noTotal, { HEAD_OVERRUN_BYTES: 32 * MB }, ['http://nas/film.mkv', 2 * MB]);
    assert.ok(/sent the whole file/.test(b.err.message));
    assert.strictEqual(noTotal.made[0].aborted, true);
});
