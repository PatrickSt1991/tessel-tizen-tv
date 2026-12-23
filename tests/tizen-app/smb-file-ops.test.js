/* SPDX-License-Identifier: GPL-3.0-or-later
 * Rename and delete on an SMB share (Settings → Manage files on shares): the service side. */
'use strict';
var assert = require('assert');
var test   = require('node:test');
var path   = require('path');
var fs0    = require('fs');
var vm     = require('vm');
// Loaded in a sandbox with a fake http, as service-peer-guard.test.js does,
// so no real server or timer keeps the test process alive.
var svc = (function () {
    var fakeHttp = { createServer: function () { return { listen: function () {}, on: function () {} }; } };
    var sandbox = {
        module: { exports: {} }, Buffer: Buffer, console: console,
        setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
        setInterval: function () { return 0; }, clearInterval: function () {},
        process: { on: function () {} },
        require: function (name) { return name === 'http' ? fakeHttp : require(name); }
    };
    vm.runInNewContext(fs0.readFileSync(path.join(__dirname, '../../tizen-app/service/service.js'), 'utf8'), sandbox);
    return sandbox.module.exports;
})();

/* A fake share: paths -> {dir, link}.  A path through a link resolves to
 * its target, as a Windows server follows a junction.  open with
 * OPT_DELETE_ON_CLOSE marks the handle; close removes it, unless a folder
 * still has children or the entry is in `locked`.  Opened without
 * FILE_OPEN_REPARSE_POINT a link is followed: deleting it deletes the
 * target.  Open answers FileAttributes (0x10 folder, 0x400 link). */
function fakeShare(entries, locked, links) {
    var fs = {}, handles = {}, n = 0, log = [];
    links = links || {};
    entries.forEach(function (e) { fs[e.replace(/\/$/, '')] = { dir: /\/$/.test(e) }; });
    Object.keys(links).forEach(function (l) { fs[l] = { dir: true, link: links[l] }; });
    function resolve(p, keepLink) {
        for (var l in links) {
            if (p === l && !keepLink) return links[l];
            if (p.indexOf(l + '/') === 0) return links[l] + p.slice(l.length);
        }
        return p;
    }
    function children(p) {
        return Object.keys(fs).filter(function (k) { return k.indexOf(p + '/') === 0 && k.slice(p.length + 1).indexOf('/') < 0; });
    }
    return {
        fs: fs, log: log,
        open: function (p, isDir, cb, access, disp, opts) {
            var real = resolve(p, !!(opts & 0x00200000)), f = fs[real];
            if (!f || f.dir !== !!isDir) return setImmediate(cb, new Error('open "' + p + '": not found'));
            var id = ++n; handles[id] = { p: real, del: !!(opts & 0x1000) };
            setImmediate(cb, null, { fileId: id, size: 0, attrs: (f.dir ? 0x10 : 0x80) | (f.link ? 0x400 : 0) });
        },
        close: function (id, cb) {
            var h = handles[id]; delete handles[id];
            if (h.del && (locked || []).indexOf(h.p) < 0 && !(fs[h.p].dir && !fs[h.p].link && children(h.p).length)) { delete fs[h.p]; log.push(h.p); }
            setImmediate(cb);
        },
        list: function (p, cb) {
            var real = resolve(p);
            setImmediate(cb, null, children(real).map(function (k) {
                var e = { name: k.slice(real.length + 1), isDir: fs[k].dir };
                if (fs[k].link) e.isLink = true;
                return e;
            }));
        }
    };
}

test('a single file is removed and counted', function (t, done) {
    var c = fakeShare(['/a.mkv', '/b.mkv']);
    svc.smbRemoveTree(c, '/a.mkv', false, function (err, n) {
        assert.ifError(err); assert.strictEqual(n, 1);
        assert.deepStrictEqual(Object.keys(c.fs), ['/b.mkv']);
        done();
    });
});

test('a folder goes with everything in it, deepest first', function (t, done) {
    var c = fakeShare(['/Seriale/', '/Seriale/S1/', '/Seriale/S1/e1.mkv', '/Seriale/S1/e2.mkv', '/Seriale/info.nfo', '/Seriale/S2/', '/Filmy/', '/Filmy/x.mkv']);
    svc.smbRemoveTree(c, '/Seriale', true, function (err, n) {
        assert.ifError(err); assert.strictEqual(n, 6);
        assert.deepStrictEqual(Object.keys(c.fs).sort(), ['/Filmy', '/Filmy/x.mkv']);
        assert.strictEqual(c.log[c.log.length - 1], '/Seriale');
        done();
    });
});

