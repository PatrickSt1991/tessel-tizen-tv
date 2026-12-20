/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #232: a router whose share speaks SMB1 only closed the connection on
 * the SMB2 NEGOTIATE ("NEGOTIATE failed: 0xffffffff").  The service now goes
 * on with SMB1 ("NT LM 0.12") when the TCP connection was there but no SMB2
 * dialect came of it, and remembers that server.  Checked end to end against
 * Samba 4.19 limited to NT1 (with and without extended security, user and
 * guest, lists of 700 entries, ranged reads, writes, the share list); these
 * tests pin the parts that do not need a server. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/service/service.js'), 'utf8');

function loadService() {
    var sandbox = {
        module: { exports: {} }, Buffer: Buffer, console: { log: function () {} },
        setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval,
        process: { on: function () {} },
        require: function (name) {
            if (name === 'http') return { createServer: function () { return { listen: function () {} }; } };
            return require(name);
        }
    };
    vm.runInNewContext(SRC + '\nmodule.exports = { Smb1Connection: Smb1Connection, SMB1: SMB1, smb1Status: smb1Status,' +
                       ' openConnection: openConnection, LOGS: LOGS, ST: ST };', sandbox);
    sandbox.module.exports.sandbox = sandbox;
    return sandbox.module.exports;
}

/* ── which protocol ──────────────────────────────────────────────────── */
/* Stand-ins for both connection kinds: plan[kind] says how each connect ends. */
function withKinds(svc, plan) {
    var made = [];
    function kind(name) {
        return function (opts) {
            this.kind = name; this.opts = opts; made.push(this);
            var p = plan[name].shift() || { ok: true };
            this.connect = function (done) {
                if (p.tcp) this.tcpOpen = true;
                if (p.dialect) this.dialect = p.dialect;
                done(p.ok ? null : new Error(p.err || 'failed'));
            };
            this._die = function () { this.died = true; };
        };
    }
    svc.sandbox.SmbConnection = kind('smb2');
    svc.sandbox.Smb1Connection = kind('smb1');
    return made;
}

test('a server that closes on the SMB2 NEGOTIATE is asked again in SMB1, and remembered', function () {
    var svc = loadService();
    var made = withKinds(svc, { smb2: [{ tcp: true, err: 'NEGOTIATE failed: 0xffffffff' }], smb1: [{ tcp: true, dialect: 0x100, ok: true }, { ok: true, dialect: 0x100 }] });
    var got;
    svc.openConnection({ host: 'router', share: 'samba' }, function (err, c) { got = { err: err, c: c }; });
    assert.strictEqual(got.err, null);
    assert.strictEqual(got.c.kind, 'smb1');
    assert.deepStrictEqual(made.map(function (c) { return c.kind; }), ['smb2', 'smb1']);
    assert.ok(made[0].died, 'the failed SMB2 connection is closed');
    // The next connect to that server goes to SMB1 straight away.
    svc.openConnection({ host: 'router', share: 'other' }, function (err, c) { got = { err: err, c: c }; });
    assert.deepStrictEqual(made.map(function (c) { return c.kind; }), ['smb2', 'smb1', 'smb1']);
    assert.ok(Array.from(svc.LOGS).some(function (l) { return / SMB1_TRY .*NEGOTIATE failed/.test(l); }));
});

test('no SMB1 try when nothing answered on the port, or SMB2 got as far as the sign-in', function () {
    var svc = loadService();
    var made = withKinds(svc, { smb2: [{ err: 'connect timed out' }, { tcp: true, dialect: 0x210, err: 'Sign-in failed: wrong password' }], smb1: [] });
    var errs = [];
    svc.openConnection({ host: 'off', share: 's' }, function (err) { errs.push(err.message); });
    svc.openConnection({ host: 'nas', share: 's' }, function (err) { errs.push(err.message); });
    assert.deepStrictEqual(made.map(function (c) { return c.kind; }), ['smb2', 'smb2']);
    assert.deepStrictEqual(errs, ['connect timed out', 'Sign-in failed: wrong password']);
});