test('a file the server keeps is an error, and the folder stays', function (t, done) {
    var c = fakeShare(['/D/', '/D/a.mkv', '/D/ro.mkv'], ['/D/ro.mkv']);
    svc.smbRemoveTree(c, '/D', true, function (err, n) {
        assert.ok(err && /kept/.test(err.message));
        assert.ok(c.fs['/D'] && c.fs['/D/ro.mkv']);
        done();
    });
});

test('a missing path is an error', function (t, done) {
    var c = fakeShare(['/a.mkv']);
    svc.smbRemoveTree(c, '/nope.mkv', false, function (err) { assert.ok(err); done(); });
});

test('a new name stays in the same folder', function () {
    assert.strictEqual(svc.smbRenameTarget('/Seriale/S1/a.mkv', 'b.mkv'), '/Seriale/S1/b.mkv');
    assert.strictEqual(svc.smbRenameTarget('/Seriale/S1/', 'Sezon 1'), '/Seriale/Sezon 1');
    assert.strictEqual(svc.smbRenameTarget('/a.mkv', '  Zażółć.mkv  '), '/Zażółć.mkv');
});

test('a name that would leave the folder, or that a share cannot hold, is refused', function () {
    ['', '   ', '.', '..', '../x', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0001b'].forEach(function (n) {
        assert.strictEqual(svc.smbRenameTarget('/D/a.mkv', n), null, JSON.stringify(n));
    });
});

test('a link inside a folder is removed as itself, and what it points at is left alone', function (t, done) {
    var c = fakeShare(['/D/', '/D/a.mkv', '/Keep/', '/Keep/film.mkv', '/Keep/sub/', '/Keep/sub/x.srt'], [], { '/D/link': '/Keep' });
    svc.smbRemoveTree(c, '/D', true, function (err, n) {
        assert.ifError(err);
        assert.strictEqual(n, 3);                       // a.mkv, the link, D
        assert.ok(!c.fs['/D'] && !c.fs['/D/link']);
        assert.ok(c.fs['/Keep/film.mkv'] && c.fs['/Keep/sub/x.srt']);
        done();
    });
});

test('a link picked itself is removed without going into it', function (t, done) {
    var c = fakeShare(['/Keep/', '/Keep/film.mkv'], [], { '/link': '/Keep' });
    svc.smbRemoveTree(c, '/link', true, function (err, n) {
        assert.ifError(err);
        assert.strictEqual(n, 1);
        assert.ok(!c.fs['/link'] && c.fs['/Keep'] && c.fs['/Keep/film.mkv']);
        done();
    });
});

/* The HTTP side: rename and delete are refused until the page says the
 * setting is on. */
function handler() {
    var fn = null;
    var fakeHttp = { createServer: function (f) { fn = fn || f; return { listen: function () {}, on: function () {} }; } };
    var sb = {
        module: { exports: {} }, Buffer: Buffer, console: console,
        setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate,
        setInterval: function () { return 0; }, clearInterval: function () {},
        process: { on: function () {} },
        require: function (name) { return name === 'http' ? fakeHttp : require(name); }
    };
    vm.runInNewContext(fs0.readFileSync(path.join(__dirname, '../../tizen-app/service/service.js'), 'utf8'), sb);
    return function (method, url, body, cb) {
        var on = {};
        var req = { method: method, url: url, headers: {}, socket: { remoteAddress: '127.0.0.1' },
                    on: function (ev, f) { on[ev] = f; } };
        var res = { code: 0, writeHead: function (c) { res.code = c; }, setHeader: function () {},
                    end: function (b) { cb(res.code, JSON.parse(b || '{}')); } };
        fn(req, res);
        if (on.data && body) on.data(JSON.stringify(body));
        if (on.end) on.end();
    };
}

test('the service refuses rename and delete while the setting is off', function (t, done) {
    var ask = handler();
    ask('POST', '/smb/delete', { path: '/a.mkv' }, function (code, r) {
        assert.strictEqual(code, 403); assert.strictEqual(r.off, true);
        ask('POST', '/smb/rename', { path: '/a.mkv', newName: 'b.mkv' }, function (code2, r2) {
            assert.strictEqual(code2, 403); assert.strictEqual(r2.off, true);
            ask('POST', '/smb/fileops', { on: true }, function (code3, r3) {
                assert.strictEqual(r3.on, true);
                // On: past the guard, to "not connected" (no server in this test).
                ask('POST', '/smb/delete', { path: '/a.mkv' }, function (code4, r4) {
                    assert.strictEqual(code4, 409); assert.ok(!r4.off);
                    done();
                });
            });
        });
    });
});