test('when SMB1 does not answer either, the SMB2 failure is the one reported', function () {
    var svc = loadService();
    withKinds(svc, { smb2: [{ tcp: true, err: 'NEGOTIATE failed: 0xffffffff' }], smb1: [{ tcp: true, err: 'SMB1 NEGOTIATE failed: 0xffffffff' }] });
    var e;
    svc.openConnection({ host: 'x', share: 's' }, function (err) { e = err; });
    assert.strictEqual(e.message, 'NEGOTIATE failed: 0xffffffff');
});

test('a remembered SMB1 server that has since dropped SMB1 is asked in SMB2 again', function () {
    var svc = loadService();
    var made = withKinds(svc, { smb2: [{ tcp: true, err: 'NEGOTIATE failed' }, { ok: true, dialect: 0x210 }], smb1: [{ ok: true, dialect: 0x100 }, { tcp: true, err: 'SMB1 NEGOTIATE failed' }] });
    svc.openConnection({ host: 'nas', share: 's' }, function () {});
    var got;
    svc.openConnection({ host: 'nas', share: 's' }, function (err, c) { got = c; });
    assert.deepStrictEqual(made.map(function (c) { return c.kind; }), ['smb2', 'smb1', 'smb1', 'smb2']);
    assert.strictEqual(got.kind, 'smb2');
});

/* ── messages ────────────────────────────────────────────────────────── */
/* An SMB1 reply as the server would frame it (without the 4-byte length). */
function reply(cmd, mid, status, words, data) {
    var h = Buffer.alloc(32);
    h.writeUInt32BE(0xFF534D42, 0); h[4] = cmd; h.writeUInt32LE(status >>> 0, 5);
    h.writeUInt16LE(mid, 30);
    var wc = Buffer.alloc(1); wc[0] = words.length / 2;
    var bc = Buffer.alloc(2); bc.writeUInt16LE(data.length, 0);
    return Buffer.concat([h, wc, words, bc, data]);
}
function conn(svc) {
    var c = new svc.Smb1Connection({ host: 'router', share: 'samba', user: 'u', pass: 'p' });
    c.out = [];
    c.socket = { write: function (b) { c.out.push(b); }, destroy: function () {} };
    return c;
}
function lastSent(c) { return c.out[c.out.length - 1].slice(4); }   // without the length prefix
function sentWords(c) { var m = lastSent(c); return m.slice(33, 33 + m[32] * 2); }
function negotiateWords(secMode, caps, maxBuf) {
    var w = Buffer.alloc(34);
    w.writeUInt16LE(0, 0); w[2] = secMode; w.writeUInt16LE(50, 3); w.writeUInt16LE(1, 5);
    w.writeUInt32LE(maxBuf, 7); w.writeUInt32LE(65536, 11); w.writeUInt32LE(0x1234, 15);
    w.writeUInt32LE(caps >>> 0, 19); w[33] = 8;
    return w;
}

test('NEGOTIATE offers NT LM 0.12 and takes the server\'s buffer and capabilities', function () {
    var svc = loadService();
    var c = conn(svc), err = 'not called';
    c._negotiate(function (e) { err = e; });
    var m = lastSent(c);
    assert.strictEqual(m[4], svc.SMB1.NEGOTIATE);
    assert.ok(m.slice(35).equals(Buffer.from('\x02NT LM 0.12\x00', 'latin1')));
    var r = reply(svc.SMB1.NEGOTIATE, 1, 0, negotiateWords(0x03, 0x8000F3FD, 16644), Buffer.alloc(16));
    c._dispatch(r);
    assert.strictEqual(err, null);
    assert.strictEqual(c.dialect, 0x100);
    assert.strictEqual(c.dialectName, 'NT1');
    assert.strictEqual(c.extSec, true);
    assert.strictEqual(c.maxRead, 61440);
});

test('a small server buffer without large reads sets the read size; signing required is refused', function () {
    var svc = loadService();
    var c = conn(svc), err;
    c._negotiate(function (e) { err = e; });
    c._dispatch(reply(svc.SMB1.NEGOTIATE, 1, 0, negotiateWords(0x03, 0x00000054, 4356), Buffer.alloc(8)));
    assert.strictEqual(err, null);
    assert.strictEqual(c.extSec, false);
    assert.strictEqual(c.maxRead, 4356 - 64);
    assert.strictEqual(c.challenge.length, 8);
    c = conn(svc);
    c._negotiate(function (e) { err = e; });
    c._dispatch(reply(svc.SMB1.NEGOTIATE, 1, 0, negotiateWords(0x0F, 0x8000F3FD, 16644), Buffer.alloc(16)));
    assert.ok(/requires SMB1 signing/.test(err.message));
});

test('READ_ANDX past 4 GB splits the offset, and the count above 64 KiB goes in MaxCountHigh', function () {
    var svc = loadService();
    var c = conn(svc), got;
    c.read(0x4001, 5 * 4294967296 + 1000, 61440, function (e, d) { got = d; });
    var w = sentWords(c);
    assert.strictEqual(w.length, 24);
    assert.strictEqual(w.readUInt16LE(4), 0x4001);
    assert.strictEqual(w.readUInt32LE(6), 1000);
    assert.strictEqual(w.readUInt16LE(10), 61440);
    assert.strictEqual(w.readUInt32LE(20), 5);
    c.read(1, 0, 70000, function () {});
    w = sentWords(c);
    assert.strictEqual(w.readUInt16LE(10), 70000 & 0xFFFF);
    assert.strictEqual(w.readUInt32LE(14), 1);
    // The reply's data, where DataOffset says.
    var rw = Buffer.alloc(24); rw.writeUInt16LE(5, 10); rw.writeUInt16LE(32 + 1 + 24 + 2 + 1, 12);
    c._dispatch(reply(svc.SMB1.READ_ANDX, 1, 0, rw, Buffer.from('\x00hello')));
    assert.strictEqual(got.toString(), 'hello');
});

test('an old server\'s DOS errors read as the NT status they mean', function () {
    var svc = loadService();
    function dos(cls, code) { return (cls | (code << 16)) >>> 0; }
    assert.strictEqual(svc.smb1Status(dos(1, 2), false), 0xC0000034);
    assert.strictEqual(svc.smb1Status(dos(1, 18), false), svc.ST.NO_MORE_FILES);
    assert.strictEqual(svc.smb1Status(dos(2, 2), false), 0xC000006D);
    assert.strictEqual(svc.smb1Status(0, false), 0);
    assert.ok(svc.smb1Status(dos(3, 31), false) >= 0xC0000000);
    assert.strictEqual(svc.smb1Status(0xC000006D, true), 0xC000006D);
});

/* A FILE_DIRECTORY_INFO run of the names given. */
function dirInfo(names) {
    var parts = names.map(function (n, i) {
        var name = Buffer.alloc(n.length * 2);
        for (var k = 0; k < n.length; k++) name.writeUInt16LE(n.charCodeAt(k), k * 2);
        var len = 64 + name.length; len += (8 - len % 8) % 8;
        var e = Buffer.alloc(len);
        e.writeUInt32LE(i === names.length - 1 ? 0 : len, 0);
        e.writeUInt32LE(n === 'dir' ? 0x10 : 0x20, 56);
        e.writeUInt32LE(name.length, 60);
        e.writeUInt32LE(100 + i, 40);
        name.copy(e, 64);
        return e;
    });
    return Buffer.concat(parts);
}

test('a long folder is read on with FIND_NEXT2 from the last name, and . and .. are left out', function () {
    var svc = loadService();
    var c = conn(svc);
    var calls = [];
    c._trans = function (cmd, setup, name, params, data, maxP, maxD, cb) {
        calls.push({ setup: setup.slice(), params: params });
        if (calls.length === 1) {
            var p = Buffer.alloc(10); p.writeUInt16LE(7, 0); p.writeUInt16LE(3, 2); p.writeUInt16LE(0, 4);
            return cb(0, p, dirInfo(['.', '..', 'dir']));
        }
        var q = Buffer.alloc(8); q.writeUInt16LE(2, 0); q.writeUInt16LE(1, 2);
        cb(0, q, dirInfo(['a.mkv', 'b.mkv']));
    };
    var out;
    c.list('/Films/Series', function (e, entries) { out = entries; });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), [
        { name: 'dir', isDir: true, size: 0 }, { name: 'a.mkv', isDir: false, size: 100 }, { name: 'b.mkv', isDir: false, size: 101 }]);
    assert.deepStrictEqual(calls.map(function (x) { return x.setup[0]; }), [1, 2]);
    var pat = calls[0].params.slice(12);
    assert.strictEqual(String.fromCharCode.apply(null, new Uint16Array(pat.buffer, pat.byteOffset, pat.length / 2)), '\\Films\\Series\\*\0');
    var p2 = calls[1].params;
    assert.strictEqual(p2.readUInt16LE(0), 7, 'the search id from FIND_FIRST2');
    assert.strictEqual(p2.readUInt16LE(10), 0x000A);
    var last = p2.slice(12);
    assert.strictEqual(String.fromCharCode.apply(null, new Uint16Array(last.buffer, last.byteOffset, last.length / 2)), 'dir\0');
});

test('an empty folder (no such file) is an empty list', function () {
    var svc = loadService();
    var c = conn(svc);
    c._trans = function (cmd, setup, name, params, data, maxP, maxD, cb) { cb(0xC000000F, null, null); };
    var out;
    c.list('/', function (e, entries) { out = { e: e, entries: entries }; });
    assert.strictEqual(out.e, null);
    assert.strictEqual(out.entries.length, 0);
});

test('a TRANS2 reply in two messages is put together before it is handed on', function () {
    var svc = loadService();
    var c = conn(svc), got;
    c._trans(svc.SMB1.TRANS2, [1], Buffer.alloc(0), Buffer.alloc(4), Buffer.alloc(0), 10, 0xFFFF, function (st, p, d) { got = { st: st, p: p, d: d }; });
    function part(pc, po, pd, dc, dof, dd, payload) {
        var w = Buffer.alloc(20);
        w.writeUInt16LE(2, 0); w.writeUInt16LE(6, 2);
        w.writeUInt16LE(pc, 6); w.writeUInt16LE(po, 8); w.writeUInt16LE(pd, 10);
        w.writeUInt16LE(dc, 12); w.writeUInt16LE(dof, 14); w.writeUInt16LE(dd, 16);
        return reply(svc.SMB1.TRANS2, 1, 0, w, payload);
    }
    var base = 32 + 1 + 20 + 2;
    c._dispatch(part(2, base, 0, 3, base + 2, 0, Buffer.from('PPabc')));
    assert.strictEqual(got, undefined);
    c._dispatch(part(0, 0, 0, 3, base, 3, Buffer.from('def')));
    assert.strictEqual(got.p.toString(), 'PP');
    assert.strictEqual(got.d.toString(), 'abcdef');
});

test('connect reports NT1 as the dialect, and the share list asks for SMB1 too', function () {
    assert.ok(/var dialect = c\.dialectName \|\| \('0x' \+ c\.dialect\.toString\(16\)\);/.test(SRC));
    var shares = SRC.slice(SRC.indexOf('function handleShares'), SRC.indexOf('function handleList'));
    assert.ok(/openConnection\(opts,/.test(shares));
    assert.ok(!/new SmbConnection\(opts\)/.test(shares));
});
