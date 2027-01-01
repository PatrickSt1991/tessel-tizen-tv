/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* ============================================================================
 * Tessel — SMB proxy service  (Tizen Web Service application, Node.js runtime)
 * ----------------------------------------------------------------------------
 * The .wgt sandbox can't speak SMB (raw TCP 445 + the CIFS protocol), but a
 * hybrid <tizen:service> runs on the set's Node runtime and CAN open sockets.
 * This service is a tiny localhost HTTP server that:
 *
 *   POST /smb/connect   { host, share, user, pass, domain?, port? }
 *                       → NEGOTIATE + NTLMv2 SESSION_SETUP + TREE_CONNECT
 *   GET  /smb/list?path=/sub          → JSON [{ name, isDir, size }]
 *   GET  /smb/stream?path=/a/b.mkv    → byte stream, honours HTTP Range
 *   POST /smb/shares  { host, user, pass, domain?, port? }
 *                       → { ok:true, shares:[{ name, remark }] }, the disk
 *                         shares the server lists (see listShares)
 *   POST /smb/write?srv=<id> { path, text }
 *                       → { ok, path, size }: the text as a file on the
 *                         share, overwritten if it exists (the backup and
 *                         the debug log, issue #132)
 *   GET  /smb/ping                    → { ok:true, connected, version } liveness
 *                                       check; version is this build's (issue #226)
 *   POST /smb/quit                    → { ok:true }, then the service ends, so the
 *                                       page can start the build it came with
 *   GET  /dlna/discover, POST /dlna/browse
 *                       → DLNA media servers on the LAN and their folders
 *                         (see the DLNA block near the bottom)
 *   POST /dav/connect, GET /dav/list, GET /dav/stream
 *                       → a WebDAV server's folders and files, Basic or
 *                         Digest auth (see the WebDAV block near the bottom)
 *
 * It also hosts the optional *local relay* (see the block near the bottom):
 * a second listener, on the LAN rather than loopback, that serves files off
 * the TV's own USB drive to the transcode server — so USB files can get the
 * same surround / codec treatment as files on the share.
 *
 * The web app points AVPlay at  http://127.0.0.1:8127/smb/stream?path=...
 * AVPlay then demuxes / seeks exactly like any other HTTP source; seeking
 * arrives as a Range request which we map to an SMB2 READ at offset/length.
 *
 * Self-contained on purpose: zero npm dependencies so there's nothing to
 * bundle or transpile for the ancient Node build on the TV.  Pure ES5.
 *
 * Scope of the embedded SMB2 client: SMB 2.0.2 / 2.1, NTLMv2 auth, optional
 * HMAC-SHA256 signing (used only when the server marks it required), reading
 * (NEGOTIATE / SESSION_SETUP / TREE_CONNECT / CREATE / QUERY_DIRECTORY / READ /
 * CLOSE) plus one kind of writing: a whole small file at once (WRITE), for
 * the backup.  Enough to browse a share and stream files — plus IOCTL on the
 * srvsvc pipe, which is how /smb/shares lists what a server offers.
 * ==========================================================================*/

var http   = require('http');
var net    = require('net');
var crypto = require('crypto');
var fs     = require('fs');
var os     = require('os');

/* The TV's Node runtime predates Buffer.alloc / Buffer.from (added in Node
 * 4.5/5.10) — it only has the legacy `new Buffer()` constructor. Without this
 * shim every SMB request throws "Buffer.alloc is not a function" the moment a
 * connection is built, so /smb/ping works but /smb/connect hangs and times out.
 * Polyfill onto the legacy constructor, matching alloc's zero-fill semantics. */
if (typeof Buffer.alloc !== 'function') {
    Buffer.alloc = function (size, fill) {
        var b = new Buffer(size);
        b.fill(fill === undefined ? 0 : fill);
        return b;
    };
}
if (typeof Buffer.from !== 'function') {
    Buffer.from = function (data, encoding) { return new Buffer(data, encoding); };
}

var PORT        = 8127;

/* This build's version, written in by scripts/bundle-service.js from config.xml.
 * After an update the TV can keep the old service running (it only goes to
 * standby), and the new page then talked to old code with no sign of it: the
 * DLNA list lost its 4K / 1080p badges on a set that had not been restarted
 * (issue #226).  /smb/ping says which build answers; the page compares. */
var SERVICE_VERSION = '__TESSEL_VERSION__';
/* Every interface, not loopback: on Tizen 10 the page may not reach its own
 * service over 127.0.0.1 and talks to the TV's LAN address instead. The
 * handler still answers only this TV (fromThisTv): the SMB endpoints carry
 * the user's share credentials and must not become reachable from the LAN. */
var LISTEN_HOST = '0.0.0.0';

/* Every IPv4 address of this TV, loopback included: the only peers the proxy answers. */
function ownAddresses() {
    var out = ['127.0.0.1'], ifs;
    try { ifs = os.networkInterfaces() || {}; } catch (e) { return out; }
    for (var name in ifs) {
        var list = ifs[name] || [];
        for (var i = 0; i < list.length; i++) {
            var a = list[i];
            if (a && (a.family === 'IPv4' || a.family === 4) && a.address) out.push(a.address);
        }
    }
    return out;
}
function peerIp(req) {
    var s = req && (req.socket || req.connection);
    var a = s && s.remoteAddress ? String(s.remoteAddress) : '';
    return a.replace(/^::ffff:/, '');
}
function fromThisTv(req) {
    var a = peerIp(req);
    if (!a) return false;
    if (a === '::1' || /^127\./.test(a)) return true;
    return ownAddresses().indexOf(a) >= 0;
}

/* ── debug ring buffer, surfaced at GET /smb/debug/logs ──────────────────── */
var LOGS = [];
function log(msg, data) {
    var line = new Date().toISOString() + ' ' + msg +
               (data !== undefined ? ' ' + safeJson(data) : '');
    LOGS.push(line);
    if (LOGS.length > 2000) LOGS.shift();
    console.log(line);
}
function safeJson(d) { try { return typeof d === 'object' ? JSON.stringify(d) : String(d); } catch (e) { return ''; } }

/* ── a trail that outlives the process (issue #233) ──────────────────────────
 * On a 2018 set the service went away in the middle of a film: the next
 * request found nothing on 8127 and a fresh start, and with the process went
 * the ring buffer that could have said why.  While a file streams, the last
 * lines and the memory in use are written to a small file every quarter
 * minute; a start that finds the file puts it at the top of its own log as
 * PREVIOUS_RUN lines and removes it.  A run that ended in the normal way
 * leaves no file, because the file goes once nothing is streaming. */
var TRAIL_FILE = 'tessel-smbproxy-trail.txt';
var TRAIL_EVERY_MS = 15000;
var activeStreams = 0;
var trailTimer = null;
var trailPath = null;
function trailDir() {
    var dirs = [];
    try { if (os && os.tmpdir) dirs.push(os.tmpdir()); } catch (e) {}
    dirs.push('/tmp');
    for (var i = 0; i < dirs.length; i++) {
        try { if (fs.accessSync) fs.accessSync(dirs[i], fs.W_OK); return dirs[i]; } catch (e) {}
    }
    return null;
}
function memLine() {
    try {
        var m = process.memoryUsage();
        var mb = function (n) { return Math.round((n || 0) / 1048576); };
        return { rssMB: mb(m.rss), heapMB: mb(m.heapUsed) + '/' + mb(m.heapTotal), externalMB: mb(m.external),
                 streams: activeStreams };
    } catch (e) { return { streams: activeStreams }; }
}
function writeTrail() {
    if (!trailPath) return;
    log('MEM', memLine());
    try { fs.writeFileSync(trailPath, LOGS.slice(-60).join('\n')); } catch (e) {}
}
function dropTrail() {
    if (!trailPath) return;
    try { fs.unlinkSync(trailPath); } catch (e) {}
}
/* Called once at start: the previous run's trail, if it ended without saying. */
function readOldTrail() {
    var dir = trailDir();
    if (!dir) return;
    trailPath = dir.replace(/\/+$/, '') + '/' + TRAIL_FILE;
    var old = '';
    try { old = String(fs.readFileSync(trailPath)); } catch (e) { return; }
    dropTrail();
    if (!old) return;
    var lines = old.split('\n');
    log('PREVIOUS_RUN ended while streaming; its last ' + lines.length + ' line(s) follow');
    for (var i = 0; i < lines.length; i++) log('PREVIOUS_RUN ' + lines[i]);
}
function streamStarted() {
    activeStreams++;
    if (!trailTimer && trailPath) {
        writeTrail();
        trailTimer = setInterval(writeTrail, TRAIL_EVERY_MS);
    }
}
function streamEnded() {
    if (activeStreams > 0) activeStreams--;
    if (activeStreams === 0 && trailTimer) {
        clearInterval(trailTimer); trailTimer = null;
        log('MEM', memLine());
        dropTrail();
    }
}

/* ============================================================================
 * MD4  (RFC 1320) — needed for the NT hash; Node's crypto may lack md4 on the
 * TV's OpenSSL build, so we carry our own and never gamble on the provider.
 * ==========================================================================*/
function md4(buf) {
    function rol(x, n) { return (x << n) | (x >>> (32 - n)); }
    function add(a, b) { return (a + b) | 0; }
    var F = function (x, y, z) { return (x & y) | (~x & z); };
    var G = function (x, y, z) { return (x & y) | (x & z) | (y & z); };
    var H = function (x, y, z) { return x ^ y ^ z; };

    var len = buf.length;
    var bitLen = len * 8;
    var withPad = len + 1;
    while (withPad % 64 !== 56) withPad++;
    var m = Buffer.alloc(withPad + 8, 0);
    buf.copy(m, 0);
    m[len] = 0x80;
    m.writeUInt32LE(bitLen >>> 0, withPad);
    m.writeUInt32LE(Math.floor(bitLen / 4294967296) >>> 0, withPad + 4);

    var a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
    var X = new Array(16);
    for (var off = 0; off < m.length; off += 64) {
        for (var i = 0; i < 16; i++) X[i] = m.readUInt32LE(off + i * 4);
        var aa = a, bb = b, cc = c, dd = d;
        var r1 = [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15];
        var s1 = [3,7,11,19];
        for (i = 0; i < 16; i++) {
            var k = r1[i];
            var sh = s1[i % 4];
            if      ((i & 3) === 0) a = rol(add(a, F(b, c, d) + X[k] | 0), sh);
            else if ((i & 3) === 1) d = rol(add(d, F(a, b, c) + X[k] | 0), sh);
            else if ((i & 3) === 2) c = rol(add(c, F(d, a, b) + X[k] | 0), sh);
            else                    b = rol(add(b, F(c, d, a) + X[k] | 0), sh);
        }
        var r2 = [0,4,8,12,1,5,9,13,2,6,10,14,3,7,11,15];
        var s2 = [3,5,9,13];
        for (i = 0; i < 16; i++) {
            k = r2[i]; sh = s2[i % 4];
            var g = (0x5a827999) | 0;
            if      ((i & 3) === 0) a = rol(add(a, (G(b, c, d) + X[k] | 0) + g | 0), sh);
            else if ((i & 3) === 1) d = rol(add(d, (G(a, b, c) + X[k] | 0) + g | 0), sh);
            else if ((i & 3) === 2) c = rol(add(c, (G(d, a, b) + X[k] | 0) + g | 0), sh);
            else                    b = rol(add(b, (G(c, d, a) + X[k] | 0) + g | 0), sh);
        }
        var r3 = [0,8,4,12,2,10,6,14,1,9,5,13,3,11,7,15];
        var s3 = [3,9,11,15];
        for (i = 0; i < 16; i++) {
            k = r3[i]; sh = s3[i % 4];
            var h = (0x6ed9eba1) | 0;
            if      ((i & 3) === 0) a = rol(add(a, (H(b, c, d) + X[k] | 0) + h | 0), sh);
            else if ((i & 3) === 1) d = rol(add(d, (H(a, b, c) + X[k] | 0) + h | 0), sh);
            else if ((i & 3) === 2) c = rol(add(c, (H(d, a, b) + X[k] | 0) + h | 0), sh);
            else                    b = rol(add(b, (H(c, d, a) + X[k] | 0) + h | 0), sh);
        }
        a = add(a, aa); b = add(b, bb); c = add(c, cc); d = add(d, dd);
    }
    var out = Buffer.alloc(16);
    out.writeUInt32LE(a >>> 0, 0); out.writeUInt32LE(b >>> 0, 4);
    out.writeUInt32LE(c >>> 0, 8); out.writeUInt32LE(d >>> 0, 12);
    return out;
}
function hmacMd5(key, data)    { return crypto.createHmac('md5',    key).update(data).digest(); }
function hmacSha256(key, data) { return crypto.createHmac('sha256', key).update(data).digest(); }

/* The TV's native Buffer.from accepts typed arrays/strings but throws "this is
 * not a typed array" on a plain number array — and the polyfill above never
 * runs because Buffer.from already exists. Build small constant byte buffers
 * via Buffer.alloc + index assignment, which the runtime does support. */
function bytes(arr) {
    var b = Buffer.alloc(arr.length);
    for (var i = 0; i < arr.length; i++) b[i] = arr[i] & 0xFF;
    return b;
}
/* The TV's partial Buffer can't do string encodings ('ucs2'/'binary' throw
 * "<enc> is not a function"), so build/decode UTF-16LE and ASCII by hand. */
function utf16le(str) {
    str = (str == null) ? '' : String(str);
    var b = Buffer.alloc(str.length * 2);
    for (var i = 0; i < str.length; i++) b.writeUInt16LE(str.charCodeAt(i) & 0xFFFF, i * 2);
    return b;
}
function fromUtf16le(buf, start, end) {
    var s = '';
    for (var i = start; i + 1 < end; i += 2) s += String.fromCharCode(buf.readUInt16LE(i));
    return s;
}
function asciiBytes(str) {
    var b = Buffer.alloc(str.length);
    for (var i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0xFF;
    return b;
}
/* Same reason for UTF-8 and base64: on Tizen 5.5 Buffer.from(str, 'utf8')
 * throws "utf8 is not a function" (issue #170), so encode both by hand. */
function utf8Bytes(str) {
    str = (str == null) ? '' : String(str);
    var out = [];
    for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        if (c >= 0xD800 && c < 0xDC00 && i + 1 < str.length) {
            var d = str.charCodeAt(i + 1);
            if (d >= 0xDC00 && d < 0xE000) { c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00); i++; }
        }
        if (c >= 0xD800 && c < 0xE000) c = 0xFFFD;   // lone surrogate
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return bytes(out);
}
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(buf) {
    var s = '', i;
    for (i = 0; i + 2 < buf.length; i += 3) {
        var n = (buf[i] << 16) | (buf[i + 1] << 8) | buf[i + 2];
        s += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    }
    var rest = buf.length - i;
    if (rest === 1) { var a = buf[i] << 16; s += B64[a >> 18] + B64[(a >> 12) & 63] + '=='; }
    else if (rest === 2) { var b = (buf[i] << 16) | (buf[i + 1] << 8); s += B64[b >> 18] + B64[(b >> 12) & 63] + B64[(b >> 6) & 63] + '='; }
    return s;
}

/* ── 64-bit LE helpers (JS-number-safe up to 2^53 ≈ 9 PB, plenty for files) ─ */
function writeU64LE(b, off, n) { b.writeUInt32LE(n % 4294967296 >>> 0, off); b.writeUInt32LE(Math.floor(n / 4294967296) >>> 0, off + 4); }
function readU64LE(b, off)     { return b.readUInt32LE(off) + b.readUInt32LE(off + 4) * 4294967296; }

/* ============================================================================
 * SMB2 protocol constants
 * ==========================================================================*/
var SMB2 = {
    NEGOTIATE: 0x0000, SESSION_SETUP: 0x0001, LOGOFF: 0x0002,
    TREE_CONNECT: 0x0003, TREE_DISCONNECT: 0x0004, CREATE: 0x0005,
    CLOSE: 0x0006, READ: 0x0008, WRITE: 0x0009, IOCTL: 0x000B, QUERY_DIRECTORY: 0x000E,
    SET_INFO: 0x0011
};
var SMB2_NAME = {
    0x0000: 'NEGOTIATE', 0x0001: 'SESSION_SETUP', 0x0002: 'LOGOFF',
    0x0003: 'TREE_CONNECT', 0x0004: 'TREE_DISCONNECT', 0x0005: 'CREATE',
    0x0006: 'CLOSE', 0x0008: 'READ', 0x0009: 'WRITE', 0x000B: 'IOCTL', 0x000E: 'QUERY_DIRECTORY',
    0x0011: 'SET_INFO'
};
var ST = {
    SUCCESS:               0x00000000,
    MORE_PROCESSING:       0xC0000016,
    NO_MORE_FILES:         0x80000006,
    END_OF_FILE:           0xC0000011,
    BUFFER_OVERFLOW:       0x80000005,
    PENDING:               0x00000103
};
var FLAGS_SIGNED = 0x00000008;

/* The NT statuses a user can actually do something about.  A bare
 * "TREE_CONNECT failed 0xc00000cc" on the TV screen (and in the issue tracker)
 * tells nobody anything; "no share with that name on the server" points
 * straight at the Share field.  Keyed by the hex string so the table reads
 * like the wire values it mirrors.  Anything not listed keeps the raw hex. */
var NT_STATUS = {
    '0xc000000d': ['STATUS_INVALID_PARAMETER',      'the server rejected the request itself, not the password'],
    '0xc0000022': ['STATUS_ACCESS_DENIED',          'this account is not allowed in here'],
    '0xc0000034': ['STATUS_OBJECT_NAME_NOT_FOUND',  'no such file or folder'],
    '0xc0000035': ['STATUS_OBJECT_NAME_COLLISION',  'something with that name is already there'],
    '0xc000003a': ['STATUS_OBJECT_PATH_NOT_FOUND',  'no such folder'],
    '0xc0000043': ['STATUS_SHARING_VIOLATION',      'the file is locked by another program'],
    '0xc0000101': ['STATUS_DIRECTORY_NOT_EMPTY',    'the folder is not empty'],
    '0xc0000121': ['STATUS_CANNOT_DELETE',          'the server will not delete it (read-only?)'],
    '0xc0000064': ['STATUS_NO_SUCH_USER',           'no such user on the server'],
    '0xc000006a': ['STATUS_WRONG_PASSWORD',         'wrong password'],
    '0xc000006d': ['STATUS_LOGON_FAILURE',          'wrong username or password'],
    '0xc000006f': ['STATUS_INVALID_LOGON_HOURS',    'this account may not log on at this hour'],
    '0xc0000070': ['STATUS_INVALID_WORKSTATION',    'the server refuses logons from this device'],
    '0xc0000071': ['STATUS_PASSWORD_EXPIRED',       'that password has expired'],
    '0xc0000072': ['STATUS_ACCOUNT_DISABLED',       'that account is disabled'],
    '0xc00000bb': ['STATUS_NOT_SUPPORTED',          'the server refused the request (NTLM may be switched off)'],
    '0xc00000cc': ['STATUS_BAD_NETWORK_NAME',       'no share with that name on the server'],
    '0xc000015b': ['STATUS_LOGON_TYPE_NOT_GRANTED', 'this account may not log on over the network'],
    '0xc0000203': ['STATUS_USER_SESSION_DELETED',   'the server dropped the session'],
    '0xc0000234': ['STATUS_ACCOUNT_LOCKED_OUT',     'that account is locked out']
};
function ntHex(status)  { return '0x' + (status >>> 0).toString(16); }
function ntName(status) { var e = NT_STATUS[ntHex(status)]; return e ? e[0] : ''; }
/* "wrong password (STATUS_WRONG_PASSWORD 0xc000006a)" — plain words first for
 * the person reading the TV screen, the codes kept for the bug report. */
function ntText(status) {
    var e = NT_STATUS[ntHex(status)];
    return e ? e[1] + ' (' + e[0] + ' ' + ntHex(status) + ')' : ntHex(status);
}

/* NTLMSSP negotiate flags: Unicode, NTLM with extended session security
 * (NTLMv2), plus SIGN / 128 / 56 — the set every Windows client sends
 * (github issue #83).
 * `>>> 0` because 0x80000000 turns the OR negative, which writeUInt32LE rejects. */
var NTLM_F = (0x00000001 |    // NEGOTIATE_UNICODE
              0x00000004 |    // REQUEST_TARGET
              0x00000010 |    // NEGOTIATE_SIGN
              0x00000200 |    // NEGOTIATE_NTLM
              0x00008000 |    // NEGOTIATE_ALWAYS_SIGN
              0x00080000 |    // NEGOTIATE_EXTENDED_SESSIONSECURITY
              0x20000000 |    // NEGOTIATE_128
              0x80000000) >>> 0;  // NEGOTIATE_56
var NTLM_ANON = 0x00000800;   // NTLMSSP_NEGOTIATE_ANONYMOUS

/* ============================================================================
 * SmbConnection — one TCP socket to one share, request/response correlated by
 * MessageId so multiple in-flight reads (AVPlay loves to parallelise) are fine.
 * ==========================================================================*/
function SmbConnection(opts) {
    this.host    = opts.host;
    this.port    = opts.port || 445;
    this.share   = opts.share;
    this.user    = opts.user || '';
    this.pass    = opts.pass || '';
    this.domain  = opts.domain || '';
    this.anonymous = !!opts.anonymous;   // guest / no-login session
    this.socket  = null;
    this.rx      = [];            // received chunks not yet framed
    this.rxLen   = 0;             // their total length
    this.msgId   = 0;
    this.sessionId = Buffer.alloc(8);
    this.treeId  = 0;
    this.signKey = null;          // set only if server requires signing
    this.signing = false;
    this.pending = {};            // messageId -> cb(status, header, body)
    this.dead    = false;
    this.dialect = 0;
    this.maxRead = 65536;         // server's MaxReadSize; 64 KiB until NEGOTIATE
    this.maxWrite = 65536;        // server's MaxWriteSize, likewise
}

/* Received bytes are kept as the chunks the socket gave and joined once a
 * whole message is in.  Joining on every chunk copied a 256 KiB READ reply
 * up to twenty times over while it came in, gigabytes of garbage in an
 * evening of playback on a TV with little memory to spare (issue #233). */
SmbConnection.prototype._take = function (chunk) {
    this.rx.push(chunk);
    this.rxLen += chunk.length;
    this._frame();
};
SmbConnection.prototype._frame = function () {
    /* Direct-TCP transport: 4-byte length prefix (00 + 24-bit BE) per message. */
    while (this.rxLen >= 4) {
        if (this.rx[0].length < 4) this.rx = [Buffer.concat(this.rx, this.rxLen)];
        var head = this.rx[0];
        var msgLen = (head[1] << 16) | (head[2] << 8) | head[3];
        if (this.rxLen < 4 + msgLen) break;
        var all = this.rx.length === 1 ? head : Buffer.concat(this.rx, this.rxLen);
        var msg = all.slice(4, 4 + msgLen);
        this.rxLen -= 4 + msgLen;
        this.rx = this.rxLen ? [all.slice(4 + msgLen)] : [];
        this._dispatch(msg);
    }
};
SmbConnection.prototype._dispatch = function (msg) {
    if (msg.length < 64) return;
    var status = msg.readUInt32LE(8);
    var cmd    = msg.readUInt16LE(12);
    var mid    = readU64LE(msg, 24);
    var credit = msg.readUInt16LE(14);
    /* Async interim STATUS_PENDING: ignore, the real response follows. */
    if (status === ST.PENDING) return;
    var named = ntName(status);
    log('SMB_RECV', { cmd: SMB2_NAME[cmd] || ('0x' + cmd.toString(16)),
                      mid: mid, status: ntHex(status) + (named ? ' ' + named : ''),
                      credit: credit, bodyLen: msg.length - 64 });
    var cb = this.pending[mid];
    if (!cb) return;
    delete this.pending[mid];
    var body = msg.slice(64);
    cb(status, msg.slice(0, 64), body);
};
SmbConnection.prototype._die = function (why) {
    if (this.dead) return;
    this.dead = true;
    var pendingCmds = Object.keys(this.pending).length;
    log('SMB_DEAD', { why: why,
                      lastSent: SMB2_NAME[this.lastSentCmd] || ('0x' + (this.lastSentCmd || 0).toString(16)),
                      pendingCount: pendingCmds });
    var p = this.pending; this.pending = {};
    for (var k in p) try { p[k](-1, null, null); } catch (e) {}
    try { if (this.socket) this.socket.destroy(); } catch (e) {}
};

/* Build a 64-byte SMB2 sync header. */
SmbConnection.prototype._header = function (command, creditCharge) {
    var charge = creditCharge || 1;
    var h = Buffer.alloc(64);
    h.writeUInt32BE(0xFE534D42, 0);         // 0xFE 'S' 'M' 'B'
    h.writeUInt16LE(64, 4);                  // StructureSize
    h.writeUInt16LE(charge, 6);              // CreditCharge
    h.writeUInt32LE(0, 8);                    // Status (req: 0)
    h.writeUInt16LE(command, 12);
    h.writeUInt16LE(64, 14);                  // CreditRequest (ask generously)
    h.writeUInt32LE(0, 16);                   // Flags
    h.writeUInt32LE(0, 20);                   // NextCommand
    /* MS-SMB2 §3.2.4.1.5: a multi-credit request (CreditCharge > 1) consumes
     * `charge` consecutive MessageIds.  The next request must skip past the
     * reserved range; the server treats reuse of any reserved MessageId as a
     * protocol violation and silently FINs the TCP connection (which is
     * exactly the AVI failure mode reported by the tester -- first READ at
     * mid=5 with charge=4 reserved [5..8], so mid=6 for the next READ
     * collided and Samba closed us).  Always advance by charge, not by 1. */
    var id = this.msgId;
    this.msgId += charge;
    writeU64LE(h, 24, id);
    h.writeUInt32LE(0, 32);                   // Reserved
    h.writeUInt32LE(this.treeId >>> 0, 36);
    this.sessionId.copy(h, 40);
    // Signature (48..63) left zero
    return { buf: h, id: id };
};

/* Send header+body, optionally signed, register the callback. */
SmbConnection.prototype._send = function (command, body, creditCharge, cb) {
    if (this.dead) return cb(-1, null, null);
    var hdr = this._header(command, creditCharge);
    /* SESSION_SETUP requests are never signed: the server derives the session
     * key from the very NTLM message the request carries, so it has nothing to
     * check a signature against yet. Windows answers a signed one with
     * STATUS_INVALID_PARAMETER (github issue #83) and Samba with
     * `server signing = mandatory` drops the connection. Signing starts with
     * the first request after the session is up. */
    if (this.signing && this.signKey && command !== SMB2.SESSION_SETUP) {
        hdr.buf.writeUInt32LE(FLAGS_SIGNED, 16);
        var full = Buffer.concat([hdr.buf, body]);
        var sig = hmacSha256(this.signKey, full).slice(0, 16);
        sig.copy(hdr.buf, 48);
        var packet = Buffer.concat([hdr.buf, body]);
    } else {
        packet = Buffer.concat([hdr.buf, body]);
    }
    this.pending[hdr.id] = cb;
    this.lastSentCmd = command;
    log('SMB_SEND', { cmd: SMB2_NAME[command] || ('0x' + command.toString(16)),
                      mid: hdr.id, charge: creditCharge, bodyLen: body.length });
    var pfx = Buffer.alloc(4);
    pfx[0] = 0;
    pfx[1] = (packet.length >> 16) & 0xFF;
    pfx[2] = (packet.length >> 8) & 0xFF;
    pfx[3] = packet.length & 0xFF;
    try { this.socket.write(Buffer.concat([pfx, packet])); }
    catch (e) { this._die('write:' + e.message); }
};

/* ── connect: open socket, then NEGOTIATE → SESSION_SETUP → TREE_CONNECT ──── */
SmbConnection.prototype.connect = function (done) {
    var self = this;

    // Single-shot completion: a connect can only succeed or fail once, so guard
    // against the timer / 'error' / 'close' all racing to call back.
    var settled = false;
    function finish(err) {
        if (settled) return; settled = true;
        clearTimeout(timer);
        done && done(err);
    }
    // net.connect to a dead/filtered host:445 otherwise hangs for the OS TCP
    // timeout (minutes), so the HTTP POST just times out with no explanation.
    var timer = setTimeout(function () {
        log('SMB_CONNECT_TIMEOUT', self.host + ':' + self.port);
        self._die('connect timeout');
        finish(new Error('connect timed out to ' + self.host + ':' + self.port + ' (host/port/firewall?)'));
    }, 8000);

    this.socket = net.connect(this.port, this.host, function () {
        self.tcpOpen = true;
        log('SMB_TCP_OPEN', self.host + ':' + self.port);
        self._negotiate(function (err) {
            if (err) return finish(err);
            self._sessionSetup(function (err2) {
                if (err2) return finish(err2);
                self._treeConnect(finish);
            });
        });
    });
    this.socket.setNoDelay(true);
    this.socket.on('data', function (chunk) {
        self._take(chunk);
    });
    this.socket.on('error', function (e) { log('SMB_SOCK_ERR', e.message); self._die('sock:' + e.message); finish(e); });
    this.socket.on('close', function () { self._die('closed'); finish(new Error('connection closed before ready')); });
};

SmbConnection.prototype._negotiate = function (cb) {
    var self = this;
    var dialects = [0x0202, 0x0210];
    var body = Buffer.alloc(36 + dialects.length * 2);
    body.writeUInt16LE(36, 0);                       // StructureSize
    body.writeUInt16LE(dialects.length, 2);          // DialectCount
    body.writeUInt16LE(0x0001, 4);                   // SecurityMode = signing enabled
    body.writeUInt16LE(0, 6);                        // Reserved
    body.writeUInt32LE(0x00000004, 8);               // Capabilities = LARGE_MTU (multi-credit reads on 2.1)
    crypto.randomBytes(16).copy(body, 12);           // ClientGuid
    writeU64LE(body, 28, 0);                         // ClientStartTime
    for (var i = 0; i < dialects.length; i++) body.writeUInt16LE(dialects[i], 36 + i * 2);

    this._send(SMB2.NEGOTIATE, body, 1, function (status, hdr, resp) {
        if (status !== ST.SUCCESS) return cb(new Error('NEGOTIATE failed: ' + ntText(status)));
        self.dialect = resp.readUInt16LE(4);
        var securityMode = resp.readUInt16LE(2);
        self.signing = !!(securityMode & 0x0002); // server marks signing REQUIRED
        // MaxReadSize@32. Clamp our per-READ size to it so we never exceed the
        // server's limit (64 KiB on 2.0.2 → single-credit; larger on 2.1).
        self.maxRead = resp.readUInt32LE(32) || 65536;
        self.maxWrite = resp.readUInt32LE(36) || 65536;   // MaxWriteSize@36
        log('SMB_NEGOTIATE', { dialect: '0x' + self.dialect.toString(16), signingRequired: self.signing,
                               maxRead: self.maxRead, maxWrite: self.maxWrite });
        cb(null);
    });
};

/* NTLMSSP type 1 (negotiate). */
function ntlmType1() {
    var b = Buffer.alloc(32);
    asciiBytes('NTLMSSP\0').copy(b, 0);
    b.writeUInt32LE(1, 8);          // MessageType
    b.writeUInt32LE(NTLM_F, 12);    // NegotiateFlags
    // Domain + Workstation fields left zero
    return b;
}

/* Parse NTLMSSP type 2 (challenge): server challenge + target info blob. */
function parseNtlmType2(buf) {
    var serverChallenge = buf.slice(24, 32);
    var tiLen = buf.readUInt16LE(40);
    var tiOff = buf.readUInt32LE(44);
    var targetInfo = buf.slice(tiOff, tiOff + tiLen);
    return { challenge: serverChallenge, targetInfo: targetInfo };
}

/* Pull MsvAvTimestamp (AvId 0x07) out of target info if present. */
function findAvTimestamp(ti) {
    var p = 0;
    while (p + 4 <= ti.length) {
        var id = ti.readUInt16LE(p), len = ti.readUInt16LE(p + 2);
        if (id === 0x0000) break;          // MsvAvEOL
        if (id === 0x0007 && len === 8) return ti.slice(p + 4, p + 12);
        p += 4 + len;
    }
    return null;
}

/* OR `flag` into MsvAvFlags (AvId 0x06) inside target info, adding the pair
 * before MsvAvEOL if it isn't already there. Used to set the "MIC present"
 * bit (0x2) so servers that pin the authenticate message don't reject us. */
function setMsvAvFlag(ti, flag) {
    var p = 0, eol = ti.length;
    while (p + 4 <= ti.length) {
        var id = ti.readUInt16LE(p), len = ti.readUInt16LE(p + 2);
        if (id === 0x0000) { eol = p; break; }       // MsvAvEOL
        if (id === 0x0006 && len === 4) {            // MsvAvFlags already present
            var out = Buffer.alloc(ti.length); ti.copy(out);
            out.writeUInt32LE((out.readUInt32LE(p + 4) | flag) >>> 0, p + 4);
            return out;
        }
        p += 4 + len;
    }
    var pair = Buffer.alloc(8);
    pair.writeUInt16LE(0x0006, 0); pair.writeUInt16LE(4, 2); pair.writeUInt32LE(flag >>> 0, 4);
    return Buffer.concat([ti.slice(0, eol), pair, ti.slice(eol)]);
}

/* NTLMSSP type 3 (authenticate) + the derived session key. */
SmbConnection.prototype._buildNtlmType3 = function (challengeBuf) {
    var t2 = parseNtlmType2(challengeBuf);

    // NTLMv2 key material
    var ntHash    = md4(utf16le(this.pass));                                   // NT hash
    var idBytes   = utf16le((this.user || '').toUpperCase() + (this.domain || ''));
    var ntlmv2Key = hmacMd5(ntHash, idBytes);

    // "temp" / NTLMv2 client blob
    var clientChallenge = crypto.randomBytes(8);
    var ts = findAvTimestamp(t2.targetInfo);
    var haveTs = !!ts;                       // server sent a timestamp → emit a MIC
    if (!ts) { ts = Buffer.alloc(8, 0); }    // fall back to zero timestamp

    // When emitting a MIC we must flag it in the echoed AV pairs (bit 0x2).
    var targetInfo = haveTs ? setMsvAvFlag(t2.targetInfo, 0x00000002) : t2.targetInfo;

    var blob = Buffer.concat([
        bytes([0x01, 0x01, 0, 0, 0, 0, 0, 0]),  // RespType=1, HiRespType=1, Reserved
        ts,                                           // timestamp (FILETIME)
        clientChallenge,                              // 8 bytes
        bytes([0, 0, 0, 0]),                    // Reserved
        targetInfo,                                   // server's AV pairs, echoed (+MIC flag)
        bytes([0, 0, 0, 0])                     // Reserved
    ]);

    var ntProof = hmacMd5(ntlmv2Key, Buffer.concat([t2.challenge, blob]));
    var ntResp  = Buffer.concat([ntProof, blob]);
    // Spec: with a timestamp present, LM response is Z(24); otherwise LMv2.
    var lmResp  = haveTs
        ? Buffer.alloc(24, 0)
        : Buffer.concat([hmacMd5(ntlmv2Key, Buffer.concat([t2.challenge, clientChallenge])), clientChallenge]);
    var sessionKey = hmacMd5(ntlmv2Key, ntProof);   // ExportedSessionKey (no key exch)

    var domB = utf16le(this.domain);
    var userB = utf16le(this.user);
    var wsB   = utf16le('VLCTV');

    // Fixed part: 8 sig + 4 type + 6×8 fields + 4 flags + 8 version + 16 MIC = 88.
    var fixed = 88;
    function field(len, off) { var f = Buffer.alloc(8); f.writeUInt16LE(len, 0); f.writeUInt16LE(len, 2); f.writeUInt32LE(off, 4); return f; }

    var cur = fixed;
    var lmOff = cur; cur += lmResp.length;
    var ntOff = cur; cur += ntResp.length;
    var domOff = cur; cur += domB.length;
    var userOff = cur; cur += userB.length;
    var wsOff = cur; cur += wsB.length;
    // EncryptedRandomSessionKey: empty

    var hdr = Buffer.alloc(fixed);
    asciiBytes('NTLMSSP\0').copy(hdr, 0);
    hdr.writeUInt32LE(3, 8);                       // MessageType
    field(lmResp.length, lmOff).copy(hdr, 12);     // LmChallengeResponse
    field(ntResp.length, ntOff).copy(hdr, 20);     // NtChallengeResponse
    field(domB.length,  domOff).copy(hdr, 28);     // DomainName
    field(userB.length, userOff).copy(hdr, 36);    // UserName
    field(wsB.length,   wsOff).copy(hdr, 44);      // Workstation
    field(0,            cur).copy(hdr, 52);        // EncryptedRandomSessionKey (empty)
    hdr.writeUInt32LE(NTLM_F, 60);                 // NegotiateFlags
    // 64..71 Version = zeros, 72..87 MIC = zeros (filled below)

    var token = Buffer.concat([hdr, lmResp, ntResp, domB, userB, wsB]);

    // MIC = HMAC_MD5(ExportedSessionKey, type1 || type2 || type3-with-zero-MIC).
    if (haveTs) {
        var mic = hmacMd5(sessionKey, Buffer.concat([ntlmType1(), challengeBuf, token]));
        mic.copy(token, 72);
    }
    return { token: token, sessionKey: sessionKey };
};

/* NTLMSSP type 3 for an anonymous (guest) logon: empty NT response, a single
 * zero LM byte, and the ANONYMOUS flag. No session key, so no signing. */
SmbConnection.prototype._buildAnonymousType3 = function () {
    var lmResp = bytes([0x00]);   // Z(1) per MS-NLMP anonymous rule
    var ntResp = Buffer.alloc(0);
    var domB = Buffer.alloc(0), userB = Buffer.alloc(0), wsB = utf16le('VLCTV');
    var fixed = 72;
    function field(len, off) { var f = Buffer.alloc(8); f.writeUInt16LE(len, 0); f.writeUInt16LE(len, 2); f.writeUInt32LE(off, 4); return f; }
    var cur = fixed;
    var lmOff = cur; cur += lmResp.length;
    var ntOff = cur; cur += ntResp.length;
    var domOff = cur; cur += domB.length;
    var userOff = cur; cur += userB.length;
    var wsOff = cur; cur += wsB.length;

    var hdr = Buffer.alloc(fixed);
    asciiBytes('NTLMSSP\0').copy(hdr, 0);
    hdr.writeUInt32LE(3, 8);
    field(lmResp.length, lmOff).copy(hdr, 12);
    field(ntResp.length, ntOff).copy(hdr, 20);
    field(domB.length,  domOff).copy(hdr, 28);
    field(userB.length, userOff).copy(hdr, 36);
    field(wsB.length,   wsOff).copy(hdr, 44);
    field(0,            cur).copy(hdr, 52);
    hdr.writeUInt32LE((NTLM_F | NTLM_ANON) >>> 0, 60);
    return { token: Buffer.concat([hdr, lmResp, ntResp, domB, userB, wsB]) };
};

SmbConnection.prototype._sessionSetupRequest = function (token, cb) {
    var body = Buffer.alloc(24 + token.length);
    body.writeUInt16LE(25, 0);                 // StructureSize
    body.writeUInt8(0, 2);                     // Flags
    body.writeUInt8(this.signing ? 0x02 : 0x01, 3); // SecurityMode
    body.writeUInt32LE(0, 4);                  // Capabilities
    body.writeUInt32LE(0, 8);                  // Channel
    body.writeUInt16LE(64 + 24, 12);           // SecurityBufferOffset (from header start)
    body.writeUInt16LE(token.length, 14);      // SecurityBufferLength
    writeU64LE(body, 16, 0);                   // PreviousSessionId
    token.copy(body, 24);
    this._send(SMB2.SESSION_SETUP, body, 1, cb);
};

SmbConnection.prototype._sessionSetup = function (done) {
    var self = this;
    // Round 1: type1
    this._sessionSetupRequest(ntlmType1(), function (status, hdr, resp) {
        if (status !== ST.MORE_PROCESSING)
            return done(new Error('SESSION_SETUP r1 unexpected: ' + ntText(status)));
        // Server assigns SessionId here; use it for every subsequent request.
        hdr.copy(self.sessionId, 0, 40, 48);
        // SESSION_SETUP response: StructureSize(2), SessionFlags(2),
        // SecurityBufferOffset(2)@4, SecurityBufferLength(2)@6.
        var secOff = resp.readUInt16LE(4), secLen = resp.readUInt16LE(6);
        var challenge = resp.slice(secOff - 64, secOff - 64 + secLen);
        var t3;
        if (self.anonymous) {
            // Anonymous sessions have no key, so signing is off regardless of
            // what the server asked for (it'll simply reject if it insists).
            self.signing = false; self.signKey = null;
            t3 = self._buildAnonymousType3();
        } else {
            t3 = self._buildNtlmType3(challenge);
            // Signing key becomes available now; sign from the type3 request onward.
            self.signKey = t3.sessionKey;
        }
        self._sessionSetupRequest(t3.token, function (status2, hdr2, resp2) {
            if (status2 !== ST.SUCCESS)
                return done(new Error('Sign-in failed: ' + ntText(status2)));
            /* MS-SMB2 §3.2.5.1.3: for SMB 2.1+ on a non-anonymous, non-guest
             * session, the client SHOULD sign subsequent messages even when
             * the server's NEGOTIATE response only set SIGNING_ENABLED (not
             * SIGNING_REQUIRED).  Samba allows the first post-auth message
             * unsigned and then closes the TCP socket on the second, which
             * is exactly what we were seeing on AVI playback (first READ
             * succeeds, second READ kills the connection with no response).
             *
             * Read SMB2_SESSION_FLAGS from the response: bit 0x01 = IS_GUEST,
             * 0x02 = IS_NULL.  If neither is set and we have a session key,
             * sign from here on. */
            var sessionFlags = (resp2 && resp2.length >= 4) ? resp2.readUInt16LE(2) : 0;
            var isGuestOrNull = !!(sessionFlags & 0x0003);
            if (!self.anonymous && !isGuestOrNull && self.signKey) {
                self.signing = true;
            }
            log('SMB_AUTH_OK', { anonymous: self.anonymous,
                                  sessionFlags: '0x' + sessionFlags.toString(16),
                                  signing: self.signing });
            done(null);
        });
    });
};

SmbConnection.prototype._treeConnect = function (done) {
    var self = this;
    var unc = utf16le('\\\\' + this.host + '\\' + this.share);
    var body = Buffer.alloc(8 + unc.length);
    body.writeUInt16LE(9, 0);            // StructureSize
    body.writeUInt16LE(0, 2);            // Flags/Reserved
    body.writeUInt16LE(64 + 8, 4);       // PathOffset
    body.writeUInt16LE(unc.length, 6);   // PathLength
    unc.copy(body, 8);
    this._send(SMB2.TREE_CONNECT, body, 1, function (status, hdr) {
        if (status !== ST.SUCCESS) return done(new Error('Share "' + self.share + '" refused: ' + ntText(status)));
        self.treeId = hdr.readUInt32LE(36);
        log('SMB_TREE_OK', { share: self.share, treeId: self.treeId });
        done(null);
    });
};

/* Normalise an incoming /path into an SMB relative name (backslashes, no
 * leading slash). Empty → share root. */
function smbName(path) {
    var p = (path || '').replace(/^[\\/]+/, '').replace(/\//g, '\\');
    return p;
}

/* CREATE (open) — returns { fileId(Buffer16), size }. isDir picks the option;
 * access overrides the read-only DesiredAccess (a named pipe is written to),
 * disposition the FILE_OPEN default (a file being written is created or
 * overwritten: FILE_OVERWRITE_IF). */
var ACCESS_WRITE_FILE = 0x00100183;   // READ_DATA|WRITE_DATA|READ_ATTR|WRITE_ATTR|SYNCHRONIZE
var DISPOSITION_CREATE = 2;           // fails when the name is taken
var DISPOSITION_OVERWRITE_IF = 5;
SmbConnection.prototype.open = function (path, isDir, cb, access, disposition, extraOptions) {
    var name = utf16le(smbName(path));
    var body = Buffer.alloc(56 + Math.max(name.length, 1));
    body.writeUInt16LE(57, 0);            // StructureSize (fixed 56 + 1 var)
    body.writeUInt8(0, 2);                // SecurityFlags
    body.writeUInt8(0, 3);                // RequestedOplockLevel
    body.writeUInt32LE(2, 4);             // ImpersonationLevel = Impersonation
    writeU64LE(body, 8, 0);               // SmbCreateFlags
    writeU64LE(body, 16, 0);              // Reserved
    body.writeUInt32LE(access || 0x00100081, 24); // DesiredAccess: READ_DATA|READ_ATTR|SYNCHRONIZE
    body.writeUInt32LE(0, 28);            // FileAttributes
    body.writeUInt32LE(0x00000007, 32);   // ShareAccess: READ|WRITE|DELETE
    body.writeUInt32LE(disposition || 1, 36); // CreateDisposition = FILE_OPEN unless told otherwise
    body.writeUInt32LE((isDir ? 0x00000001 : 0x00000040) | (extraOptions || 0), 40); // DIRECTORY_FILE / NON_DIRECTORY_FILE (+ DELETE_ON_CLOSE)
    body.writeUInt16LE(64 + 56, 44);      // NameOffset
    body.writeUInt16LE(name.length, 46);  // NameLength
    body.writeUInt32LE(0, 48);            // CreateContextsOffset
    body.writeUInt32LE(0, 52);            // CreateContextsLength
    if (name.length) name.copy(body, 56);

    this._send(SMB2.CREATE, body, 1, function (status, hdr, resp) {
        if (status !== ST.SUCCESS) return cb(new Error('open "' + path + '": ' + ntText(status)));
        var size   = readU64LE(resp, 48);        // EndOfFile
        var fileId = resp.slice(64, 80);         // 16-byte FileId
        cb(null, { fileId: fileId, size: size, attrs: resp.readUInt32LE(56) });   // FileAttributes
    });
};

SmbConnection.prototype.close = function (fileId, cb) {
    var body = Buffer.alloc(24);
    body.writeUInt16LE(24, 0);
    body.writeUInt16LE(0, 2);
    body.writeUInt32LE(0, 4);
    fileId.copy(body, 8);
    this._send(SMB2.CLOSE, body, 1, function () { cb && cb(); });
};

/* Rename (move within the share): SET_INFO FileRenameInformation on a
 * handle opened with DELETE access.  newPath is from the share root.
 * An existing target is not replaced (the server answers a collision). */
SmbConnection.prototype.rename = function (path, newPath, isDir, cb) {
    var self = this;
    this.open(path, isDir, function (err, h) {
        if (err) return cb(err);
        var name = utf16le(smbName(newPath));
        var info = Buffer.alloc(20 + name.length);
        info.writeUInt8(0, 0);                // ReplaceIfExists = FALSE
        writeU64LE(info, 8, 0);               // RootDirectory
        info.writeUInt32LE(name.length, 16);  // FileNameLength
        name.copy(info, 20);
        var body = Buffer.alloc(32 + info.length);
        body.writeUInt16LE(33, 0);            // StructureSize
        body.writeUInt8(1, 2);                // InfoType = SMB2_0_INFO_FILE
        body.writeUInt8(10, 3);               // FileInfoClass = FileRenameInformation
        body.writeUInt32LE(info.length, 4);   // BufferLength
        body.writeUInt16LE(64 + 32, 8);       // BufferOffset
        body.writeUInt32LE(0, 12);            // AdditionalInformation
        h.fileId.copy(body, 16);
        info.copy(body, 32);
        self._send(SMB2.SET_INFO, body, 1, function (status) {
            self.close(h.fileId, function () {
                if (status !== ST.SUCCESS) return cb(new Error('rename "' + path + '": ' + ntText(status)));
                cb(null);
            });
        });
    }, ACCESS_DELETE, 1, OPT_OPEN_REPARSE_POINT);   // a link is renamed, not its target
};

/* QUERY_DIRECTORY loop → array of { name, isDir, size }. */
SmbConnection.prototype.list = function (path, done) {
    var self = this;
    this.open(path, true, function (err, dir) {
        if (err) return done(err);
        var out = [];
        var pattern = utf16le('*');

        function round(restart) {
            var body = Buffer.alloc(32 + pattern.length);
            body.writeUInt16LE(33, 0);                  // StructureSize
            body.writeUInt8(0x01, 2);                   // FileInformationClass = FileDirectoryInformation
            body.writeUInt8(restart ? 0x01 : 0x00, 3);  // Flags: RESTART_SCANS on first call
            body.writeUInt32LE(0, 4);                   // FileIndex
            dir.fileId.copy(body, 8);                   // FileId
            body.writeUInt16LE(64 + 32, 24);            // FileNameOffset
            body.writeUInt16LE(pattern.length, 26);     // FileNameLength
            body.writeUInt32LE(0x10000, 28);            // OutputBufferLength (64 KiB)
            pattern.copy(body, 32);

            self._send(SMB2.QUERY_DIRECTORY, body, 1, function (status, hdr, resp) {
                if (status === ST.NO_MORE_FILES) { self.close(dir.fileId); return done(null, out); }
                if (status !== ST.SUCCESS) { self.close(dir.fileId); return done(new Error('list: ' + ntText(status))); }
                var bufOff = resp.readUInt16LE(2) - 64;
                var bufLen = resp.readUInt32LE(4);
                parseDirInfo(resp.slice(bufOff, bufOff + bufLen), out);
                round(false);
            });
        }
        round(true);
    });
};

/* Parse FileDirectoryInformation entries (info class 1). */
function parseDirInfo(buf, out) {
    var p = 0;
    while (p < buf.length) {
        var next   = buf.readUInt32LE(p);
        var endOf  = readU64LE(buf, p + 40);          // EndOfFile (size)
        var attrs  = buf.readUInt32LE(p + 56);        // FileAttributes
        var nameLn = buf.readUInt32LE(p + 60);
        var name   = fromUtf16le(buf, p + 64, p + 64 + nameLn);
        if (name !== '.' && name !== '..') {
            var e = { name: name, isDir: !!(attrs & 0x10), size: (attrs & 0x10) ? 0 : endOf };
            // A junction or symbolic link on a Windows share: deleting a
            // folder must remove the link, never what it points at.
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) e.isLink = true;
            out.push(e);
        }
        if (next === 0) break;
        p += next;
    }
}

/* Single SMB2 READ at offset/length → Buffer (may be short, may be empty). */
SmbConnection.prototype.read = function (fileId, offset, length, cb) {
    var charge = Math.max(1, Math.ceil(length / 65536));
    var body = Buffer.alloc(49);
    body.writeUInt16LE(49, 0);            // StructureSize
    body.writeUInt8(0, 2);                // Padding
    body.writeUInt8(0, 3);                // Flags
    body.writeUInt32LE(length, 4);        // Length
    writeU64LE(body, 8, offset);          // Offset
    fileId.copy(body, 16);                // FileId
    body.writeUInt32LE(0, 32);            // MinimumCount
    body.writeUInt32LE(0, 36);            // Channel
    body.writeUInt32LE(0, 40);            // RemainingBytes
    body.writeUInt16LE(0, 44);            // ReadChannelInfoOffset
    body.writeUInt16LE(0, 46);            // ReadChannelInfoLength
    body.writeUInt8(0, 48);               // Buffer (1-byte pad)

    this._send(SMB2.READ, body, charge, function (status, hdr, resp) {
        if (status === ST.END_OF_FILE) return cb(null, Buffer.alloc(0));
        if (status !== ST.SUCCESS) return cb(new Error('read: ' + ntText(status)));
        // READ response: StructureSize(2), DataOffset(1)@2, Reserved(1),
        // DataLength(4)@4. DataOffset is from the SMB2 header start.
        var dataOff = resp.readUInt8(2) - 64;
        var dataLen = resp.readUInt32LE(4);
        cb(null, resp.slice(dataOff, dataOff + dataLen));
    });
};

/* Single SMB2 WRITE of `data` at offset → the count the server took.
 * `data` must fit the server's MaxWriteSize; putFile() cuts to size. */
SmbConnection.prototype.write = function (fileId, offset, data, cb) {
    var charge = Math.max(1, Math.ceil(data.length / 65536));
    var body = Buffer.alloc(48 + data.length);
    body.writeUInt16LE(49, 0);            // StructureSize (fixed 48 + 1 var)
    body.writeUInt16LE(64 + 48, 2);       // DataOffset, from the SMB2 header start
    body.writeUInt32LE(data.length, 4);   // Length
    writeU64LE(body, 8, offset);          // Offset
    fileId.copy(body, 16);                // FileId
    body.writeUInt32LE(0, 32);            // Channel
    body.writeUInt32LE(0, 36);            // RemainingBytes
    body.writeUInt16LE(0, 40);            // WriteChannelInfoOffset
    body.writeUInt16LE(0, 42);            // WriteChannelInfoLength
    body.writeUInt32LE(0, 44);            // Flags
    data.copy(body, 48);

    this._send(SMB2.WRITE, body, charge, function (status, hdr, resp) {
        if (status !== ST.SUCCESS) return cb(new Error('write: ' + ntText(status)));
        // WRITE response: StructureSize(2), Reserved(2), Count(4)@4.
        cb(null, resp.readUInt32LE(4));
    });
};

/* The whole of `data` as the file at `path`, created or overwritten, then
 * looked up again: cb(err, size on the share).  Written in pieces no
 * larger than the server's MaxWriteSize, each one waited for. */
SmbConnection.prototype.putFile = function (path, data, cb, onlyNew) {
    var self = this;
    this.open(path, false, function (err, file) {
        if (err) return cb(err);
        var pos = 0;
        function next() {
            if (pos >= data.length) {
                return self.close(file.fileId, function () {
                    self.open(path, false, function (e2, again) {
                        if (e2) return cb(null, -1);     // written, but can't be looked up again
                        self.close(again.fileId, function () { cb(null, again.size); });
                    });
                });
            }
            var piece = data.slice(pos, pos + Math.min(self.maxWrite, 1048576));
            self.write(file.fileId, pos, piece, function (we, count) {
                if (we) return self.close(file.fileId, function () { cb(we); });
                if (!(count > 0)) return self.close(file.fileId, function () { cb(new Error('write: the server took nothing')); });
                pos += count;
                next();
            });
        }
        next();
    }, ACCESS_WRITE_FILE, onlyNew ? DISPOSITION_CREATE : DISPOSITION_OVERWRITE_IF);
};

/* ── share list: NetrShareEnum over the srvsvc pipe ─────────────────────────
 *
 * SMB itself has no "list shares" command.  A client asks the server's
 * Server Service instead: tree-connect to IPC$, open the \srvsvc named pipe,
 * and speak DCE/RPC through it — a bind to the SRVSVC interface, then one
 * NetrShareEnum call (MS-SRVS 3.1.4.8).  Each RPC PDU goes out as an SMB2
 * IOCTL with FSCTL_PIPE_TRANSCEIVE, which writes the request and reads the
 * reply in one round trip; a reply that doesn't fit comes back with
 * STATUS_BUFFER_OVERFLOW or as several RPC fragments, and the rest is READ
 * off the pipe.  The request and reply are NDR-encoded by hand below. */
var FSCTL_PIPE_TRANSCEIVE = 0x0011C017;
var RPC_MAX_FRAG = 4280;              // what Windows and Samba both settle on

/* 16-byte DCE/RPC UUID + version: the first three fields are little-endian. */
function rpcSyntax(uuid, major, minor) {
    var h = uuid.replace(/-/g, '');
    var b = Buffer.alloc(20);
    b.writeUInt32LE(parseInt(h.slice(0, 8), 16), 0);
    b.writeUInt16LE(parseInt(h.slice(8, 12), 16), 4);
    b.writeUInt16LE(parseInt(h.slice(12, 16), 16), 6);
    for (var i = 0; i < 8; i++) b[8 + i] = parseInt(h.slice(16 + i * 2, 18 + i * 2), 16);
    b.writeUInt16LE(major, 16);
    b.writeUInt16LE(minor, 18);
    return b;
}
var SRVSVC_SYNTAX = rpcSyntax('4b324fc8-1670-01d3-1278-5a47bf6ee188', 3, 0);
var NDR_SYNTAX    = rpcSyntax('8a885d04-1ceb-11c9-9fe8-08002b104860', 2, 0);

/* Common 16-byte RPC header; frag_length is filled in from the body. */
function rpcPdu(ptype, callId, body) {
    var h = Buffer.alloc(16);
    h[0] = 5; h[1] = 0;                  // rpc_vers 5.0
    h[2] = ptype;
    h[3] = 0x03;                         // PFC_FIRST_FRAG | PFC_LAST_FRAG
    h[4] = 0x10;                         // data rep: little-endian, ASCII, IEEE
    h.writeUInt16LE(16 + body.length, 8);
    h.writeUInt16LE(0, 10);              // auth_length
    h.writeUInt32LE(callId, 12);
    return Buffer.concat([h, body]);
}

function rpcBind() {
    var b = Buffer.alloc(12 + 44);
    b.writeUInt16LE(RPC_MAX_FRAG, 0);    // max_xmit_frag
    b.writeUInt16LE(RPC_MAX_FRAG, 2);    // max_recv_frag
    b.writeUInt32LE(0, 4);               // assoc_group_id
    b[8] = 1;                            // one presentation context
    b.writeUInt16LE(0, 12);              // p_cont_id
    b[14] = 1;                           // one transfer syntax
    SRVSVC_SYNTAX.copy(b, 16);
    NDR_SYNTAX.copy(b, 36);
    return rpcPdu(11, 1, b);             // 11 = bind
}

/* NDR conformant varying string (wchar_t*), padded to 4 bytes. */
function ndrString(str) {
    var chars = utf16le(str + '\0');
    var n = chars.length / 2;
    var pad = (4 - (chars.length % 4)) % 4;
    var b = Buffer.alloc(12 + chars.length + pad);
    b.writeUInt32LE(n, 0);               // max_count
    b.writeUInt32LE(0, 4);               // offset
    b.writeUInt32LE(n, 8);               // actual_count
    chars.copy(b, 12);
    return b;
}

/* NetrShareEnum(ServerName, InfoStruct{ Level 1, empty container },
 * PreferedMaximumLength = MAX, ResumeHandle = 0). */
function rpcShareEnumRequest(host) {
    var stub = Buffer.concat([
        u32s(0x00020000),                // ServerName: unique pointer referent
        ndrString('\\\\' + host),
        u32s(1, 1,                       // Level, union switch
             0x00020004,                 // -> SHARE_INFO_1_CONTAINER
             0, 0,                       //    EntriesRead, Buffer = NULL
             0xFFFFFFFF,                 // PreferedMaximumLength
             0x00020008, 0)              // ResumeHandle -> 0
    ]);
    var hdr = Buffer.alloc(8);
    hdr.writeUInt32LE(stub.length, 0);   // alloc_hint
    hdr.writeUInt16LE(0, 4);             // p_cont_id
    hdr.writeUInt16LE(15, 6);            // opnum 15 = NetrShareEnum
    return rpcPdu(0, 2, Buffer.concat([hdr, stub]));   // 0 = request
}
function u32s() {
    var b = Buffer.alloc(arguments.length * 4);
    for (var i = 0; i < arguments.length; i++) b.writeUInt32LE(arguments[i] >>> 0, i * 4);
    return b;
}

/* Split a byte stream of RPC PDUs into them.  Returns { pdus, rest, last }:
 * last is true once a PDU carrying PFC_LAST_FRAG has arrived. */
function rpcSplit(buf) {
    var pdus = [], p = 0, last = false;
    while (buf.length - p >= 16) {
        var len = buf.readUInt16LE(p + 8);
        if (len < 16 || buf.length - p < len) break;
        var pdu = buf.slice(p, p + len);
        pdus.push(pdu);
        if (pdu[3] & 0x02) last = true;
        p += len;
    }
    return { pdus: pdus, rest: buf.slice(p), last: last };
}

/* Pull the SHARE_INFO_1 array out of a NetrShareEnum reply's stub data. */
function parseShareEnum(stub) {
    var p = 0;
    function u32() { var v = stub.readUInt32LE(p); p += 4; return v; }
    function str() {
        var max = u32(); u32(); var n = u32();
        if (n > max || p + n * 2 > stub.length) throw new Error('bad NDR string');
        var s = fromUtf16le(stub, p, p + n * 2).replace(/\0+$/, '');
        p += n * 2;
        p += (4 - (p % 4)) % 4;
        return s;
    }
    u32(); u32();                        // Level, union switch
    if (!u32()) return [];               // container pointer
    var count = u32();
    if (!u32() || !count) return [];     // Buffer pointer
    if (u32() !== count) throw new Error('bad share array');
    var rows = [];
    for (var i = 0; i < count; i++) rows.push({ namePtr: u32(), type: u32(), remarkPtr: u32() });
    for (var j = 0; j < count; j++) {
        rows[j].name   = rows[j].namePtr   ? str() : '';
        rows[j].remark = rows[j].remarkPtr ? str() : '';
    }
    return rows;
}

/* FSCTL_PIPE_TRANSCEIVE: write `input` to the pipe, read up to maxOut back.
 * cb(err, data, more) — more is true on STATUS_BUFFER_OVERFLOW, meaning the
 * pipe holds more of the reply than fitted. */
SmbConnection.prototype.transceive = function (fileId, input, maxOut, cb) {
    var body = Buffer.alloc(56 + input.length);
    body.writeUInt16LE(57, 0);            // StructureSize
    body.writeUInt32LE(FSCTL_PIPE_TRANSCEIVE, 4);
    fileId.copy(body, 8);
    body.writeUInt32LE(64 + 56, 24);      // InputOffset
    body.writeUInt32LE(input.length, 28); // InputCount
    body.writeUInt32LE(0, 32);            // MaxInputResponse
    body.writeUInt32LE(0, 36);            // OutputOffset
    body.writeUInt32LE(0, 40);            // OutputCount
    body.writeUInt32LE(maxOut, 44);       // MaxOutputResponse
    body.writeUInt32LE(0x00000001, 48);   // Flags: SMB2_0_IOCTL_IS_FSCTL
    input.copy(body, 56);
    this._send(SMB2.IOCTL, body, 1, function (status, hdr, resp) {
        if (status !== ST.SUCCESS && status !== ST.BUFFER_OVERFLOW)
            return cb(new Error('srvsvc: ' + ntText(status)));
        // IOCTL response: OutputOffset(4)@32, OutputCount(4)@36, from header start.
        var off = resp.readUInt32LE(32) - 64, len = resp.readUInt32LE(36);
        cb(null, resp.slice(off, off + len), status === ST.BUFFER_OVERFLOW);
    });
};

/* One RPC call on the open pipe → the reply's PDUs, however many fragments
 * and SMB round trips it took. */
SmbConnection.prototype.rpcCall = function (fileId, pdu, cb) {
    var self = this;
    this.transceive(fileId, pdu, RPC_MAX_FRAG * 2, function (err, data, more) {
        if (err) return cb(err);
        var got = [], buf = data;
        (function drain() {
            var sp = rpcSplit(buf);
            got = got.concat(sp.pdus);
            buf = sp.rest;
            if (sp.last && !more) return cb(null, got);
            self.read(fileId, 0, RPC_MAX_FRAG * 2, function (e2, chunk) {
                if (e2) return cb(e2);
                if (!chunk.length) return cb(new Error('srvsvc: reply cut short'));
                // A READ that filled the buffer may still leave bytes behind.
                more = chunk.length >= RPC_MAX_FRAG * 2;
                buf = Buffer.concat([buf, chunk]);
                drain();
            });
        })();
    });
};

/* The disk shares this server lists: [{ name, remark }], sorted by name.
 * Needs a connection whose tree is IPC$.  Hidden and administrative shares
 * (C$, ADMIN$, print$ …) are left out — they aren't where anyone keeps
 * films, and a TV remote shouldn't be offered them. */
SmbConnection.prototype.listShares = function (done) {
    var self = this;
    this.open('srvsvc', false, function (err, pipe) {
        if (err) return done(new Error('srvsvc: ' + err.message));
        function finish(e, v) { self.close(pipe.fileId); done(e, v); }
        self.rpcCall(pipe.fileId, rpcBind(), function (e1, ack) {
            if (e1) return finish(e1);
            if (!ack.length || ack[0][2] !== 12) return finish(new Error('srvsvc: bind refused'));
            self.rpcCall(pipe.fileId, rpcShareEnumRequest(self.host), function (e2, pdus) {
                if (e2) return finish(e2);
                var stubs = [];
                for (var i = 0; i < pdus.length; i++) {
                    var pdu = pdus[i];
                    if (pdu[2] === 3) return finish(new Error('srvsvc: call rejected (0x' +
                        pdu.readUInt32LE(24).toString(16) + ')'));          // fault
                    if (pdu[2] !== 2) return finish(new Error('srvsvc: unexpected reply'));
                    stubs.push(pdu.slice(24, pdu.readUInt16LE(8) - pdu.readUInt16LE(10)));
                }
                var stub = Buffer.concat(stubs);
                var werr = stub.length >= 4 ? stub.readUInt32LE(stub.length - 4) : 0;
                if (werr) return finish(new Error('srvsvc: server error 0x' + werr.toString(16)));
                var rows;
                try { rows = parseShareEnum(stub); }
                catch (e3) { return finish(new Error('srvsvc: ' + e3.message)); }
                var shares = rows.filter(function (r) {
                    // STYPE_DISKTREE only, and not STYPE_SPECIAL / a $ name.
                    return (r.type & 0x0FFFFFFF) === 0 && !(r.type & 0x80000000) &&
                           r.name && !/\$$/.test(r.name);
                }).map(function (r) { return { name: r.name, remark: r.remark }; });
                shares.sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
                finish(null, shares);
            });
        });
    }, 0x0012019F);   // GENERIC read + write on the pipe
};

/* ============================================================================
 * SMB1 ("NT LM 0.12", CIFS), for a server that speaks nothing newer (issue
 * #232): a router with a USB disk, an old NAS.  Such a server closes the
 * connection on an SMB2 NEGOTIATE.  Same surface as SmbConnection (connect,
 * list, open, read, write, putFile, close, listShares) so nothing above the
 * connection knows which one it has.  Framing, NTLMSSP, the srvsvc share list
 * and the socket handling are SmbConnection's own.  No signing: a server that
 * requires it on SMB1 is refused with a message that says so.
 * ==========================================================================*/
var SMB1 = {
    CLOSE: 0x04, TRANS: 0x25, READ_ANDX: 0x2E, WRITE_ANDX: 0x2F, TRANS2: 0x32, FIND_CLOSE2: 0x34,
    NEGOTIATE: 0x72, SESSION_SETUP_ANDX: 0x73, TREE_CONNECT_ANDX: 0x75, NT_CREATE_ANDX: 0xA2,
    RENAME: 0x07
};
var SMB1_NAME = {};
(function () { for (var k in SMB1) SMB1_NAME[SMB1[k]] = k; })();
var SMB1_FLAGS2 = 0xC001;          // UNICODE | NT_STATUS | LONG_NAMES
var SMB1_FLAGS2_EXT_SEC = 0x0800;  // EXTENDED_SECURITY
var CAP1 = { UNICODE: 0x4, LARGE_FILES: 0x8, NT_SMBS: 0x10, STATUS32: 0x40, LARGE_READX: 0x4000,
             LARGE_WRITEX: 0x8000, EXTENDED_SECURITY: 0x80000000 };
var SMB1_CHUNK = 61440;            // per READ_ANDX / WRITE_ANDX: what every SMB1 server takes
var SMB1_DIALECT = 0x0100;         // logged as "NT1"
var ST_NO_SUCH_FILE = 0xC000000F;

/* An old server that never took up NT status codes answers with a DOS error
 * class and code instead.  The ones that matter, as the NT status they mean. */
function smb1Status(raw, nt) {
    if (nt || raw === 0) return raw >>> 0;
    var cls = raw & 0xFF, code = (raw >>> 16) & 0xFFFF;
    if (cls === 1) {                                   // ERRDOS
        if (code === 2)  return 0xC0000034;            // file not found
        if (code === 3)  return 0xC000003A;            // path not found
        if (code === 5)  return 0xC0000022;            // access denied
        if (code === 18) return ST.NO_MORE_FILES;
        if (code === 32) return 0xC0000043;            // sharing violation
        if (code === 234) return ST.BUFFER_OVERFLOW;   // more data
    }
    if (cls === 2) {                                   // ERRSRV
        if (code === 2)  return 0xC000006D;            // bad password
        if (code === 4)  return 0xC0000022;            // access
        if (code === 6)  return 0xC00000CC;            // no such share
    }
    return (0xC0000000 | (cls << 16) | code) >>> 0;    // unknown, but not success
}

function Smb1Connection(opts) {
    SmbConnection.call(this, opts);
    this.mid = 0;
    this.uid = 0;
    this.tid = 0;
    this.ntStatus = true;
    this.extSec = true;
    this.maxBuffer = 4356;
    this.serverCaps = 0;
    this.serverKey = 0;
    this.dialectName = 'NT1';
}
Smb1Connection.prototype._take = SmbConnection.prototype._take;
Smb1Connection.prototype._frame = SmbConnection.prototype._frame;
Smb1Connection.prototype.connect = SmbConnection.prototype.connect;
Smb1Connection.prototype._buildNtlmType3 = SmbConnection.prototype._buildNtlmType3;
Smb1Connection.prototype._buildAnonymousType3 = SmbConnection.prototype._buildAnonymousType3;
Smb1Connection.prototype.putFile = SmbConnection.prototype.putFile;
Smb1Connection.prototype.rpcCall = SmbConnection.prototype.rpcCall;
Smb1Connection.prototype.listShares = SmbConnection.prototype.listShares;

Smb1Connection.prototype._die = function (why) {
    if (this.dead) return;
    this.dead = true;
    log('SMB_DEAD', { why: why, smb1: true, lastSent: SMB1_NAME[this.lastSentCmd] || ('0x' + (this.lastSentCmd || 0).toString(16)),
                      pendingCount: Object.keys(this.pending).length });
    var p = this.pending; this.pending = {};
    for (var k in p) try { p[k](-1, null, null, 0); } catch (e) {}
    try { if (this.socket) this.socket.destroy(); } catch (e) {}
};

/* A reply: cb(status, msg, words, bytesOffset), words a slice of msg. */
Smb1Connection.prototype._dispatch = function (msg) {
    if (msg.length < 35 || msg[0] !== 0xFF || msg[1] !== 0x53 || msg[2] !== 0x4D || msg[3] !== 0x42) {
        log('SMB1_RECV_ODD', { len: msg.length, first: msg.length ? msg[0] : -1 });
        return;
    }
    var cmd = msg[4];
    var status = smb1Status(msg.readUInt32LE(5), this.ntStatus);
    var mid = msg.readUInt16LE(30);
    var wc = msg[32];
    var words = msg.slice(33, 33 + wc * 2);
    var bytesOff = 33 + wc * 2 + 2;
    log('SMB1_RECV', { cmd: SMB1_NAME[cmd] || ('0x' + cmd.toString(16)), mid: mid, status: ntHex(status) +
                       (ntName(status) ? ' ' + ntName(status) : ''), len: msg.length });
    var cb = this.pending[mid];
    if (!cb) return;
    delete this.pending[mid];
    cb(status, msg, words, bytesOff);
};

/* Header, words and bytes in one message; returns the MID it went out with. */
Smb1Connection.prototype._send = function (cmd, words, data, cb) {
    if (this.dead) { cb(-1, null, null, 0); return -1; }
    this.mid = (this.mid % 0xFFFE) + 1;
    var mid = this.mid;
    var h = Buffer.alloc(32);
    h.writeUInt32BE(0xFF534D42, 0);
    h[4] = cmd;
    h[9] = 0x18;                                             // CASE_INSENSITIVE | CANONICALIZED_PATHS
    h.writeUInt16LE(SMB1_FLAGS2 | (this.extSec ? SMB1_FLAGS2_EXT_SEC : 0), 10);
    h.writeUInt16LE(this.tid, 24);
    h.writeUInt16LE(0x5445, 26);                             // PID
    h.writeUInt16LE(this.uid, 28);
    h.writeUInt16LE(mid, 30);
    var wc = Buffer.alloc(1); wc[0] = words.length / 2;
    var bc = Buffer.alloc(2); bc.writeUInt16LE(data.length, 0);
    var packet = Buffer.concat([h, wc, words, bc, data]);
    var pfx = Buffer.alloc(4);
    pfx[1] = (packet.length >> 16) & 0xFF; pfx[2] = (packet.length >> 8) & 0xFF; pfx[3] = packet.length & 0xFF;
    this.pending[mid] = cb;
    this.lastSentCmd = cmd;
    log('SMB1_SEND', { cmd: SMB1_NAME[cmd] || ('0x' + cmd.toString(16)), mid: mid, len: packet.length });
    try { this.socket.write(Buffer.concat([pfx, packet])); }
    catch (e) { this._die('write:' + e.message); }
    return mid;
};

/* Offset of a field within the bytes, counted from the header start, padded up. */
function smb1Pad(at, to) { return (to - (at % to)) % to; }
function andX(words) { words[0] = 0xFF; words[1] = 0; words.writeUInt16LE(0, 2); return words; }
function u64Split(n) { return { lo: n % 4294967296 >>> 0, hi: Math.floor(n / 4294967296) >>> 0 }; }

Smb1Connection.prototype._negotiate = function (cb) {
    var self = this;
    var dialect = Buffer.concat([bytes([0x02]), asciiBytes('NT LM 0.12'), bytes([0])]);
    this._send(SMB1.NEGOTIATE, Buffer.alloc(0), dialect, function (status, msg, w, bo) {
        if (status !== ST.SUCCESS) return cb(new Error('SMB1 NEGOTIATE failed: ' + ntText(status)));
        if (w.length < 34 || w.readUInt16LE(0) === 0xFFFF)
            return cb(new Error('SMB1 NEGOTIATE: the server offers no dialect Tessel speaks (NT LM 0.12)'));
        var secMode = w[2];
        self.maxBuffer = w.readUInt32LE(7) || 4356;
        self.serverKey = w.readUInt32LE(15);
        self.serverCaps = w.readUInt32LE(19) >>> 0;
        var chLen = w[33];
        self.ntStatus = !!(self.serverCaps & CAP1.STATUS32);
        self.extSec = !!(self.serverCaps & CAP1.EXTENDED_SECURITY);
        var data = msg.slice(bo, bo + msg.readUInt16LE(bo - 2));
        self.challenge = self.extSec ? null : data.slice(0, chLen);
        self.dialect = SMB1_DIALECT;
        self.maxRead  = (self.serverCaps & CAP1.LARGE_READX)  ? SMB1_CHUNK : Math.min(SMB1_CHUNK, self.maxBuffer - 64);
        self.maxWrite = (self.serverCaps & CAP1.LARGE_WRITEX) ? SMB1_CHUNK : Math.min(SMB1_CHUNK, self.maxBuffer - 72);
        log('SMB1_NEGOTIATE', { maxBuffer: self.maxBuffer, caps: '0x' + self.serverCaps.toString(16), extendedSecurity: self.extSec,
                                userLevel: !!(secMode & 0x01), signingRequired: !!(secMode & 0x08),
                                maxRead: self.maxRead, maxWrite: self.maxWrite });
        if (secMode & 0x08)
            return cb(new Error('the server requires SMB1 signing, which Tessel does not do: allow SMB2 or SMB3 on the server, or turn signing off for SMB1'));
        if (self.maxRead < 512) return cb(new Error('SMB1: the server buffer is too small (' + self.maxBuffer + ' bytes)'));
        cb(null);
    });
};

/* Our capabilities in SESSION_SETUP. */
Smb1Connection.prototype._caps = function () {
    return (CAP1.UNICODE | CAP1.LARGE_FILES | CAP1.NT_SMBS | CAP1.STATUS32 | CAP1.LARGE_READX | CAP1.LARGE_WRITEX |
            (this.extSec ? CAP1.EXTENDED_SECURITY : 0)) >>> 0;
};

/* SESSION_SETUP_ANDX with an NTLMSSP blob (extended security). */
Smb1Connection.prototype._setupExt = function (blob, cb) {
    var w = andX(Buffer.alloc(24));
    w.writeUInt16LE(SMB1_CHUNK + 1024, 4);       // MaxBufferSize, ours
    w.writeUInt16LE(2, 6);                       // MaxMpxCount
    w.writeUInt16LE(0, 8);                       // VcNumber
    w.writeUInt32LE(this.serverKey >>> 0, 10);   // SessionKey
    w.writeUInt16LE(blob.length, 14);            // SecurityBlobLength
    w.writeUInt32LE(this._caps(), 20);
    var at = 32 + 1 + 24 + 2 + blob.length;
    var data = Buffer.concat([blob, Buffer.alloc(smb1Pad(at, 2)), utf16le('Tizen\0'), utf16le('Tessel\0')]);
    this._send(SMB1.SESSION_SETUP_ANDX, w, data, cb);
};

Smb1Connection.prototype._sessionSetup = function (done) {
    var self = this;
    if (!this.extSec) return this._sessionSetupPlain(done);
    this._setupExt(ntlmType1(), function (status, msg, w, bo) {
        if (status !== ST.MORE_PROCESSING)
            return done(new Error('SESSION_SETUP r1 unexpected: ' + ntText(status)));
        self.uid = msg.readUInt16LE(28);
        var blob = msg.slice(bo, bo + w.readUInt16LE(6));
        // A raw NTLMSSP reply, or one wrapped in SPNEGO: the challenge from its signature on.
        var at = -1;
        for (var i = 0; i + 8 <= blob.length; i++) {
            if (blob[i] === 0x4E && blob[i + 1] === 0x54 && blob[i + 2] === 0x4C && blob[i + 3] === 0x4D &&
                blob[i + 4] === 0x53 && blob[i + 5] === 0x53 && blob[i + 6] === 0x50 && blob[i + 7] === 0) { at = i; break; }
        }
        if (at < 0) return done(new Error('SESSION_SETUP: no NTLM challenge in the reply'));
        var t3 = self.anonymous ? self._buildAnonymousType3() : self._buildNtlmType3(blob.slice(at));
        self._setupExt(t3.token, function (status2, msg2, w2) {
            if (status2 !== ST.SUCCESS) return done(new Error('Sign-in failed: ' + ntText(status2)));
            self.uid = msg2.readUInt16LE(28);
            log('SMB_AUTH_OK', { smb1: true, anonymous: self.anonymous, guest: !!(w2.length >= 6 && (w2.readUInt16LE(4) & 1)) });
            done(null);
        });
    });
};

/* SESSION_SETUP_ANDX without extended security: the challenge came with
 * NEGOTIATE; NTLMv2 and LMv2 answers, or empty ones for a guest. */
Smb1Connection.prototype._sessionSetupPlain = function (done) {
    var self = this;
    var oem = Buffer.alloc(0), uni = Buffer.alloc(0);
    var user = this.anonymous ? '' : this.user, domain = this.anonymous ? '' : this.domain;
    if (!this.anonymous) {
        var key = hmacMd5(md4(utf16le(this.pass)), utf16le((this.user || '').toUpperCase() + (this.domain || '')));
        var ts = Buffer.alloc(8), t = u64Split((Date.now() + 11644473600000) * 10000);
        ts.writeUInt32LE(t.lo, 0); ts.writeUInt32LE(t.hi, 4);
        var cc = crypto.randomBytes(8);
        var blob = Buffer.concat([bytes([1, 1, 0, 0, 0, 0, 0, 0]), ts, cc, Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(4)]);
        uni = Buffer.concat([hmacMd5(key, Buffer.concat([this.challenge, blob])), blob]);
        var lc = crypto.randomBytes(8);
        oem = Buffer.concat([hmacMd5(key, Buffer.concat([this.challenge, lc])), lc]);
    }
    var w = andX(Buffer.alloc(26));
    w.writeUInt16LE(SMB1_CHUNK + 1024, 4);
    w.writeUInt16LE(2, 6);
    w.writeUInt16LE(0, 8);
    w.writeUInt32LE(this.serverKey >>> 0, 10);
    w.writeUInt16LE(oem.length, 14);
    w.writeUInt16LE(uni.length, 16);
    w.writeUInt32LE(this._caps(), 22);
    var at = 32 + 1 + 26 + 2 + oem.length + uni.length;
    var data = Buffer.concat([oem, uni, Buffer.alloc(smb1Pad(at, 2)),
                              utf16le(user + '\0'), utf16le(domain + '\0'), utf16le('Tizen\0'), utf16le('Tessel\0')]);
    this._send(SMB1.SESSION_SETUP_ANDX, w, data, function (status, msg, w2) {
        if (status !== ST.SUCCESS) return done(new Error('Sign-in failed: ' + ntText(status)));
        self.uid = msg.readUInt16LE(28);
        log('SMB_AUTH_OK', { smb1: true, extendedSecurity: false, anonymous: self.anonymous,
                             guest: !!(w2.length >= 6 && (w2.readUInt16LE(4) & 1)) });
        done(null);
    });
};

Smb1Connection.prototype._treeConnect = function (done) {
    var self = this;
    var w = andX(Buffer.alloc(8));
    w.writeUInt16LE(0, 4);                       // Flags
    w.writeUInt16LE(1, 6);                       // PasswordLength: one zero byte
    var data = Buffer.concat([bytes([0]), utf16le('\\\\' + this.host + '\\' + this.share + '\0'), asciiBytes('?????\0')]);
    this._send(SMB1.TREE_CONNECT_ANDX, w, data, function (status, msg) {
        if (status !== ST.SUCCESS) return done(new Error('Share "' + self.share + '" refused: ' + ntText(status)));
        self.tid = msg.readUInt16LE(24);
        log('SMB_TREE_OK', { share: self.share, treeId: self.tid, smb1: true });
        done(null);
    });
};

/* NT_CREATE_ANDX → { fileId (the FID), size }.  Same arguments as SmbConnection.open. */
Smb1Connection.prototype.open = function (path, isDir, cb, access, disposition, extraOptions) {
    var name = utf16le('\\' + smbName(path));
    var w = andX(Buffer.alloc(48));
    w.writeUInt16LE(name.length, 5);                          // NameLength
    w.writeUInt32LE(0, 7);                                    // Flags
    w.writeUInt32LE(0, 11);                                   // RootDirectoryFID
    w.writeUInt32LE((access || 0x00100081) >>> 0, 15);       // DesiredAccess
    w.writeUInt32LE(0x80, 27);                                // ExtFileAttributes: NORMAL
    w.writeUInt32LE(0x07, 31);                                // ShareAccess: READ|WRITE|DELETE
    w.writeUInt32LE(disposition || 1, 35);                    // CreateDisposition
    w.writeUInt32LE((isDir ? 0x01 : 0x40) | (extraOptions || 0), 39); // CreateOptions
    w.writeUInt32LE(2, 43);                                   // ImpersonationLevel
    var at = 32 + 1 + 48 + 2;
    var data = Buffer.concat([Buffer.alloc(smb1Pad(at, 2)), name, bytes([0, 0])]);
    this._send(SMB1.NT_CREATE_ANDX, w, data, function (status, msg, w2) {
        if (status !== ST.SUCCESS) return cb(new Error('open "' + path + '": ' + ntText(status)));
        cb(null, { fileId: w2.readUInt16LE(5), size: readU64LE(w2, 55), attrs: w2.readUInt32LE(43) });   // ExtFileAttributes
    });
};

Smb1Connection.prototype.close = function (fid, cb) {
    var w = Buffer.alloc(6);
    w.writeUInt16LE(fid, 0);
    w.writeUInt32LE(0xFFFFFFFF, 2);              // leave the modification time alone
    this._send(SMB1.CLOSE, w, Buffer.alloc(0), function () { cb && cb(); });
};

Smb1Connection.prototype.read = function (fid, offset, length, cb) {
    var o = u64Split(offset);
    var w = andX(Buffer.alloc(24));
    w.writeUInt16LE(fid, 4);
    w.writeUInt32LE(o.lo, 6);
    w.writeUInt16LE(length & 0xFFFF, 10);        // MaxCountOfBytesToReturn
    w.writeUInt16LE(0, 12);                      // MinCount
    w.writeUInt32LE((length >>> 16) & 0xFFFF, 14); // MaxCountHigh (CAP_LARGE_READX)
    w.writeUInt16LE(0, 18);                      // Remaining
    w.writeUInt32LE(o.hi, 20);                   // OffsetHigh
    this._send(SMB1.READ_ANDX, w, Buffer.alloc(0), function (status, msg, w2) {
        if (status === ST.END_OF_FILE) return cb(null, Buffer.alloc(0));
        if (status !== ST.SUCCESS && status !== ST.BUFFER_OVERFLOW) return cb(new Error('read: ' + ntText(status)));
        var len = w2.readUInt16LE(10) + (w2.length >= 16 ? w2.readUInt16LE(14) * 65536 : 0);
        var off = w2.readUInt16LE(12);
        cb(null, msg.slice(off, off + len));
    });
};

Smb1Connection.prototype.write = function (fid, offset, data, cb) {
    var o = u64Split(offset);
    var w = andX(Buffer.alloc(28));
    w.writeUInt16LE(fid, 4);
    w.writeUInt32LE(o.lo, 6);
    w.writeUInt32LE(0, 10);                      // Timeout
    w.writeUInt16LE(0, 14);                      // WriteMode
    w.writeUInt16LE(0, 16);                      // Remaining
    w.writeUInt16LE((data.length >>> 16) & 0xFFFF, 18);
    w.writeUInt16LE(data.length & 0xFFFF, 20);
    w.writeUInt16LE(32 + 1 + 28 + 2 + 1, 22);    // DataOffset, after one pad byte
    w.writeUInt32LE(o.hi, 24);
    this._send(SMB1.WRITE_ANDX, w, Buffer.concat([bytes([0]), data]), function (status, msg, w2) {
        if (status !== ST.SUCCESS) return cb(new Error('write: ' + ntText(status)));
        cb(null, w2.readUInt16LE(4) + (w2.length >= 10 ? w2.readUInt16LE(8) * 65536 : 0));
    });
};

/* A TRANS or TRANS2 request (setup words, a name for TRANS, parameters,
 * data) and its reply, which may come in more than one message:
 * cb(status, params, data). */
Smb1Connection.prototype._trans = function (cmd, setup, name, params, data, maxParam, maxData, cb) {
    var self = this;
    var w = Buffer.alloc(28 + setup.length * 2);
    var at = 32 + 1 + w.length + 2;
    var namePad = name.length ? smb1Pad(at, 2) : 0;
    var paramAt = at + namePad + name.length; paramAt += smb1Pad(paramAt, 4);
    var dataAt = paramAt + params.length;     dataAt += smb1Pad(dataAt, 4);
    w.writeUInt16LE(params.length, 0);           // TotalParameterCount
    w.writeUInt16LE(data.length, 2);             // TotalDataCount
    w.writeUInt16LE(maxParam, 4);
    w.writeUInt16LE(Math.min(maxData, 0xFFFF), 6);
    w.writeUInt16LE(params.length, 18);          // ParameterCount
    w.writeUInt16LE(params.length ? paramAt : 0, 20);
    w.writeUInt16LE(data.length, 22);            // DataCount
    w.writeUInt16LE(data.length ? dataAt : 0, 24);
    w[26] = setup.length;                        // SetupCount
    for (var i = 0; i < setup.length; i++) w.writeUInt16LE(setup[i], 28 + i * 2);
    var body = Buffer.alloc(dataAt + data.length - at);
    name.copy(body, namePad);
    params.copy(body, paramAt - at);
    data.copy(body, dataAt - at);

    var gotP = null, gotD = null, seenP = 0, seenD = 0, mid;
    function onReply(status, msg, rw) {
        if (status !== ST.SUCCESS && status !== ST.BUFFER_OVERFLOW) return cb(status, null, null);
        if (rw.length < 20) return cb(0xC000000D, null, null);
        var tp = rw.readUInt16LE(0), td = rw.readUInt16LE(2);
        var pc = rw.readUInt16LE(6), po = rw.readUInt16LE(8), pd = rw.readUInt16LE(10);
        var dc = rw.readUInt16LE(12), dof = rw.readUInt16LE(14), dd = rw.readUInt16LE(16);
        if (!gotP) { gotP = Buffer.alloc(tp); gotD = Buffer.alloc(td); }
        msg.copy(gotP, pd, po, po + pc); msg.copy(gotD, dd, dof, dof + dc);
        seenP += pc; seenD += dc;
        if (seenP >= gotP.length && seenD >= gotD.length) return cb(status, gotP, gotD);
        self.pending[mid] = onReply;             // the rest comes under the same MID
    }
    mid = this._send(cmd, w, body, onReply);
};

/* The pipe call srvsvc's share list goes over: TRANS / TransactNmPipe. */
Smb1Connection.prototype.transceive = function (fid, input, maxOut, cb) {
    this._trans(SMB1.TRANS, [0x0026, fid], utf16le('\\PIPE\\\0'), Buffer.alloc(0), input, 0, maxOut,
                function (status, p, d) {
        if (status !== ST.SUCCESS && status !== ST.BUFFER_OVERFLOW) return cb(new Error('srvsvc: ' + ntText(status)));
        cb(null, d, status === ST.BUFFER_OVERFLOW);
    });
};

/* The name of the last entry of a FileDirectoryInformation run, to go on from. */
function lastDirInfoName(buf) {
    var p = 0, name = '';
    while (p + 64 <= buf.length) {
        var next = buf.readUInt32LE(p), len = buf.readUInt32LE(p + 60);
        name = fromUtf16le(buf, p + 64, p + 64 + len);
        if (!next) break;
        p += next;
    }
    return name;
}

/* TRANS2 FIND_FIRST2 / FIND_NEXT2 → [{ name, isDir, size }], like SmbConnection.list. */
/* SMB_COM_RENAME: old and new name, each from the share root. */
Smb1Connection.prototype.rename = function (path, newPath, isDir, cb) {
    var w = Buffer.alloc(2);
    w.writeUInt16LE(0x0016, 0);                               // SearchAttributes: hidden, system, directory
    var at = 32 + 1 + 2 + 2;                                  // where the data starts
    var oldName = utf16le('\\' + smbName(path) + '\0');
    var parts = [bytes([0x04])];
    at += 1;
    var pad1 = smb1Pad(at, 2); parts.push(Buffer.alloc(pad1)); at += pad1;
    parts.push(oldName); at += oldName.length;
    parts.push(bytes([0x04])); at += 1;
    var pad2 = smb1Pad(at, 2); parts.push(Buffer.alloc(pad2));
    parts.push(utf16le('\\' + smbName(newPath) + '\0'));
    this._send(SMB1.RENAME, w, Buffer.concat(parts), function (status) {
        if (status !== ST.SUCCESS) return cb(new Error('rename "' + path + '": ' + ntText(status)));
        cb(null);
    });
};

Smb1Connection.prototype.list = function (path, done) {
    var self = this;
    var dir = smbName(path);
    var pattern = utf16le((dir ? '\\' + dir : '') + '\\*\0');
    var out = [];
    var LEVEL = 0x0101;                          // SMB_FIND_FILE_DIRECTORY_INFO: SMB2's layout
    var first = Buffer.alloc(12);
    first.writeUInt16LE(0x0016, 0);              // SearchAttributes: hidden, system, directory
    first.writeUInt16LE(512, 2);                 // SearchCount
    first.writeUInt16LE(0x0002, 4);              // Flags: CLOSE_AT_EOS
    first.writeUInt16LE(LEVEL, 6);
    var rounds = 0;
    this._trans(SMB1.TRANS2, [0x0001], Buffer.alloc(0), Buffer.concat([first, pattern]), Buffer.alloc(0), 10, 0xFFFF,
                function step(status, p, d) {
        if (status === ST_NO_SUCH_FILE || status === ST.NO_MORE_FILES) return done(null, out);
        if (status !== ST.SUCCESS) return done(new Error('list: ' + ntText(status)));
        var isFirst = rounds++ === 0;
        var sid = isFirst ? p.readUInt16LE(0) : self.sid;
        if (isFirst) self.sid = sid;
        var count = p.readUInt16LE(isFirst ? 2 : 0), end = p.readUInt16LE(isFirst ? 4 : 2);
        parseDirInfo(d, out);
        if (end || !count || rounds > 1000) return done(null, out);
        var last = lastDirInfoName(d);
        var next = Buffer.alloc(12);
        next.writeUInt16LE(sid, 0);
        next.writeUInt16LE(512, 2);
        next.writeUInt16LE(LEVEL, 4);
        next.writeUInt32LE(0, 6);                // ResumeKey
        next.writeUInt16LE(0x000A, 10);          // CLOSE_AT_EOS | CONTINUE_FROM_LAST
        self._trans(SMB1.TRANS2, [0x0002], Buffer.alloc(0), Buffer.concat([next, utf16le(last + '\0')]), Buffer.alloc(0),
                    8, 0xFFFF, step);
    });
};

/* ── rename and delete (Settings → Manage files on shares) ────────────────
 * A file or an empty folder is opened with DELETE access and
 * FILE_DELETE_ON_CLOSE; the server removes it when the handle closes.
 * Same call on SMB2 and SMB1 (NT_CREATE_ANDX takes the same options).
 * Afterwards it is looked up again: still there means the server refused
 * (read-only file, folder not empty, no rights).
 *
 * Links: a junction or directory symlink on a Windows share carries
 * FILE_ATTRIBUTE_REPARSE_POINT.  It is removed as itself, opened with
 * FILE_OPEN_REPARSE_POINT so the link goes and not what it points at, and
 * never descended into.  Samba does not show its symlinks as such over
 * SMB, so there a linked folder looks like any folder (the help text of
 * the setting says so). */
var ACCESS_DELETE = 0x00110080;          // DELETE|READ_ATTR|SYNCHRONIZE
var OPT_DELETE_ON_CLOSE = 0x00001000;
var OPT_OPEN_REPARSE_POINT = 0x00200000;
var FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
function smbRemoveOne(c, path, isDir, cb) {
    // FILE_OPEN_REPARSE_POINT always: a link goes as itself, and the flag
    // is ignored for anything that is not a link.
    c.open(path, isDir, function (err, h) {
        if (err) return cb(err);
        c.close(h.fileId, function () {
            c.open(path, isDir, function (e2, again) {
                if (e2) return cb(null);                  // gone
                c.close(again.fileId, function () {
                    cb(new Error('the server kept "' + path + '"' + (isDir ? ' (folder not empty?)' : ' (read-only or in use?)')));
                });
            }, 0, 1, OPT_OPEN_REPARSE_POINT);
        });
    }, ACCESS_DELETE, 1, OPT_DELETE_ON_CLOSE | OPT_OPEN_REPARSE_POINT);
}
/* What path itself is, read without following a link: cb(err, attrs). */
function smbAttrs(c, path, isDir, cb) {
    c.open(path, isDir, function (err, h) {
        if (err) return cb(err);
        c.close(h.fileId, function () { cb(null, h.attrs || 0); });
    }, 0, 1, OPT_OPEN_REPARSE_POINT);
}
/* A folder with everything in it, depth first; cb(err, count removed).
 * isLink: the listing said this entry is a link (unknown at the top,
 * where it is asked of the server first). */
function smbRemoveTree(c, path, isDir, cb, isLink) {
    if (!isDir || isLink) return smbRemoveOne(c, path, isDir, function (e) { cb(e, e ? 0 : 1); });
    if (isLink === undefined) {
        return smbAttrs(c, path, true, function (err, attrs) {
            if (err) return cb(err, 0);
            smbRemoveTree(c, path, true, cb, !!(attrs & FILE_ATTRIBUTE_REPARSE_POINT));
        });
    }
    c.list(path, function (err, entries) {
        if (err) return cb(err, 0);
        var i = 0, count = 0;
        function next() {
            if (i >= entries.length) {
                return smbRemoveOne(c, path, true, function (e) { cb(e, count + (e ? 0 : 1)); });
            }
            var e = entries[i++];
            smbRemoveTree(c, path.replace(/\/+$/, '') + '/' + e.name, e.isDir, function (e2, n) {
                count += n;
                if (e2) return cb(e2, count);
                next();
            }, !!e.isLink);
        }
        next();
    });
}

/* A new name for a file or folder, in the folder it is in.  Refuses
 * names a share can't hold and anything that would move it elsewhere. */
function smbRenameTarget(path, newName) {
    newName = String(newName || '').replace(/^\s+|\s+$/g, '');
    if (!newName || newName === '.' || newName === '..' || /[\\\/:*?"<>|\x00-\x1f]/.test(newName)) return null;
    var dir = String(path).replace(/[\\\/]+$/, '').replace(/[\\\/][^\\\/]*$/, '');
    return dir + '/' + newName;
}

/* ── which one to use ───────────────────────────────────────────────────── */
/* Servers that answered only to SMB1, by host and port, so the next connect
 * goes there first instead of waiting for SMB2 to be turned away again. */
var smb1Hosts = {};
function hostKey(o) { return (o.host || '') + ':' + (o.port || 445); }

/* A connection, SMB2 where the server has it, SMB1 where it closes on (or
 * cannot answer) the SMB2 NEGOTIATE.  cb(err, c); onCreate(c) sees each
 * connection made, so the registry can hold it while it connects. */
function openConnection(opts, cb, onCreate) {
    function attempt(Kind, done) {
        var c = new Kind(opts);
        if (onCreate) onCreate(c);
        c.connect(function (err) {
            if (err) try { c._die('connect failed'); } catch (e) {}
            done(err, c);
        });
    }
    function smb1(why, firstErr) {
        log('SMB1_TRY', { host: opts.host, why: why });
        attempt(Smb1Connection, function (e1, c1) {
            if (!e1) { smb1Hosts[hostKey(opts)] = true; return cb(null, c1); }
            // Neither: the SMB2 failure says more, unless SMB1 got as far as a sign-in.
            if (firstErr && !c1.dialect) return cb(firstErr, c1);
            cb(e1, c1);
        });
    }
    if (smb1Hosts[hostKey(opts)]) {
        return attempt(Smb1Connection, function (e1, c1) {
            if (!e1 || c1.dialect) return cb(e1 || null, c1);
            delete smb1Hosts[hostKey(opts)];
            attempt(SmbConnection, cb);
        });
    }
    attempt(SmbConnection, function (err, c) {
        if (!err) return cb(null, c);
        // The TCP connection was there, but no SMB2 dialect came of it.
        if (c.tcpOpen && !c.dialect) return smb1(err.message, err);
        cb(err, c);
    });
}

/* ============================================================================
 * Connection registry — one live connection keyed by host|share. Re-used
 * across list/stream so we pay the negotiate/auth cost once.
 * ==========================================================================*/
var conns = {};
function connKey(o) { return (o.host || '') + '|' + (o.share || ''); }

function getConn(creds, cb) {
    var key = connKey(creds);
    var c = conns[key];
    if (c && !c.dead) return cb(null, c);
    openConnection(creds, function (err, c2) {
        if (err) { if (conns[key] === c2) delete conns[key]; return cb(err); }
        conns[key] = c2;
        cb(null, c2);
    }, function (made) { conns[key] = made; });
}

/* The credentials each server last connected with, keyed by the app's server
 * id ('' is the first server), so list/stream only have to name the server:
 * ?srv=<id>, or nothing for the first one — which is all an app from before
 * multiple servers ever sends. */
var credsById = {};
function credsFor(query) { return credsById[(query && query.srv) || ''] || null; }

/* ============================================================================
 * HTTP surface
 * ==========================================================================*/
var CT = {
    mkv: 'video/x-matroska', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
    avi: 'video/x-msvideo', webm: 'video/webm', ts: 'video/mp2t', m2ts: 'video/mp2t',
    flv: 'video/x-flv', wmv: 'video/x-ms-wmv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
    mp3: 'audio/mpeg', flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4',
    ogg: 'audio/ogg', wav: 'audio/wav', opus: 'audio/opus',
    // sidecar subtitles the web side fetches as text
    srt: 'text/plain; charset=utf-8', vtt: 'text/vtt; charset=utf-8',
    ass: 'text/plain; charset=utf-8', ssa: 'text/plain; charset=utf-8',
    smi: 'text/plain; charset=utf-8', sami: 'text/plain; charset=utf-8'
};
function contentType(path) {
    var ext = (path.split('.').pop() || '').toLowerCase();
    return CT[ext] || 'application/octet-stream';
}
function cors(res, code, type, extra, req) {
    var allowHeaders = (req && req.headers && req.headers['access-control-request-headers']) ?
        req.headers['access-control-request-headers'] : 'Content-Type, Range';
    var h = {
        'Content-Type': type,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': allowHeaders,
        // Without this a cross-origin page can't read how big a ranged
        // reply's file is.
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Access-Control-Allow-Private-Network': 'true',
        'Cache-Control': 'no-store'
    };
    if (extra) for (var k in extra) h[k] = extra[k];
    res.writeHead(code, h);
}
function sendJson(res, code, obj) { cors(res, code, 'application/json'); res.end(JSON.stringify(obj)); }

function handleConnect(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var creds;
        try { creds = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        log('CONNECT_REQ', { host: creds.host, port: creds.port || 445, share: creds.share,
                             user: creds.anonymous ? '(guest)' : (creds.user || ''),
                             domain: creds.domain || '', pass: creds.pass ? creds.pass.length + ' chars' : 'none' });
        if (!creds.host || !creds.share) {
            log('CONNECT_REJECTED', 'host and share required');
            return sendJson(res, 400, { ok: false, error: 'host and share required' });
        }
        // Drop any stale connection for this share so creds changes take effect.
        var key = connKey(creds);
        if (conns[key]) { try { conns[key]._die('reconnect'); } catch (e) {} delete conns[key]; }
        // Wrap so a synchronous throw (e.g. a missing runtime API) returns an
        // error to the client immediately instead of bubbling to the uncaught
        // handler and leaving the request to time out.
        try {
            getConn(creds, function (err, c) {
                if (err) { log('CONNECT_FAIL', err.message); return sendJson(res, 502, { ok: false, error: err.message }); }
                credsById[creds.id || ''] = creds;
                var dialect = c.dialectName || ('0x' + c.dialect.toString(16));
                log('CONNECT_OK', { dialect: dialect, signing: c.signing });
                sendJson(res, 200, { ok: true, dialect: dialect, signing: c.signing });
            });
        } catch (e) {
            log('CONNECT_THREW', e && e.message);
            sendJson(res, 500, { ok: false, error: 'service error: ' + (e && e.message) });
        }
    });
}

/* List the shares on a server, for the Settings form.  A connection of its
 * own, to IPC$, closed again straight after: it must not replace the one the
 * browser streams from, and the share it would be keyed by isn't known yet —
 * that's the point of asking. */
function handleShares(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var creds;
        try { creds = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        if (!creds.host) return sendJson(res, 400, { ok: false, error: 'host required' });
        log('SHARES_REQ', { host: creds.host, port: creds.port || 445,
                            user: creds.anonymous ? '(guest)' : (creds.user || '') });
        var opts = {};
        for (var k in creds) opts[k] = creds[k];
        opts.share = 'IPC$';
        try {
            openConnection(opts, function (err, c) {
                if (err) { log('SHARES_FAIL', err.message); return sendJson(res, 502, { ok: false, error: err.message }); }
                c.listShares(function (e2, shares) {
                    c._die('done');
                    if (e2) { log('SHARES_FAIL', e2.message); return sendJson(res, 502, { ok: false, error: e2.message }); }
                    log('SHARES_OK', { count: shares.length });
                    sendJson(res, 200, { ok: true, shares: shares });
                });
            });
        } catch (e) {
            log('SHARES_THREW', e && e.message);
            sendJson(res, 500, { ok: false, error: 'service error: ' + (e && e.message) });
        }
    });
}

function handleList(req, res, query) {
    var creds = credsFor(query);
    if (!creds) return sendJson(res, 409, { ok: false, error: 'not connected' });
    var path = query.path || '';
    getConn(creds, function (err, c) {
        if (err) return sendJson(res, 502, { ok: false, error: err.message });
        c.list(path, function (e2, entries) {
            if (e2) return sendJson(res, 502, { ok: false, error: e2.message });
            entries.sort(function (a, b) {
                if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
            });
            sendJson(res, 200, { ok: true, path: path, entries: entries });
        });
    });
}

var WRITE_MAX_BYTES = 8 * 1024 * 1024;   // a backup is kilobytes; a debug log at most a few MB

/* POST /smb/write?srv=<id> { path, text } — the text, UTF-8, as the file at
 * path on the share, created or overwritten (issue #132: a USB stick
 * doesn't keep what the TV writes on it; a share does). */
/* onlyNew (POST /smb/new): a file that isn't there yet.  The server itself
 * refuses a name that is taken, so nothing is ever written over; the answer
 * then says exists.  A route of its own rather than a flag: a service from
 * before it answers 404 instead of overwriting. */
function handleWrite(req, res, query, onlyNew) {
    var creds = credsFor(query);
    if (!creds) return sendJson(res, 409, { ok: false, error: 'not connected' });
    var raw = '', over = false;
    req.on('data', function (c) { if (over) return; raw += c; if (raw.length > WRITE_MAX_BYTES) over = true; });
    req.on('end', function () {
        if (over) return sendJson(res, 413, { ok: false, error: 'too large' });
        var q;
        try { q = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        if (!q.path || typeof q.text !== 'string') return sendJson(res, 400, { ok: false, error: 'path and text required' });
        var data = utf8Bytes(q.text);
        getConn(creds, function (err, c) {
            if (err) return sendJson(res, 502, { ok: false, error: err.message });
            c.putFile(q.path, data, function (e2, size) {
                if (e2) {
                    log('SMB_WRITE_FAIL', { path: q.path, error: e2.message });
                    return sendJson(res, 502, { ok: false, error: e2.message,
                                                exists: !!onlyNew && /STATUS_OBJECT_NAME_COLLISION/.test(e2.message) });
                }
                log('SMB_WRITE_OK', { path: q.path, bytes: data.length, size: size });
                sendJson(res, 200, { ok: true, path: q.path, size: size });
            }, !!onlyNew);
        });
    });
}

/* Rename and delete answer only while the page says Settings → Manage
 * files on shares is on (POST /smb/fileops {on}).  Off when the service
 * starts; the page tells it again when it is refused. */
var fileOpsOn = false;
function handleFileOps(req, res) {
    var raw = '';
    req.on('data', function (c) { if (raw.length < 1024) raw += c; });
    req.on('end', function () {
        var q;
        try { q = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        fileOpsOn = q.on === true;
        log('SMB_FILEOPS', { on: fileOpsOn });
        sendJson(res, 200, { ok: true, on: fileOpsOn });
    });
}
function refuseFileOps(res) {
    return sendJson(res, 403, { ok: false, off: true, error: 'Manage files on shares is off' });
}

/* POST /smb/delete {path, isDir}: the file, or the folder and all in it. */
function handleDelete(req, res, query) {
    if (!fileOpsOn) return refuseFileOps(res);
    var creds = credsFor(query);
    if (!creds) return sendJson(res, 409, { ok: false, error: 'not connected' });
    var raw = '';
    req.on('data', function (c) { if (raw.length < 65536) raw += c; });
    req.on('end', function () {
        var q;
        try { q = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        var path = String(q.path || '');
        // Never the share's root itself.
        if (!path.replace(/[\\/]+/g, '')) return sendJson(res, 400, { ok: false, error: 'path required' });
        getConn(creds, function (err, c) {
            if (err) return sendJson(res, 502, { ok: false, error: err.message });
            smbRemoveTree(c, path, !!q.isDir, function (e2, n) {
                if (e2) { log('SMB_DELETE_FAIL', { path: path, removed: n, error: e2.message }); return sendJson(res, 502, { ok: false, removed: n, error: e2.message }); }
                log('SMB_DELETE_OK', { path: path, removed: n });
                sendJson(res, 200, { ok: true, removed: n });
            });
        });
    });
}

/* POST /smb/rename {path, isDir, newName}: renamed in the same folder. */
function handleRename(req, res, query) {
    if (!fileOpsOn) return refuseFileOps(res);
    var creds = credsFor(query);
    if (!creds) return sendJson(res, 409, { ok: false, error: 'not connected' });
    var raw = '';
    req.on('data', function (c) { if (raw.length < 65536) raw += c; });
    req.on('end', function () {
        var q;
        try { q = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        var path = String(q.path || '');
        if (!path.replace(/[\\/]+/g, '')) return sendJson(res, 400, { ok: false, error: 'path required' });
        var target = smbRenameTarget(path, q.newName);
        if (!target) return sendJson(res, 400, { ok: false, error: 'bad name' });
        getConn(creds, function (err, c) {
            if (err) return sendJson(res, 502, { ok: false, error: err.message });
            c.rename(path, target, !!q.isDir, function (e2) {
                if (e2) { log('SMB_RENAME_FAIL', { path: path, to: target, error: e2.message }); return sendJson(res, 502, { ok: false, error: e2.message }); }
                log('SMB_RENAME_OK', { path: path, to: target });
                sendJson(res, 200, { ok: true, path: target });
            });
        });
    });
}

var READ_CHUNK = 256 * 1024;   // per SMB2 READ; CreditCharge ≤ 4

/* Reverted: SMB file-handle caching across HTTP Range requests broke
 * AVPlay's prepareAsync on AVI inputs (failed with "Unknown error" ~11 s
 * after av().open()).  Going back to the per-HTTP-request open/close
 * pattern while we add service-side log surfacing so the next attempt
 * can be diagnosed properly.  See task #12. */

function handleStream(req, res, query) {
    var creds = credsFor(query);
    if (!creds) { cors(res, 409, 'text/plain'); return res.end('not connected'); }
    var path = query.path || '';
    getConn(creds, function (err, c) {
        if (err) { cors(res, 502, 'text/plain'); return res.end(err.message); }
        c.open(path, false, function (e2, file) {
            if (e2) { cors(res, 404, 'text/plain'); return res.end(e2.message); }
            var size = file.size;

            // Parse Range: bytes=start-end
            var start = 0, end = size - 1, partial = false;
            var range = req.headers.range;
            if (range) {
                var m = /bytes=(\d*)-(\d*)/.exec(range);
                if (m) {
                    partial = true;
                    if (m[1] !== '') start = parseInt(m[1], 10);
                    if (m[2] !== '') end   = parseInt(m[2], 10);
                    if (m[1] === '' && m[2] !== '') { start = size - parseInt(m[2], 10); end = size - 1; } // suffix range
                }
            }
            // A range may run past the end ("the first MB" of a 2 KB file);
            // it means up to the end.  Unclamped, Content-Length promised
            // bytes that never came and the client saw a broken reply.
            if (start < 0) start = 0;
            if (end >= size) end = size - 1;
            if (start > end || start >= size) {
                c.close(file.fileId);
                cors(res, 416, 'text/plain', { 'Content-Range': 'bytes */' + size });
                return res.end();
            }
            var length = end - start + 1;
            var headers = {
                'Accept-Ranges': 'bytes',
                'Content-Length': String(length),
                'Content-Type': contentType(path)
            };
            if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
            cors(res, partial ? 206 : 200, headers['Content-Type'], headers);

            var pos = start, remaining = length, aborted = false, done = false;
            /* One line when a stream starts and one when it ends, with how far it
             * got and why it stopped, so a film that breaks off shows whether the
             * player left, the share failed a read, or neither (issue #233). */
            var name = smbName(path).split('\\').pop();
            log('STREAM_START', { file: name, from: start, bytes: length });
            streamStarted();
            function finish(why) {
                if (done) return; done = true;
                c.close(file.fileId);
                log('STREAM_END', { file: name, why: why, sent: pos - start, of: length });
                streamEnded();
            }
            req.on('close', function () { aborted = true; finish('player closed'); });

            function pump() {
                if (aborted) return finish('player closed');
                if (remaining <= 0) { finish('done'); return res.end(); }
                // Never exceed the server's MaxReadSize, or a 2.0.2 server (64 KiB,
                // single-credit) rejects the over-large multi-credit READ.
                var want = Math.min(READ_CHUNK, c.maxRead, remaining);
                c.read(file.fileId, pos, want, function (re, data) {
                    if (aborted) return finish('player closed');
                    if (re)            { finish('read failed: ' + (re.message || re)); try { res.end(); } catch (e) {} return; }
                    if (!data.length)  { finish('end of file early'); res.end(); return; }
                    pos += data.length; remaining -= data.length;
                    var ok = res.write(data);
                    if (ok) pump();
                    else res.once('drain', pump);   // respect backpressure
                });
            }
            pump();
        });
    });
}

/* ── local relay: TV-local files, served to the transcode server ─────────────
 *
 * Files on a USB drive are physically at the TV, so the transcode box can't
 * reach them the way it reaches the SMB share — which is why USB files never
 * got the surround / unsupported-codec treatment.  This listener closes that
 * gap by turning the relationship around: the TV serves, the box fetches.
 *
 * Deliberately a SECOND http.Server rather than another route on the loopback
 * one.  The loopback server carries the SMB endpoints, and those hold the
 * user's share credentials — none of that should become reachable from the LAN
 * just because someone wants to play a USB file.  This one only knows how to
 * read a file.
 *
 * Three things gate it, all of which must hold:
 *   - the app armed it (POST /local/enable over loopback, which the LAN
 *     listener does not route, so only the app on this TV can arm it);
 *   - the request carries the random key the app minted;
 *   - the path sits under one of the roots tizen.filesystem itself resolved.
 * Disarmed, the socket isn't even open.
 * ------------------------------------------------------------------------ */
var LOCAL_PORT  = 8128;
var localKey    = '';    // '' = disarmed
var localRoots  = [];    // absolute path prefixes we may read from
var localServer = null;

/* Constant-time-ish compare so the key can't be probed a character at a time. */
function localKeyOK(k) {
    k = String(k || '');
    if (!localKey || k.length !== localKey.length) return false;
    var diff = 0;
    for (var i = 0; i < localKey.length; i++) diff |= localKey.charCodeAt(i) ^ k.charCodeAt(i);
    return diff === 0;
}

/* Turn the requested path into an absolute path we're allowed to read, or null.
 * Accepts the file:// URIs the app already carries around as well as bare
 * paths.  The query parser has already percent-decoded once, so we don't decode
 * again here — a second pass would let a doubly-encoded path smuggle characters
 * past this check.  Traversal is rejected outright rather than normalised away;
 * there's no legitimate '..' in a path that came from tizen.filesystem. */
function underLocalRoot(s) {
    for (var j = 0; j < localRoots.length; j++) {
        var r = localRoots[j];
        if (s === r || s.indexOf(r + '/') === 0) return true;
    }
    return false;
}
function localResolve(p) {
    var s = String(p || '');
    s = s.replace(/^file:\/\//, '');
    if (!s || s.charAt(0) !== '/' || s.indexOf('\0') >= 0) return null;
    var parts = s.split('/');
    for (var i = 0; i < parts.length; i++) if (parts[i] === '..') return null;
    if (underLocalRoot(s)) return s;
    // The same drive can be reachable under two names (a mount point and a
    // link to it), and the root and the file need not have been spelled the
    // same way. Compare where they really are before refusing. The roots got
    // the same treatment when they were armed.
    var real = localRealpath(s);
    if (real && real !== s && underLocalRoot(real)) return real;
    return null;
}
function localRealpath(p) {
    try { return String(fs.realpathSync(p)); } catch (e) { return ''; }
}

/* The address to advertise to the transcode server. os.networkInterfaces() is
 * the honest answer — asking the web layer for the TV's IP means guessing which
 * of the several Tizen APIs this firmware actually implements, and the process
 * that's doing the listening already knows. */
function lanAddress() {
    var ifs, best = '';
    try { ifs = os.networkInterfaces() || {}; } catch (e) { return ''; }
    for (var name in ifs) {
        var list = ifs[name] || [];
        for (var i = 0; i < list.length; i++) {
            var a = list[i];
            if (!a || a.internal) continue;
            if (a.family !== 'IPv4' && a.family !== 4) continue;
            if (!best) best = a.address;
            if (/^(eth|en)/.test(name)) return a.address;   // wired wins over wlan
        }
    }
    return best;
}

function localURL() {
    var ip = lanAddress();
    return ip ? 'http://' + ip + ':' + LOCAL_PORT : '';
}

/* GET/HEAD /local/stream?path=…&key=… — the only thing on the LAN listener. */
function handleLocalStream(req, res, query) {
    // Every refusal is logged: the box only reports that its probe failed, so
    // the reason has to be readable on this side (GET /smb/debug/logs).
    if (!localKeyOK(query.key)) { log('LOCAL_BAD_KEY', peerIp(req)); cors(res, 403, 'text/plain'); return res.end('forbidden'); }
    var path = localResolve(query.path);
    if (!path) {
        log('LOCAL_REJECT', { path: query.path, roots: localRoots });
        cors(res, 403, 'text/plain'); return res.end('path not allowed');
    }

    var st;
    try { st = fs.statSync(path); } catch (e) {
        var why = (e && (e.code || e.message)) || 'error';
        log('LOCAL_STAT_ERR', { path: path, error: why });
        cors(res, 404, 'text/plain'); return res.end('not found (' + why + ')');
    }
    if (!st.isFile()) { cors(res, 404, 'text/plain'); return res.end('not a file'); }
    sendFileRange(req, res, path, st.size);
}

/* The file at path, whole or the Range asked for. */
function sendFileRange(req, res, path, size) {

    var start = 0, end = size - 1, partial = false;
    var range = req.headers.range;
    if (range) {
        var m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
            partial = true;
            if (m[1] !== '') start = parseInt(m[1], 10);
            if (m[2] !== '') end   = parseInt(m[2], 10);
            if (m[1] === '' && m[2] !== '') { start = size - parseInt(m[2], 10); end = size - 1; }
        }
    }
    if (start < 0) start = 0;
    if (end >= size) end = size - 1;
    if (start > end || start >= size) {
        cors(res, 416, 'text/plain', { 'Content-Range': 'bytes */' + size });
        return res.end();
    }

    var headers = {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        'Content-Type': contentType(path)
    };
    if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    cors(res, partial ? 206 : 200, headers['Content-Type'], headers);
    if (req.method === 'HEAD') return res.end();

    // createReadStream handles backpressure and closes the fd on both ends.
    var stream = fs.createReadStream(path, { start: start, end: end });
    stream.on('error', function (e) { log('LOCAL_READ_ERR', e && e.message); try { res.end(); } catch (e2) {} });
    req.on('close', function () { try { stream.destroy(); } catch (e) {} });
    stream.pipe(res);
}

/* ── USB drives the web layer can't read (issue #237) ─────────────
 * An ext4 disk on an S95B is listed by tizen.filesystem, but listFiles on it
 * never answers.  Node's fs reads the same mount, so the page asks here
 * instead: GET /local/list?path=…, GET /local/file?path=… and GET /local/fs?path=… on the
 * loopback listener only (the LAN one routes /local/stream alone).  Only a
 * path on a drive under MOUNTS_DIR is read; a link that leads off that
 * drive is not followed. */
var MOUNTS_DIR = '/opt/media';
var DRIVE_LIST_MAX = 5000;
function driveOf(p) {
    var s = String(p || '').replace(/^file:\/\//, '').replace(/\/+$/, '');
    if (!s || s.indexOf('\0') >= 0 || s.length > 4096) return null;
    if (s.indexOf(MOUNTS_DIR + '/') !== 0) return null;
    var parts = s.split('/');
    for (var i = 0; i < parts.length; i++) if (parts[i] === '..' || parts[i] === '.') return null;
    var rest = s.slice(MOUNTS_DIR.length + 1);
    var name = rest.split('/')[0];
    if (!name) return null;
    return { path: s, root: MOUNTS_DIR + '/' + name };
}
/* The real place of p, when it is still on its own drive; else ''. */
function onDrive(d) {
    var realRoot = localRealpath(d.root), real = localRealpath(d.path);
    if (!realRoot || !real) return '';
    return (real === realRoot || real.indexOf(realRoot + '/') === 0) ? real : '';
}
function driveError(res, e, what) {
    var code = e && e.code;
    log('DRIVE_' + what + '_ERR', { error: code || (e && e.message) });
    var status = code === 'ENOENT' ? 404 : (code === 'EACCES' || code === 'EPERM') ? 403 : 500;
    sendJson(res, status, { ok: false, error: code || (e && e.message) || 'error' });
}
function handleDriveList(req, res, query) {
    var d = driveOf(query.path);
    if (!d) return sendJson(res, 403, { ok: false, error: 'not a USB drive path' });
    var real = onDrive(d);
    if (!real) return sendJson(res, 404, { ok: false, error: 'not found' });
    fs.readdir(real, function (err, names) {
        if (err) return driveError(res, err, 'LIST');
        names = names.slice(0, DRIVE_LIST_MAX);
        var out = [], left = names.length;
        if (!left) return sendJson(res, 200, { ok: true, path: d.path, entries: out });
        names.forEach(function (n) {
            var at = real + '/' + n;
            fs.lstat(at, function (le, lst) {
                // A link is listed only when it leads somewhere on the same drive.
                var off = !le && lst.isSymbolicLink() && !onDrive({ root: d.root, path: at });
                fs.stat(at, function (e, st) {
                    // A broken link, or one this process may not follow, is left out.
                    if (!e && !le && !off && (st.isDirectory() || st.isFile()))
                        out.push({ name: n, dir: st.isDirectory(), size: st.isFile() ? st.size : 0,
                                   mtime: st.mtime ? st.mtime.getTime() : 0 });
                    if (--left === 0) sendJson(res, 200, { ok: true, path: d.path, entries: out });
                });
            });
        });
    });
}

/* What kind of file system the drive is (ext4, vfat, exfat, ntfs…), from the
 * kernel's list of mounts.  The page asks before it lets the TV list a
 * drive: on an S95B a listFiles on ext4 never answers, and may take the
 * TV's other calls down with it.  '' when it can't be told. */
var MOUNT_TABLE = '/proc/mounts';
function fsTypeOf(real, table) {
    var best = -1, type = '';
    String(table || '').split('\n').forEach(function (line) {
        var f = line.split(' ');
        if (f.length < 3) return;
        // A space in a mount point is written \040 there.
        var at = f[1].replace(/\\([0-7]{3})/g, function (m, oct) { return String.fromCharCode(parseInt(oct, 8)); })
                     .replace(/\/+$/, '');
        if ((real === at || real.indexOf(at + '/') === 0) && at.length >= best) { best = at.length; type = f[2]; }
    });
    return type;
}
function handleDriveFs(req, res, query) {
    var d = driveOf(query.path);
    if (!d) return sendJson(res, 403, { ok: false, error: 'not a USB drive path' });
    var real = localRealpath(d.root) || d.root;
    fs.readFile(MOUNT_TABLE, 'utf8', function (err, text) {
        var type = err ? '' : fsTypeOf(real, text);
        log('DRIVE_FS', { root: d.root, fs: type || (err && err.code) || '?' });
        sendJson(res, 200, { ok: true, root: d.root, fs: type });
    });
}
function handleDriveFile(req, res, query) {
    var d = driveOf(query.path);
    if (!d) { cors(res, 403, 'text/plain'); return res.end('not a USB drive path'); }
    var real = onDrive(d);
    if (!real) { cors(res, 404, 'text/plain'); return res.end('not found'); }
    fs.stat(real, function (err, st) {
        if (err) { cors(res, 404, 'text/plain'); return res.end('not found (' + (err.code || err.message) + ')'); }
        if (!st.isFile()) { cors(res, 404, 'text/plain'); return res.end('not a file'); }
        sendFileRange(req, res, real, st.size);
    });
}

/* POST /local/enable { key, roots:[…] } — loopback only, by construction. */
function handleLocalEnable(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var body;
        try { body = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        var key = String(body.key || '');
        if (key.length < 16) return sendJson(res, 400, { ok: false, error: 'key too short' });

        var roots = [];
        for (var i = 0; i < (body.roots || []).length; i++) {
            var r = String(body.roots[i] || '').replace(/^file:\/\//, '').replace(/\/+$/, '');
            if (r.charAt(0) !== '/' || r.split('/').indexOf('..') >= 0) continue;
            if (roots.indexOf(r) < 0) roots.push(r);
            var real = localRealpath(r);
            if (real && roots.indexOf(real) < 0) roots.push(real);
        }
        if (!roots.length) return sendJson(res, 400, { ok: false, error: 'no usable roots' });

        localKey = key;
        localRoots = roots;

        // Re-arming while already listening just swaps the key and roots.
        if (localServer) return sendJson(res, 200, { ok: true, url: localURL(), roots: roots });

        try {
            localServer = http.createServer(function (rq, rs) {
                var u = require('url').parse(rq.url, true);
                if (rq.method === 'OPTIONS') { cors(rs, 204, 'text/plain'); return rs.end(); }
                if (u.pathname === '/local/stream' && (rq.method === 'GET' || rq.method === 'HEAD'))
                    return handleLocalStream(rq, rs, u.query);
                cors(rs, 404, 'text/plain'); rs.end('Not Found');
            });
            localServer.on('error', function (e) {
                log('LOCAL_LISTEN_ERR', e && e.message);
                localServer = null;
            });
            localServer.listen(LOCAL_PORT, '0.0.0.0', function () {
                log('LOCAL_RELAY_LISTENING', '0.0.0.0:' + LOCAL_PORT + ' roots=' + roots.join(','));
                sendJson(res, 200, { ok: true, url: localURL(), roots: roots });
            });
        } catch (e) {
            log('LOCAL_LISTEN_THREW', e && e.message);
            localServer = null;
            sendJson(res, 500, { ok: false, error: 'could not open a LAN port: ' + (e && e.message) });
        }
    });
}

function handleLocalDisable(req, res) {
    localKey = '';
    localRoots = [];
    if (localServer) { try { localServer.close(); } catch (e) {} localServer = null; }
    log('LOCAL_RELAY_STOPPED');
    sendJson(res, 200, { ok: true });
}

/* ── API keys typed on a phone or PC (issue #226) ────────────────────────────
 *
 * A TMDB or OpenSubtitles key is 32 characters and more; with the remote that
 * is tedious, and one wrong character is a key that does not work.  While the
 * viewer has Settings → "Enter the keys on a phone or PC" open, this page is
 * served on the home network: two fields and the six digits the TV shows.
 * What is sent waits here until the app on this TV fetches it (GET /keys/poll
 * on the main port, which answers this TV alone).
 *
 * The key goes from the browser to the TV and nowhere else: no relay, no
 * internet.  The page is there only
 *   - while the app keeps it open (POST /keys/open; the LAN listener does not
 *     route that, so only the app on this TV can open it),
 *   - for ten minutes at most, and until a key has been fetched,
 *   - for a sender in the home network (a private address),
 *   - and it takes a key only with the code on the TV: five wrong ones close it.
 * Closed, the socket isn't open.
 * ------------------------------------------------------------------------ */
var KEYS_PORT      = 8129;
var KEYS_OPEN_MS   = 10 * 60 * 1000;
var KEYS_MAX_WRONG = 5;
var KEYS_MAX_BODY  = 4096;
var KEYS_MAX_LEN   = 400;       // TMDB's long read access token is some 270
var KEYS_TEXTS = {
    title:  'Tessel: enter your API keys',
    intro:  'What you send goes straight to your TV over your home network. A field you leave empty changes nothing.',
    code:   'Code shown on the TV',
    tmdb:   'TMDB API key',
    osub:   'OpenSubtitles.com API key',
    send:   'Send to the TV',
    sent:   'Sent. Your TV has the rest.',
    wrong:  'That is not the code on the TV. Try again.',
    empty:  'Both fields are empty: nothing was sent.',
    closed: 'This page is closed. Open it again on the TV.'
};
var keysServer = null, keysTimer = null;
var keysCode = '', keysTexts = KEYS_TEXTS, keysGot = null, keysWrong = 0, keysEnded = '';

function keysCodeOK(c) {
    c = String(c || '');
    if (!keysCode || c.length !== keysCode.length) return false;
    var diff = 0;
    for (var i = 0; i < keysCode.length; i++) diff |= keysCode.charCodeAt(i) ^ c.charCodeAt(i);
    return diff === 0;
}
/* A sender in the home network: loopback, 10/8, 172.16/12, 192.168/16, 169.254/16. */
function privatePeer(req) {
    var a = peerIp(req);
    if (a === '::1') return true;
    var m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
    if (!m) return false;
    var x = +m[1], y = +m[2];
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
}
function htmlEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function keysUrl() {
    var ip = lanAddress();
    return ip ? 'http://' + ip + ':' + KEYS_PORT + '/' : '';
}
/* The page: a plain form, so it works in any browser, script or not. */
function keysPage(res, status, message, good, code, done) {
    var t = keysTexts;
    function field(name, label, value, extra) {
        return '<label>' + htmlEsc(label) + '<input name="' + name + '" value="' + htmlEsc(value || '') + '" ' +
               'autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"' + (extra || '') + '></label>';
    }
    var html = '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Tessel</title><style>' +
        'body{margin:0;padding:24px;background:#14161a;color:#eef0f3;font:17px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
        'main{max-width:560px;margin:0 auto}h1{font-size:22px;margin:0 0 8px}p{color:#aab1bb;margin:0 0 20px}' +
        'label{display:block;margin:0 0 16px;color:#aab1bb;font-size:15px}' +
        'input{display:block;box-sizing:border-box;width:100%;margin-top:6px;padding:12px;font:16px/1.3 Consolas,Menlo,monospace;' +
        'color:#eef0f3;background:#1e2127;border:1px solid #3a3f48;border-radius:8px}' +
        'button{width:100%;padding:14px;font:inherit;font-weight:600;color:#14161a;background:#3fd0c9;border:0;border-radius:8px}' +
        '.msg{padding:12px 14px;border-radius:8px;background:#3a2326;color:#ffb4b4}.msg.good{background:#1d3432;color:#9be8e2}' +
        '</style></head><body><main><h1>' + htmlEsc(t.title) + '</h1>' +
        (message ? '<p class="msg' + (good ? ' good' : '') + '">' + htmlEsc(message) + '</p>' : '') +
        (done ? '' :
            '<p>' + htmlEsc(t.intro) + '</p><form method="post" action="/send">' +
            field('code', t.code, code, ' inputmode="numeric" maxlength="6"') +
            field('tmdb', t.tmdb, '') + field('osub', t.osub, '') +
            '<button type="submit">' + htmlEsc(t.send) + '</button></form>') +
        '</main></body></html>';
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
                            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(html);
}
function keysClean(v) { return String(v || '').replace(/\s+/g, '').slice(0, KEYS_MAX_LEN); }
function keysClose(why) {
    if (keysTimer) { clearTimeout(keysTimer); keysTimer = null; }
    if (keysServer) { try { keysServer.close(); } catch (e) {} keysServer = null; log('KEYS_PAGE_CLOSED', why || ''); }
    keysCode = '';
    keysEnded = why || '';
}
function handleKeysRequest(req, res) {
    var u = require('url').parse(req.url, true);
    if (!privatePeer(req)) { log('KEYS_PEER_REFUSED', peerIp(req)); res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Forbidden'); }
    if (u.pathname === '/' && req.method === 'GET')
        return keysPage(res, 200, '', false, /^\d{6}$/.test(String(u.query.c || '')) ? String(u.query.c) : '');
    if (u.pathname === '/send' && req.method === 'POST') {
        var raw = '', over = false;
        req.on('data', function (c) { if (over) return; raw += c; if (raw.length > KEYS_MAX_BODY) over = true; });
        req.on('end', function () {
            if (over) { res.writeHead(413, { 'Content-Type': 'text/plain' }); return res.end('Too large'); }
            if (!keysServer) return keysPage(res, 410, keysTexts.closed, false, '', true);
            var f = require('url').parse('/?' + raw, true).query;
            var code = String(f.code || '').replace(/\D/g, '');
            if (!keysCodeOK(code)) {
                keysWrong++;
                log('KEYS_WRONG_CODE', peerIp(req) + ' (' + keysWrong + ')');
                if (keysWrong >= KEYS_MAX_WRONG) { keysClose('wrong'); return keysPage(res, 403, keysTexts.closed, false, '', true); }
                return keysPage(res, 403, keysTexts.wrong, false, '');
            }
            var tmdb = keysClean(f.tmdb), osub = keysClean(f.osub);
            if (!tmdb && !osub) return keysPage(res, 400, keysTexts.empty, false, code);
            keysGot = { tmdb: tmdb, osub: osub };
            // Which key, never the key itself: this log can end up in an issue.
            log('KEYS_RECEIVED', (tmdb ? 'tmdb ' : '') + (osub ? 'osub' : ''));
            keysPage(res, 200, keysTexts.sent, true, '', true);
        });
        return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not Found');
}
/* POST /keys/open { code, texts }: from the app on this TV only. */
function handleKeysOpen(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var body;
        try { body = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        var code = String(body.code || '');
        if (!/^\d{6}$/.test(code)) return sendJson(res, 400, { ok: false, error: 'the code is six digits' });
        var url = keysUrl();
        if (!url) return sendJson(res, 503, { ok: false, error: 'this TV has no address on the home network' });

        var texts = {}, given = body.texts || {};
        for (var k in KEYS_TEXTS) texts[k] = typeof given[k] === 'string' && given[k] ? given[k].slice(0, 300) : KEYS_TEXTS[k];
        keysCode = code; keysTexts = texts; keysGot = null; keysWrong = 0; keysEnded = '';
        if (keysTimer) clearTimeout(keysTimer);
        keysTimer = setTimeout(function () { keysClose('time'); }, KEYS_OPEN_MS);

        // Open already: the new code and texts take over.
        if (keysServer) return sendJson(res, 200, { ok: true, url: url });
        try {
            keysServer = http.createServer(handleKeysRequest);
            keysServer.on('error', function (e) {
                log('KEYS_LISTEN_ERR', e && e.message);
                keysServer = null;
                keysClose('error');
            });
            keysServer.listen(KEYS_PORT, '0.0.0.0', function () {
                log('KEYS_PAGE_OPEN', url);
                sendJson(res, 200, { ok: true, url: url });
            });
        } catch (e) {
            log('KEYS_LISTEN_THREW', e && e.message);
            keysServer = null;
            keysClose('error');
            sendJson(res, 500, { ok: false, error: 'could not open a port on the home network: ' + (e && e.message) });
        }
    });
}
/* GET /keys/poll: what was sent since the last poll, handed out once. */
function handleKeysPoll(req, res) {
    var got = keysGot;
    keysGot = null;
    sendJson(res, 200, { ok: true, open: !!keysServer, ended: keysEnded, keys: got });
}
function handleKeysClose(req, res) {
    keysGot = null;
    keysClose('app');
    sendJson(res, 200, { ok: true });
}

/* ── LAN discovery: find the transcode server without a pairing code ─────────
 *
 * Pairing used to mean reading a random code off one screen and typing it into
 * another, with a round trip through a public ntfy topic to link two boxes
 * sitting on the same switch.  The TV can just look instead: this service knows
 * its own address and netmask, so it can sweep the subnet and ask whoever
 * answers whether they're a transcode server.
 *
 * Two phases, because a full HTTP request per address is wasteful when almost
 * every address is dead: first a plain TCP connect (a dead host costs one
 * timeout, a live one answers or refuses immediately), then GET /api/hello only
 * on the handful that opened.
 * ------------------------------------------------------------------------- */
var SCAN_PORT        = 8200;   // the transcode server's default
var SCAN_BATCH       = 48;     // concurrent sockets; the TV's stack is not generous
var SCAN_CONNECT_MS  = 500;    // per-address TCP timeout
var SCAN_HTTP_MS     = 2500;   // per-candidate HTTP timeout
var SCAN_MAX_HOSTS   = 1024;   // refuse to sweep something enormous

/* "192.168.1.37" ⇄ 3232235813.  Addresses are kept as plain numbers, not
 * bit patterns: anything from 128.0.0.0 up exceeds 2^31, and JavaScript's
 * bitwise operators would silently reinterpret it as a negative int32.
 * `>>> 0` puts the genuinely bitwise steps back into unsigned space; the
 * rest is arithmetic.  -1 for anything that isn't a dotted quad. */
function ip4ToInt(a) {
    var p = String(a || '').split('.');
    if (p.length !== 4) return -1;
    var n = 0;
    for (var i = 0; i < 4; i++) {
        var v = parseInt(p[i], 10);
        if (!(v >= 0 && v <= 255)) return -1;
        n = (n * 256) + v;
    }
    return n;
}
function ip4ToStr(n) {
    return [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256,
            Math.floor(n / 256) % 256, n % 256].join('.');
}
/* The directed broadcast address of ip/mask ("192.168.1.255"), or '' when
 * either isn't a dotted quad. */
function ip4Broadcast(ip, mask) {
    var ipN = ip4ToInt(ip), maskN = ip4ToInt(mask);
    if (ipN < 0 || maskN < 0) return '';
    return ip4ToStr(((ipN & maskN) >>> 0) + ((~maskN) >>> 0));
}

/* Turn "192.168.1.37" + "255.255.255.0" into every host address on that subnet,
 * minus the network, broadcast and our own address. Returns null when the mask
 * is too wide to sweep politely — the caller then tells the user to type the
 * address instead of hammering 65k hosts. */
function subnetHosts(ip, mask) {
    var ipN = ip4ToInt(ip), maskN = ip4ToInt(mask);
    if (ipN < 0 || maskN < 0) return null;

    var network = (ipN & maskN) >>> 0;
    var size = ((~maskN) >>> 0) + 1;        // addresses in the subnet
    if (size < 4 || size > SCAN_MAX_HOSTS) return null;

    var out = [];
    for (var i = 1; i < size - 1; i++) {    // skip network + broadcast
        var addr = network + i;
        if (addr !== ipN) out.push(ip4ToStr(addr));
    }
    return out;
}

/* Our own IPv4 interfaces, as {address, netmask} — the scan origin. */
function localIPv4s() {
    var out = [], ifs;
    try { ifs = os.networkInterfaces() || {}; } catch (e) { return out; }
    for (var name in ifs) {
        var list = ifs[name] || [];
        for (var i = 0; i < list.length; i++) {
            var a = list[i];
            if (!a || a.internal) continue;
            if (a.family !== 'IPv4' && a.family !== 4) continue;
            out.push({ address: a.address, netmask: a.netmask || '255.255.255.0', name: name });
        }
    }
    return out;
}

/* Phase 1: is anything listening on host:port? cb(true|false), never throws. */
function probePort(host, port, cb) {
    var done = false, sock;
    function finish(open) {
        if (done) return;
        done = true;
        try { if (sock) sock.destroy(); } catch (e) {}
        cb(open);
    }
    try {
        sock = net.connect(port, host, function () { finish(true); });
        sock.setTimeout(SCAN_CONNECT_MS, function () { finish(false); });
        sock.on('error', function () { finish(false); });
    } catch (e) { finish(false); }
}

/* Phase 2: is it one of ours? cb(server|null). */
function probeHello(host, port, cb) {
    var done = false, req;
    function finish(v) { if (done) return; done = true; cb(v); }
    try {
        req = http.get({ host: host, port: port, path: '/api/hello', agent: false }, function (res) {
            if (res.statusCode !== 200) { res.resume(); return finish(null); }
            var body = '';
            res.on('data', function (c) { body += c; if (body.length > 8192) finish(null); });
            res.on('end', function () {
                var j = null;
                try { j = JSON.parse(body); } catch (e) {}
                if (!j || j.app !== 'vlc-tv-transcode') return finish(null);
                finish({
                    url:        'http://' + host + ':' + port,
                    host:       host,
                    port:       port,
                    name:       j.name || host,
                    api:        j.api || 0,
                    configured: !!j.configured,
                    canAdopt:   !!j.canAdopt
                });
            });
        });
        req.setTimeout(SCAN_HTTP_MS, function () { try { req.abort(); } catch (e) {} finish(null); });
        req.on('error', function () { finish(null); });
    } catch (e) { finish(null); }
}

/* Walk `items` SCAN_BATCH at a time, calling work(item, done) for each. */
function eachLimited(items, limit, work, allDone) {
    var i = 0, active = 0, finished = false;
    if (!items.length) return allDone();
    function pump() {
        while (active < limit && i < items.length) {
            active++;
            work(items[i++], function () {
                active--;
                if (i >= items.length && active === 0) {
                    if (!finished) { finished = true; allDone(); }
                } else pump();
            });
        }
    }
    pump();
}

/* GET /discover[?port=8200] — sweep every local subnet and report what answers. */
function handleDiscover(req, res, query) {
    var port = parseInt(query.port, 10) || SCAN_PORT;
    var ifaces = localIPv4s();
    if (!ifaces.length) return sendJson(res, 200, { ok: false, error: 'this TV has no LAN address' });

    var hosts = [], skipped = [];
    for (var i = 0; i < ifaces.length; i++) {
        var list = subnetHosts(ifaces[i].address, ifaces[i].netmask);
        if (!list) { skipped.push(ifaces[i].address + '/' + ifaces[i].netmask); continue; }
        for (var j = 0; j < list.length; j++) if (hosts.indexOf(list[j]) < 0) hosts.push(list[j]);
    }
    if (!hosts.length) {
        return sendJson(res, 200, {
            ok: false,
            error: skipped.length ? 'network too large to scan (' + skipped.join(', ') + ')'
                                  : 'no scannable network found'
        });
    }

    log('DISCOVER_START', hosts.length + ' hosts on port ' + port);
    var open = [];
    eachLimited(hosts, SCAN_BATCH, function (host, done) {
        probePort(host, port, function (isOpen) { if (isOpen) open.push(host); done(); });
    }, function () {
        log('DISCOVER_OPEN', open.length + ' host(s) listening');
        var found = [];
        eachLimited(open, 8, function (host, done) {
            probeHello(host, port, function (srv) { if (srv) found.push(srv); done(); });
        }, function () {
            log('DISCOVER_DONE', found.length + ' server(s)');
            sendJson(res, 200, { ok: true, servers: found, scanned: hosts.length });
        });
    });
}

/* ============================================================================
 * DLNA media servers (issue #131)
 * ----------------------------------------------------------------------------
 * miniDLNA, Plex, Jellyfin, Serviio, a NAS's own media server: anything that
 * is a UPnP MediaServer with a ContentDirectory.  The web app can't send UDP,
 * so finding them is done here, and browsing too, so both halves log in one
 * place:
 *
 *   GET  /dlna/discover               → { ok, servers:[{ id, name, control }] }
 *   POST /dlna/browse { control, id } → { ok, entries:[{ id, title, isDir,
 *                                         kind, url, size, duration, art }] }
 *
 * Discovery is SSDP: an M-SEARCH, answered by unicast to our socket, so no
 * group needs joining.  The search goes out three ways, because the
 * multicast group alone proved unreliable from a TV (issue #131: a set on
 * Wi-Fi found its Sonos speakers but never the miniDLNA box on the wire —
 * the switch's IGMP snooping, or the access point, kept the group packet
 * off that port): to the multicast group, to the subnet's broadcast
 * address, and as a plain unicast to every host of a small subnet, the
 * same sweep the transcode-server scan does.  A UPnP 1.1 device answers a
 * unicast M-SEARCH like a multicast one; miniDLNA, Plex, Jellyfin and
 * Serviio all do.  One socket per interface, bound to its address, so the
 * multicast and broadcast packets leave on that interface rather than
 * whichever one the default route picks.  Each answer's LOCATION is the
 * device description, which names the server and its ContentDirectory's
 * control URL.  Browsing is that service's Browse action over SOAP; the items
 * it lists carry plain http URLs on the server, which AVPlay plays directly —
 * the service is not in the way of the bytes.
 *
 * The XML is read with regular expressions.  It is machine-written, one
 * shape per server, and a parser is more than this ES5, dependency-free
 * service wants to carry.
 * ------------------------------------------------------------------------- */
var dgram = null;
try { dgram = require('dgram'); } catch (e) {}

var SSDP_ADDR        = '239.255.255.250';
var SSDP_PORT        = 1900;
var DLNA_SEARCH_MS   = 3000;   // how long M-SEARCH answers are collected
/* Unicast targets per socket.  A datagram to an address nobody holds waits
 * in the kernel for ARP to give up (about 3s) and counts against its socket's
 * send buffer meanwhile, so one socket sweeping a /24 fills up after ~200 and
 * libuv queues the rest behind them; closing the socket at DLNA_SEARCH_MS
 * then cancels those with ECANCELED, never sent.  64 per socket stays well
 * inside the default buffer, so every M-SEARCH leaves at once. */
var DLNA_SWEEP_CHUNK = 64;
var DLNA_HTTP_MS     = 8000;   // per description / Browse request
var DLNA_PAGE        = 200;    // Browse page size
var DLNA_MAX_ENTRIES = 5000;   // one folder; beyond this the list is cut
var DLNA_MAX_BYTES   = 8 * 1024 * 1024;
var DLNA_TARGETS     = ['urn:schemas-upnp-org:device:MediaServer:1',
                        'urn:schemas-upnp-org:service:ContentDirectory:1'];

function xmlUnescape(s) {
    return String(s || '').replace(/&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-fA-F]+));/g, function (m, n, dec, hex) {
        if (dec || hex) {
            var c = dec ? parseInt(dec, 10) : parseInt(hex, 16);
            if (c > 0xFFFF) { c -= 0x10000; return String.fromCharCode(0xD800 + (c >> 10), 0xDC00 + (c & 0x3FF)); }
            return String.fromCharCode(c);
        }
        return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[n];
    });
}
/* The body of the first <name> (any namespace prefix), unescaped, or ''. */
function xmlText(xml, name) {
    var m = new RegExp('<(?:[\\w.-]+:)?' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + name + '\\s*>', 'i')
        .exec(xml || '');
    return m ? xmlUnescape(m[1]).trim() : '';
}
/* Every <name …>…</name> or <name …/>: [{ attrs, body }]. */
function xmlElements(xml, name) {
    var out = [], m;
    var re = new RegExp('<(?:[\\w.-]+:)?' + name + '\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?' + name + '\\s*>)', 'gi');
    while ((m = re.exec(xml || ''))) out.push({ attrs: m[1] || '', body: m[2] || '' });
    return out;
}
function xmlAttr(attrs, name) {
    var m = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(attrs || '');
    return m ? xmlUnescape(m[1] !== undefined ? m[1] : m[2]) : '';
}

/* An SSDP answer's headers, lower-cased names; null when it isn't one. */
function parseSsdp(text) {
    var lines = String(text || '').split(/\r?\n/);
    if (!/^HTTP\/1\.[01] 200|^NOTIFY /i.test(lines[0] || '')) return null;
    var h = {};
    for (var i = 1; i < lines.length; i++) {
        var c = lines[i].indexOf(':');
        if (c > 0) h[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
    }
    return h;
}

/* A device description → { id, name, control } for its ContentDirectory,
 * or null when it has none.  Relative URLs are against URLBase if given,
 * else the description's own address. */
function parseDeviceDescription(xml, location) {
    var services = xmlElements(xml, 'service'), control = '';
    for (var i = 0; i < services.length && !control; i++)
        if (/:ContentDirectory:/i.test(xmlText(services[i].body, 'serviceType')))
            control = xmlText(services[i].body, 'controlURL');
    if (!control) return null;
    var base = xmlText(xml, 'URLBase') || location;
    var urlMod = require('url');
    var abs = urlMod.resolve(base, control);
    if (!/^https?:\/\//i.test(abs)) return null;
    var host = urlMod.parse(abs).hostname || '';
    return { id: xmlText(xml, 'UDN') || location,
             name: xmlText(xml, 'friendlyName') || host,
             control: abs };
}

function didlKind(cls) {
    cls = String(cls || '');
    if (/videoItem/i.test(cls)) return 'video';
    if (/audioItem/i.test(cls)) return 'audio';
    if (/imageItem/i.test(cls)) return 'image';
    return 'other';
}
/* "1:23:45.000" → seconds. */
function didlDuration(s) {
    var m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)/.exec(String(s || ''));
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
}
/* The subtitle format a caption is in, as the app's file extension, or ''
 * for one it cannot paint (VobSub, PGS).  `hint` is what the server says
 * (a mime type, sec:type="srt", pv:subtitleFileType="SRT"); the URL's own
 * extension settles it when that says nothing. */
function didlSubExt(hint, url) {
    var m = /(subrip|srt|vtt|ssa|ass|sami|smi)/.exec(String(hint || '').toLowerCase());
    if (!m) m = /\.(srt|vtt|ssa|ass|sami|smi)(?:[?#]|$)/i.exec(String(url || ''));
    if (!m) return '';
    var e = m[1].toLowerCase();
    return e === 'subrip' ? 'srt' : e;
}
/* The mime type of a <res>, lower-cased: the third field of protocolInfo. */
function didlMime(attrs) {
    return (String(xmlAttr(attrs, 'protocolInfo') || '').split(':')[2] || '').toLowerCase();
}
/* The subtitle files a server offers with an item: [{ url, ext }].  Three
 * conventions are in use, and servers mix them:
 *   <res protocolInfo="http-get:*:text/srt:*">url</res>       Jellyfin, Plex, Serviio
 *   <sec:CaptionInfoEx sec:type="srt">url</sec:CaptionInfoEx>  miniDLNA, Samsung's own
 *   <res pv:subtitleFileUri="url" pv:subtitleFileType="SRT">   the Panasonic one */
function didlSubtitles(body, res) {
    var out = [], seen = {};
    function add(url, hint) {
        url = String(url || '').trim();
        var e = didlSubExt(hint, url);
        if (!e || !/^https?:\/\//i.test(url) || seen[url]) return;
        seen[url] = true;
        out.push({ url: url, ext: e });
    }
    res.forEach(function (r) {
        var mime = didlMime(r.attrs);
        if (didlIsSubMime(mime)) add(xmlUnescape(r.body), mime === 'text/plain' ? '' : mime);
        add(xmlAttr(r.attrs, 'pv:subtitleFileUri'), xmlAttr(r.attrs, 'pv:subtitleFileType'));
    });
    ['CaptionInfoEx', 'CaptionInfo'].forEach(function (tag) {
        xmlElements(body, tag).forEach(function (c) { add(xmlUnescape(c.body), xmlAttr(c.attrs, 'sec:type')); });
    });
    return out;
}
function didlIsSubMime(mime) {
    return /^text\//.test(mime) || /subrip|sami|smi\/caption|x-ssa|x-ass/.test(mime);
}
/* Which of an item's media resources to play.  The first, as servers list
 * the one they mean first, except where the first says it is converted
 * (DLNA.ORG_CI=1, a transcode) and another says it is the file itself
 * (DLNA.ORG_CI=0, or ORIGINAL in its address, as Serviio names it): then
 * that one, so the TV's own decoder gets the untouched file (issue #226).
 * A server that marks neither keeps today's choice. */
function didlConverted(r) {
    var m = /DLNA\.ORG_CI=([01])/i.exec(String(xmlAttr(r.attrs, 'protocolInfo') || ''));
    return m ? m[1] === '1' : null;
}
function didlPickMedia(media) {
    if (!media.length) return null;
    if (didlConverted(media[0]) !== true) return media[0];
    for (var i = 1; i < media.length; i++) {
        if (didlConverted(media[i]) === false || /original/i.test(media[i].url)) return media[i];
    }
    return media[0];
}
/* A Browse Result (DIDL-Lite, already unescaped once) → the app's entries.
 * An item keeps its first http resource that is not a subtitle; one
 * without any is left out.  A video's subtitle files ride along as `subs`. */
function parseDidl(didl) {
    var out = [];
    xmlElements(didl, 'container').forEach(function (c) {
        out.push({ id: xmlAttr(c.attrs, 'id'), title: xmlText(c.body, 'title') || '?', isDir: true,
                   count: parseInt(xmlAttr(c.attrs, 'childCount'), 10) || 0 });
    });
    xmlElements(didl, 'item').forEach(function (it) {
        var res = xmlElements(it.body, 'res'), pick = null, text = null, media = [];
        for (var i = 0; i < res.length; i++) {
            var url = xmlUnescape(res[i].body).trim();
            if (!/^https?:\/\//i.test(url) || !/^http-get:/i.test(xmlAttr(res[i].attrs, 'protocolInfo') || 'http-get:')) continue;
            // A text resource is the item's subtitle file, not the item,
            // unless it is all the item has (a .txt the server lists).
            if (didlIsSubMime(didlMime(res[i].attrs))) { if (!text) text = { url: url, attrs: res[i].attrs }; continue; }
            media.push({ url: url, attrs: res[i].attrs });
        }
        pick = didlPickMedia(media);
        var kind = didlKind(xmlText(it.body, 'class'));
        var subs = (pick && kind !== 'audio' && kind !== 'image') ? didlSubtitles(it.body, res) : [];
        pick = pick || text;
        if (!pick) return;
        var entry = { id: xmlAttr(it.attrs, 'id'), title: xmlText(it.body, 'title') || '?', isDir: false,
                      kind: kind, url: pick.url,
                      size: parseInt(xmlAttr(pick.attrs, 'size'), 10) || 0,
                      duration: didlDuration(xmlAttr(pick.attrs, 'duration')),
                      art: xmlText(it.body, 'albumArtURI') };
        // The picture's size, where the server says it ("3840x2160"), so a
        // list can say 4K without opening the file (issue #226).
        var size = /^(\d+)x(\d+)$/i.exec(xmlAttr(pick.attrs, 'resolution').trim());
        if (size) { entry.width = +size[1]; entry.height = +size[2]; }
        if (subs.length) entry.subs = subs;
        out.push(entry);
    });
    return out;
}

/* One HTTP request with a body limit and a timeout: cb(err, status, text). */
function httpText(target, method, headers, body, cb) {
    var done = false, req, urlMod = require('url'), u = urlMod.parse(target);
    function finish(err, status, text) { if (done) return; done = true; cb(err, status, text); }
    try {
        req = http.request({ host: u.hostname, port: u.port || 80, path: u.path, method: method,
                             headers: headers || {}, agent: false }, function (res) {
            var chunks = [], size = 0;
            res.on('data', function (c) {
                size += c.length;
                if (size > DLNA_MAX_BYTES) { try { req.abort(); } catch (e) {} return finish(new Error('reply too large')); }
                chunks.push(c);
            });
            res.on('end', function () { finish(null, res.statusCode, Buffer.concat(chunks).toString('utf8')); });
        });
        req.setTimeout(DLNA_HTTP_MS, function () { try { req.abort(); } catch (e) {} finish(new Error('timeout')); });
        req.on('error', function (e) { finish(e); });
        req.end(body || undefined);
    } catch (e) { finish(e); }
}

function browseRequest(objectId, start, count) {
    return '<?xml version="1.0" encoding="utf-8"?>' +
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
        '<s:Body><u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">' +
        '<ObjectID>' + String(objectId).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</ObjectID>' +
        '<BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>' +
        '<StartingIndex>' + start + '</StartingIndex><RequestedCount>' + count + '</RequestedCount>' +
        '<SortCriteria></SortCriteria></u:Browse></s:Body></s:Envelope>';
}
/* A Browse reply → { entries, returned, total }, or { error }. */
function parseBrowseReply(status, xml) {
    if (status !== 200) {
        var why = xmlText(xml, 'errorDescription') || xmlText(xml, 'faultstring') || ('HTTP ' + status);
        return { error: why };
    }
    var result = xmlText(xml, 'Result');
    return { entries: parseDidl(result),
             returned: parseInt(xmlText(xml, 'NumberReturned'), 10) || 0,
             total: parseInt(xmlText(xml, 'TotalMatches'), 10) || 0 };
}
/* Every child of `objectId`, page by page: cb(err, entries).  A page that
 * times out is asked for once more: a server whose disk has to spin up can
 * take longer than DLNA_HTTP_MS for the first answer (issue #226). */
function dlnaBrowse(control, objectId, cb) {
    var all = [];
    (function page(start, again) {
        httpText(control, 'POST', {
            'Content-Type': 'text/xml; charset="utf-8"',
            'SOAPACTION': '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"'
        }, browseRequest(objectId, start, DLNA_PAGE), function (err, status, text) {
            if (err && err.message === 'timeout' && !again) {
                log('DLNA_BROWSE_RETRY', { id: objectId, start: start });
                return page(start, true);
            }
            if (err) return cb(err);
            var r = parseBrowseReply(status, text);
            if (r.error) return cb(new Error(r.error));
            all = all.concat(r.entries);
            var next = start + r.returned;
            if (r.returned > 0 && next < r.total && next < DLNA_MAX_ENTRIES) return page(next);
            cb(null, all);
        });
    })(0);
}

/* The M-SEARCH for search target `st`.  HOST names the group whichever way
 * the packet travels; devices don't check it against the destination. */
function ssdpSearchMessage(st) {
    return Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: ' + SSDP_ADDR + ':' + SSDP_PORT +
                       '\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ' + st + '\r\n\r\n');
}

/* Where a search goes from each interface: [{ address, netmask, broadcast,
 * hosts }].  `hosts` is every other address on the subnet, or [] when the
 * subnet is too wide to sweep (then multicast and broadcast have to do). */
function ssdpSearchPlan(ifaces) {
    return (ifaces || []).map(function (i) {
        return { address: i.address, netmask: i.netmask,
                 broadcast: ip4Broadcast(i.address, i.netmask),
                 hosts: subnetHosts(i.address, i.netmask) || [] };
    });
}

/* GET /dlna/discover */
function handleDlnaDiscover(req, res) {
    if (!dgram) return sendJson(res, 200, { ok: false, error: 'no UDP on this TV' });
    var locations = [], sockets = [], sendErrors = 0, finished = false;
    var plan = ssdpSearchPlan(localIPv4s());

    function onMessage(where) {
        return function (msg, rinfo) {
            var h = parseSsdp(msg.toString('utf8'));
            if (!h || !h.location || !/^https?:\/\//i.test(h.location) || locations.indexOf(h.location) >= 0) return;
            locations.push(h.location);
            log('DLNA_SEARCH_ANSWER', { from: (rinfo && rinfo.address) || '?', on: where,
                                       st: h.st || h.nt || '', location: h.location });
        };
    }
    function send(sock, msg, port, addr) {
        try {
            sock.send(msg, 0, msg.length, port, addr, function (err) {
                if (err && sendErrors++ < 5) log('DLNA_SEND_ERR', addr + ':' + port + ' ' + err.message);
            });
        } catch (e) { if (sendErrors++ < 5) log('DLNA_SEND_ERR', addr + ':' + port + ' ' + e.message); }
    }
    /* One round of searching from `sock`: `hosts` given, a unicast M-SEARCH
     * to each; otherwise the group, and with `iface` (its plan entry) the
     * broadcast addresses too.  The unbound socket only asks the group. */
    function search(sock, iface, hosts) {
        if (hosts) {
            var one = ssdpSearchMessage(DLNA_TARGETS[0]);
            hosts.forEach(function (h) { send(sock, one, SSDP_PORT, h); });
            return;
        }
        DLNA_TARGETS.forEach(function (st) {
            var m = ssdpSearchMessage(st);
            send(sock, m, SSDP_PORT, SSDP_ADDR);
            if (!iface) return;
            if (iface.broadcast) send(sock, m, SSDP_PORT, iface.broadcast);
            send(sock, m, SSDP_PORT, '255.255.255.255');
        });
    }
    /* A socket bound to `iface.address` (or to any address, iface null),
     * searching as soon as it is up — the group and broadcast, or with
     * `hosts` one slice of the unicast sweep.  A bind that fails is logged
     * and that socket is dropped; the others carry on. */
    function open(iface, hosts) {
        var where = (iface ? iface.address : '*') + (hosts ? ' sweep ' + hosts[0] + '..' : ''), sock, up = false;
        try { sock = dgram.createSocket('udp4'); }
        catch (e) { log('DLNA_SOCKET_ERR', where + ' ' + e.message); return; }
        sockets.push(sock);
        sock.on('message', onMessage(where));
        sock.on('error', function (e) {
            log(up ? 'DLNA_SOCKET_ERR' : 'DLNA_BIND_ERR', where + ' ' + e.message);
            try { sock.close(); } catch (x) {}
        });
        function ready() {
            up = true;
            if (iface && !hosts) { try { sock.setBroadcast(true); } catch (e) { log('DLNA_SOCKET_ERR', where + ' setBroadcast: ' + e.message); } }
            search(sock, iface, hosts);
            setTimeout(function () { if (!finished) search(sock, iface, hosts); }, 800);   // UDP gets lost; ask twice
        }
        try { if (iface) sock.bind(0, iface.address, ready); else sock.bind(ready); }
        catch (e) { log('DLNA_BIND_ERR', where + ' ' + e.message); }
    }

    log('DLNA_SEARCH_START', plan.map(function (i) {
        return i.address + '/' + i.netmask + ' (' + (i.hosts.length ? i.hosts.length + ' hosts' : 'multicast + broadcast only') + ')';
    }));
    open(null);
    plan.forEach(function (i) {
        open(i);
        for (var k = 0; k < i.hosts.length; k += DLNA_SWEEP_CHUNK) open(i, i.hosts.slice(k, k + DLNA_SWEEP_CHUNK));
    });
    if (!sockets.length) return sendJson(res, 200, { ok: false, error: 'no UDP socket on this TV' });

    setTimeout(function () {
        finished = true;
        sockets.forEach(function (s) { try { s.close(); } catch (e) {} });
        log('DLNA_SEARCH_ANSWERS', locations);
        var found = [];
        eachLimited(locations, 8, function (loc, done) {
            httpText(loc, 'GET', null, null, function (err, status, xml) {
                var d = !err && status === 200 ? parseDeviceDescription(xml, loc) : null;
                if (!d) log('DLNA_DESCRIPTION_SKIP', loc + ' ' + (err ? err.message : 'HTTP ' + status + ' / no ContentDirectory'));
                else if (!found.some(function (f) { return f.id === d.id; })) found.push(d);
                done();
            });
        }, function () {
            /* Whatever the search could not reach, the announcements may have. */
            found = mergeServers(found, passiveServers);
            log('DLNA_SERVERS', found);
            sendJson(res, 200, { ok: true, servers: found });
        });
    }, DLNA_SEARCH_MS);
}

/* POST /dlna/browse { control, id } — id '0' is a server's root. */
function handleDlnaBrowse(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var q;
        try { q = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        if (!/^https?:\/\//i.test(q.control || '')) return sendJson(res, 400, { ok: false, error: 'control URL required' });
        var id = q.id === undefined || q.id === '' ? '0' : String(q.id);
        dlnaBrowse(q.control, id, function (err, entries) {
            if (err) { log('DLNA_BROWSE_ERR', id + ' @ ' + q.control + ': ' + err.message); return sendJson(res, 200, { ok: false, error: err.message }); }
            log('DLNA_BROWSE', id + ': ' + entries.length + ' entries');
            sendJson(res, 200, { ok: true, entries: entries });
        });
    });
}

/* ── passive discovery (issue #131) ────────────────────────────────────────
 * A server that only ever answers multicast is invisible to an active search
 * whenever the client's own M-SEARCH does not survive the trip — a wireless
 * client whose AP drops 239.x towards the wired LAN, or a switch doing IGMP
 * snooping without a querier on that group.  The same networks still deliver
 * the server's periodic NOTIFY announcements, which is how the TV's own DLNA
 * browser finds it.  So keep one socket joined to the group and remember every
 * server it hears about, and merge those with whatever a search turns up. */
var passiveServers   = {};      // id -> { id, name, control }
var passiveLocations = {};      // location -> when its description was last read
var passiveIds       = {};      // id -> the location it was read from, for byebye
var PASSIVE_RETRY_MS = 300000;  // re-read a description at most this often

/* What a search found, plus what the announcements taught us, one entry per
 * server id, by name.  A search result wins: it is the fresher description. */
function mergeServers(found, remembered) {
    var out = (found || []).slice();
    Object.keys(remembered || {}).forEach(function (id) {
        if (!out.some(function (f) { return f.id === id; })) out.push(remembered[id]);
    });
    return out.sort(function (a, b) { return a.name.localeCompare(b.name); });
}

/* Only a description actually read is logged: every UPnP device on the LAN
 * announces, often, and a line per NOTIFY would push the SMB trail out of the
 * ring buffer. */
function passiveRemember(location, from) {
    var now = Date.now();
    if (passiveLocations[location] && now - passiveLocations[location] < PASSIVE_RETRY_MS) return;
    passiveLocations[location] = now;
    httpText(location, 'GET', null, null, function (err, status, xml) {
        if (passiveLocations[location] !== now) return;     // said byebye while we were reading
        var d = !err && status === 200 ? parseDeviceDescription(xml, location) : null;
        log('DLNA_PASSIVE_READ', { from: from || '?', location: location,
                                   server: d ? d.name : (err ? err.message : 'HTTP ' + status + ' / no ContentDirectory') });
        if (!d) return;
        passiveServers[d.id] = d;
        passiveIds[d.id] = location;
    });
}

/* ssdp:byebye names the device by USN ("uuid:…" or "uuid:…::urn:…"), which
 * carries the description's UDN.  Drop the server and forget its location,
 * so its next ssdp:alive is read again at once. */
function passiveForget(usn) {
    var id = String(usn || '').split('::')[0];
    if (!passiveServers[id] && !passiveIds[id]) return;     // a device we never listed, or a repeat
    log('DLNA_PASSIVE_BYEBYE', id);
    delete passiveLocations[passiveIds[id]];
    delete passiveIds[id];
    delete passiveServers[id];
}

function startDlnaPassive(ifaces) {
    if (!dgram) { log('DLNA_PASSIVE_ERR', 'no UDP on this TV'); return; }
    var sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
    catch (e) { log('DLNA_PASSIVE_ERR', 'socket: ' + (e && e.message)); return; }
    sock.on('message', function (msg, rinfo) {
        var h = parseSsdp(msg.toString('utf8'));
        if (!h) return;
        if (/ssdp:byebye/i.test(h.nts || '')) return passiveForget(h.usn);
        if (!h.location || !/^https?:\/\//i.test(h.location)) return;
        passiveRemember(h.location, rinfo && rinfo.address);
    });
    sock.on('error', function (e) { log('DLNA_PASSIVE_ERR', String(e && e.message)); });
    try {
        sock.bind(SSDP_PORT, function () {
            var joined = [];
            (ifaces || localIPv4s()).forEach(function (i) {
                try { sock.addMembership(SSDP_ADDR, i.address); joined.push(i.address); }
                catch (e) { log('DLNA_PASSIVE_JOIN_ERR', i.address + ' ' + (e && e.message)); }
            });
            log('DLNA_PASSIVE_START', joined.length ? joined.join(', ') : 'no interface joined the group');
        });
    } catch (e) { log('DLNA_PASSIVE_BIND_ERR', e && e.message); }
}

/* ============================================================================
 * WebDAV servers (issue #145)
 * ----------------------------------------------------------------------------
 * A Nextcloud, a NAS's WebDAV server or a cloud drive is just HTTP: PROPFIND
 * lists a folder, GET with a Range header reads a file.  The page could send
 * those itself, but it can't accept a home server's self-signed certificate,
 * can't hand AVPlay the credentials, and would leave the trail out of the
 * ring-buffer log.  So the service does it, the way it does SMB:
 *
 *   POST /dav/connect { id, url, user, pass, insecure }
 *                       → PROPFIND Depth 0 on the root, which proves the
 *                         address, the credentials and the certificate;
 *                         remembers the server under `id`
 *   GET  /dav/list?srv=<id>&path=/Films   → { ok, entries:[{ name, isDir, size }] }
 *   GET  /dav/stream?srv=<id>&path=/Films/a.mkv
 *                       → the file, Range and all, for AVPlay
 *
 * Auth is whatever the server asks for in its 401: Basic, or Digest (Apache's
 * mod_dav and some NAS boxes).  Nothing is sent until the server has asked,
 * and what it asked for is remembered per server so a stream's many Range
 * requests don't each cost a round trip.  `insecure` accepts a certificate
 * the TV can't verify — the self-signed one on a NAS at home.
 * ==========================================================================*/

var https = require('https');

var DAV_HTTP_MS      = 20000;              // PROPFIND, and a stream's headers
var DAV_MAX_BYTES    = 8 * 1024 * 1024;    // one PROPFIND reply
var DAV_MAX_REDIRECT = 3;
var DAV_PROPFIND_BODY =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<d:propfind xmlns:d="DAV:"><d:prop>' +
    '<d:resourcetype/><d:getcontentlength/><d:displayname/>' +
    '</d:prop></d:propfind>';

var davById = {};     // id -> { id, url, user, pass, insecure }
var davAuth = {};     // id -> { scheme: 'basic' } | { scheme: 'digest', ch, nc }

/* The server's root with one trailing slash; '' when it isn't http(s). */
function davRoot(url) {
    var u = String(url || '').trim();
    if (!/^https?:\/\/[^\/\s]+/i.test(u)) return '';
    return u.replace(/\/*$/, '/');
}
/* Where `path` below the root is: each segment percent-encoded, a
 * collection with its trailing slash so no server has to redirect us to it. */
function davUrl(server, path, isDir) {
    var segs = String(path || '').split('/'), enc = [];
    for (var i = 0; i < segs.length; i++) if (segs[i]) enc.push(encodeURIComponent(segs[i]));
    return davRoot(server.url) + enc.join('/') + (isDir && enc.length ? '/' : '');
}

function md5hex(s) { return crypto.createHash('md5').update(utf8Bytes(s)).digest('hex'); }

/* The schemes a 401 offers: { basic, digest: { realm, nonce, qop, opaque,
 * algorithm, stale } }.  Node folds repeated headers into one string. */
function parseAuthChallenge(h) {
    var out = { basic: false, digest: null }, text = String(h || '');
    if (/(^|[\s,])basic(\s|$)/i.test(text)) out.basic = true;
    var m = /(^|[\s,])digest\s+([\s\S]*)/i.exec(text);
    if (m) {
        var d = {}, re = /([a-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/gi, p;
        while ((p = re.exec(m[2]))) d[p[1].toLowerCase()] = p[2] !== undefined ? p[2].replace(/\\(.)/g, '$1') : p[3];
        if (d.realm !== undefined && d.nonce) out.digest = d;
    }
    return out;
}
/* The Authorization value for one Digest request (RFC 7616, MD5 only —
 * what mod_dav and the NAS boxes do).  qop=auth when offered. */
function digestAuthorization(ch, method, uri, user, pass, nc, cnonce) {
    var alg = String(ch.algorithm || 'MD5').toUpperCase();
    var ha1 = md5hex(user + ':' + ch.realm + ':' + pass);
    if (alg === 'MD5-SESS') ha1 = md5hex(ha1 + ':' + ch.nonce + ':' + cnonce);
    var ha2 = md5hex(method + ':' + uri);
    var qop = /(^|,)\s*auth\s*(,|$)/i.test(ch.qop || '') ? 'auth' : '';
    var ncHex = ('00000000' + nc.toString(16)).slice(-8);
    var resp = qop ? md5hex(ha1 + ':' + ch.nonce + ':' + ncHex + ':' + cnonce + ':' + qop + ':' + ha2)
                   : md5hex(ha1 + ':' + ch.nonce + ':' + ha2);
    var out = 'Digest username="' + user.replace(/"/g, '\\"') + '", realm="' + ch.realm + '", nonce="' + ch.nonce +
              '", uri="' + uri + '", response="' + resp + '", algorithm=' + alg;
    if (qop) out += ', qop=' + qop + ', nc=' + ncHex + ', cnonce="' + cnonce + '"';
    if (ch.opaque) out += ', opaque="' + ch.opaque + '"';
    return out;
}
function davAuthorization(server, method, uri) {
    var a = davAuth[server.id];
    if (!a || !server.user) return '';
    if (a.scheme === 'basic') return 'Basic ' + base64(utf8Bytes(server.user + ':' + (server.pass || '')));
    a.nc = (a.nc || 0) + 1;
    return digestAuthorization(a.ch, method, uri, server.user, server.pass || '', a.nc, crypto.randomBytes(8).toString('hex'));
}

/* What went wrong, for the app: { code, error }.  code picks the text the
 * app shows; error is the detail for the log. */
function davError(code, text) { var e = new Error(text); e.code = code; return e; }
function davSocketError(e) {
    var c = (e && e.code) || '';
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(c) || /certificate/i.test(e && e.message || ''))
        return davError('cert', c || e.message);
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return davError('host', 'host not found');
    if (c === 'ECONNREFUSED') return davError('refused', 'connection refused');
    if (c === 'ETIMEDOUT' || c === 'EHOSTUNREACH') return davError('unreachable', c);
    return davError('other', (e && e.message) || String(e));
}

/* One request to the server: cb(err, res, text).  With opts.stream the
 * response is handed over unread (for piping), else its body comes as text.
 * A 401 is answered once with what the server asked for; a redirect is
 * followed, carrying credentials only to the same host. */
function davRequest(server, method, target, headers, opts, cb) {
    opts = opts || {};
    var done = false, retried = false, hops = 0;
    function finish(err, res, text) { if (done) return; done = true; cb(err, res, text); }
    function attempt(url) {
        var u = require('url').parse(url);
        if (!u.hostname) return finish(davError('other', 'bad url'));
        var secure = u.protocol === 'https:';
        var h = {};
        for (var k in headers) if (headers[k] !== undefined) h[k] = headers[k];
        h['User-Agent'] = 'Tessel';
        var sameHost = require('url').parse(davRoot(server.url)).host === u.host;
        var auth = sameHost ? davAuthorization(server, method, u.path) : '';
        if (auth) h['Authorization'] = auth;
        var req;
        try {
            req = (secure ? https : http).request({
                host: u.hostname, port: u.port || (secure ? 443 : 80), path: u.path, method: method,
                headers: h, agent: false, rejectUnauthorized: !server.insecure
            }, function (res) {
                var status = res.statusCode;
                if (status === 401 && !retried && server.user && sameHost) {
                    retried = true;
                    var ch = parseAuthChallenge(res.headers['www-authenticate']);
                    res.resume();
                    if (ch.digest) { davAuth[server.id] = { scheme: 'digest', ch: ch.digest, nc: 0 }; return attempt(url); }
                    if (ch.basic && !(davAuth[server.id] && davAuth[server.id].scheme === 'basic')) {
                        davAuth[server.id] = { scheme: 'basic' };
                        return attempt(url);
                    }
                    return finish(davError('auth', 'HTTP 401'), res);
                }
                if ((status === 301 || status === 302 || status === 307 || status === 308) && res.headers.location && hops < DAV_MAX_REDIRECT) {
                    hops++;
                    res.resume();
                    return attempt(require('url').resolve(url, res.headers.location));
                }
                if (opts.stream) return finish(null, res);
                var chunks = [], size = 0;
                res.on('data', function (c) {
                    size += c.length;
                    if (size > DAV_MAX_BYTES) { try { req.abort(); } catch (e) {} return finish(davError('other', 'reply too large')); }
                    chunks.push(c);
                });
                res.on('end', function () { finish(null, res, Buffer.concat(chunks).toString('utf8')); });
            });
            req.setTimeout(DAV_HTTP_MS, function () { try { req.abort(); } catch (e) {} finish(davError('timeout', 'timeout')); });
            req.on('error', function (e) { finish(davSocketError(e)); });
            if (opts.onRequest) opts.onRequest(req);
            req.end(opts.body || undefined);
        } catch (e) { finish(davSocketError(e)); }
    }
    attempt(target);
}

/* What a status other than 207 means for a PROPFIND. */
function davStatusError(status) {
    if (status === 401 || status === 403) return davError('auth', 'HTTP ' + status);
    if (status === 404 || status === 410) return davError('notfound', 'HTTP ' + status);
    if (status === 405 || status === 501 || (status >= 200 && status < 300)) return davError('notdav', 'HTTP ' + status);
    return davError('other', 'HTTP ' + status);
}

/* A path's decoded, trailing-slash-free form, for comparing hrefs. */
function davPlainPath(p) {
    var s = String(p || '');
    try { s = decodeURIComponent(s); } catch (e) {}
    return s.replace(/\/+$/, '');
}
/* A multistatus reply for the collection at `url` → its entries, itself
 * left out: [{ name, isDir, size }], folders first. */
function parseMultistatus(xml, url) {
    var self = davPlainPath(require('url').parse(url).pathname);
    var out = [];
    xmlElements(xml, 'response').forEach(function (r) {
        var href = xmlText(r.body, 'href');
        if (!href) return;
        var p = /^[a-z][a-z0-9+.-]*:\/\//i.test(href) ? require('url').parse(href).pathname : href;
        var plain = davPlainPath(p);
        if (plain === self) return;
        var name = plain.split('/').pop() || xmlText(r.body, 'displayname');
        if (!name) return;
        var isDir = /<(?:[\w.-]+:)?collection\b/i.test(xmlText(r.body, 'resourcetype'));
        var size = parseInt(xmlText(r.body, 'getcontentlength'), 10);
        out.push({ name: name, isDir: isDir, size: isDir || !(size > 0) ? 0 : size });
    });
    out.sort(function (a, b) {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
    });
    return out;
}

/* PROPFIND on the collection at `path`: cb(err, entries). */
function davPropfind(server, path, depth, cb) {
    var url = davUrl(server, path, true);
    davRequest(server, 'PROPFIND', url, {
        'Depth': String(depth), 'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(DAV_PROPFIND_BODY))
    }, { body: DAV_PROPFIND_BODY }, function (err, res, text) {
        if (err) return cb(err);
        if (res.statusCode !== 207) return cb(davStatusError(res.statusCode));
        if (!/<(?:[\w.-]+:)?multistatus\b/i.test(text)) return cb(davError('notdav', 'no multistatus'));
        cb(null, parseMultistatus(text, url));
    });
}

function davServerOf(query) { return davById[(query && query.srv) || ''] || null; }

function handleDavConnect(req, res) {
    var raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
        var b;
        try { b = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        var server = { id: String(b.id || ''), url: davRoot(b.url), user: String(b.user || ''),
                       pass: String(b.pass || ''), insecure: !!b.insecure };
        log('DAV_CONNECT_REQ', { id: server.id, url: server.url, user: server.user || '(none)',
                                 pass: server.pass ? server.pass.length + ' chars' : 'none', insecure: server.insecure });
        if (!server.url) return sendJson(res, 400, { ok: false, code: 'other', error: 'http(s) URL required' });
        delete davAuth[server.id];   // the credentials may have changed
        davPropfind(server, '', 0, function (err) {
            if (err) {
                log('DAV_CONNECT_FAIL', { code: err.code, error: err.message });
                return sendJson(res, 502, { ok: false, code: err.code, error: err.message });
            }
            davById[server.id] = server;
            log('DAV_CONNECT_OK', { id: server.id, auth: (davAuth[server.id] || {}).scheme || 'none' });
            sendJson(res, 200, { ok: true, auth: (davAuth[server.id] || {}).scheme || 'none' });
        });
    });
}

function handleDavList(req, res, query) {
    var server = davServerOf(query);
    if (!server) return sendJson(res, 409, { ok: false, code: 'other', error: 'not connected' });
    var path = query.path || '';
    davPropfind(server, path, 1, function (err, entries) {
        if (err) {
            log('DAV_LIST_FAIL', { path: path, code: err.code, error: err.message });
            return sendJson(res, 502, { ok: false, code: err.code, error: err.message });
        }
        log('DAV_LIST_OK', { path: path, entries: entries.length });
        sendJson(res, 200, { ok: true, path: path, entries: entries });
    });
}

/* The file at `path`, as the server sends it: its status, its Range
 * handling, its length. */
function handleDavStream(req, res, query) {
    var server = davServerOf(query);
    if (!server) { cors(res, 409, 'text/plain'); return res.end('not connected'); }
    var path = query.path || '';
    var headers = {};
    if (req.headers.range) headers['Range'] = req.headers.range;
    var upstream = null, aborted = false;
    req.on('close', function () { aborted = true; if (upstream) try { upstream.abort(); } catch (e) {} });
    davRequest(server, req.method === 'HEAD' ? 'HEAD' : 'GET', davUrl(server, path, false), headers,
               { stream: true, onRequest: function (r) { upstream = r; } }, function (err, up) {
        if (err) {
            log('DAV_STREAM_FAIL', { path: path, code: err.code, error: err.message });
            if (aborted) return;
            cors(res, 502, 'text/plain'); return res.end(err.message);
        }
        var status = up.statusCode;
        if (status !== 200 && status !== 206 && status !== 416) {
            log('DAV_STREAM_FAIL', { path: path, status: status });
            up.resume();
            cors(res, status === 401 || status === 403 ? 403 : status === 404 ? 404 : 502, 'text/plain');
            return res.end('HTTP ' + status);
        }
        var h = { 'Accept-Ranges': 'bytes' };
        // Our type for an extension we know (a .srt reads as text, as off a
        // share); the server's for the rest.
        var ct = contentType(path);
        if (ct === 'application/octet-stream') ct = up.headers['content-type'] || ct;
        if (up.headers['content-length'] !== undefined) h['Content-Length'] = up.headers['content-length'];
        if (up.headers['content-range']) h['Content-Range'] = up.headers['content-range'];
        cors(res, status, ct, h);
        if (req.method === 'HEAD') { up.resume(); return res.end(); }
        up.on('error', function () { try { res.end(); } catch (e) {} });
        up.pipe(res);
    });
}

var server = http.createServer(function (req, res) {
    if (!fromThisTv(req)) { cors(res, 403, 'text/plain'); return res.end('Forbidden'); }
    var u = require('url').parse(req.url, true);
    if (req.method === 'OPTIONS') { cors(res, 204, 'text/plain', null, req); return res.end(); }

    if (u.pathname === '/smb/ping')        return sendJson(res, 200, { ok: true, connected: !!credsById[''], servers: Object.keys(credsById), dav: Object.keys(davById), version: SERVICE_VERSION });
    if (u.pathname === '/smb/quit' && req.method === 'POST')   return handleQuit(req, res);
    if (u.pathname === '/smb/debug/logs')  return sendJson(res, 200, { logs: LOGS });
    if (u.pathname === '/smb/connect' && req.method === 'POST') return handleConnect(req, res);
    if (u.pathname === '/smb/shares' && req.method === 'POST')  return handleShares(req, res);
    if (u.pathname === '/smb/list')        return handleList(req, res, u.query);
    if (u.pathname === '/smb/write' && req.method === 'POST') return handleWrite(req, res, u.query);
    if (u.pathname === '/smb/new' && req.method === 'POST')   return handleWrite(req, res, u.query, true);
    if (u.pathname === '/smb/fileops' && req.method === 'POST') return handleFileOps(req, res);
    if (u.pathname === '/smb/delete' && req.method === 'POST') return handleDelete(req, res, u.query);
    if (u.pathname === '/smb/rename' && req.method === 'POST') return handleRename(req, res, u.query);
    if (u.pathname === '/smb/stream')      return handleStream(req, res, u.query);

    // Local relay control plane — only reachable on loopback, because the LAN
    // listener above doesn't route these paths.
    if (u.pathname === '/local/enable' && req.method === 'POST')  return handleLocalEnable(req, res);
    if (u.pathname === '/local/disable' && req.method === 'POST') return handleLocalDisable(req, res);
    if (u.pathname === '/local/list')  return handleDriveList(req, res, u.query);
    if (u.pathname === '/local/fs')    return handleDriveFs(req, res, u.query);
    if (u.pathname === '/local/file' && (req.method === 'GET' || req.method === 'HEAD'))
        return handleDriveFile(req, res, u.query);
    if (u.pathname === '/local/status')
        return sendJson(res, 200, { ok: true, enabled: !!localServer, url: localServer ? localURL() : '' });

    // API keys typed on a phone or PC: the page itself is on its own port.
    if (u.pathname === '/keys/open' && req.method === 'POST')  return handleKeysOpen(req, res);
    if (u.pathname === '/keys/close' && req.method === 'POST') return handleKeysClose(req, res);
    if (u.pathname === '/keys/poll')  return handleKeysPoll(req, res);

    // LAN discovery — replaces typing a pairing code between two screens.
    if (u.pathname === '/discover') return handleDiscover(req, res, u.query);

    // DLNA media servers (issue #131).
    if (u.pathname === '/dlna/discover') return handleDlnaDiscover(req, res);
    if (u.pathname === '/dlna/browse' && req.method === 'POST') return handleDlnaBrowse(req, res);

    // WebDAV servers (issue #145).
    if (u.pathname === '/dav/connect' && req.method === 'POST') return handleDavConnect(req, res);
    if (u.pathname === '/dav/list')    return handleDavList(req, res, u.query);
    if (u.pathname === '/dav/stream')  return handleDavStream(req, res, u.query);

    cors(res, 404, 'text/plain'); res.end('Not Found');
});

var serverStarted = false;
function startServer() {
    if (serverStarted) return server;
    serverStarted = true;
    var realProcess = typeof process !== 'undefined' && process && typeof process.pid === 'number';
    if (realProcess) readOldTrail();
    /* No idle limit on a request.  Node before 13 drops a socket after two
     * quiet minutes, and the player goes quiet on its stream for as long as
     * a film stays paused (the 2018 sets run such a Node). */
    try { if (typeof server.setTimeout === 'function') server.setTimeout(0); } catch (e) {}
    try {
        if (typeof server.listen === 'function') {
            server.listen(PORT, LISTEN_HOST, function () {
                log('SMB_PROXY_LISTENING', LISTEN_HOST + ':' + PORT + ' version ' + SERVICE_VERSION);
            });
        }
        if (typeof server.on === 'function') {
            server.on('error', function (err) {
                log('SMB_PROXY_ERROR', err && err.message);
            });
        }
    } catch (e) {
        log('SMB_PROXY_LISTEN_EXCEPTION', e && e.message);
    }
    /* Not under the unit-test loader: there `process` is a stub and a real socket
     * would be bound for the lifetime of the test run. */
    if (realProcess) startDlnaPassive();
    return server;
}

/* POST /smb/quit: the page found this service to be another build than its own.
 * Stop listening, so the port is free for the new one, and end the process.
 * Where the platform offers no way to end it, the next launch request finds
 * serverStarted false and listens again: the old service answers as before,
 * which is no worse than not having asked. */
function handleQuit(req, res) {
    log('SERVICE_QUIT', { version: SERVICE_VERSION });
    sendJson(res, 200, { ok: true });
    keysClose('quit');
    setTimeout(function () {
        try { server.close(); } catch (e) {}
        serverStarted = false;
        try {
            if (typeof tizen !== 'undefined' && tizen.application && tizen.application.getCurrentApplication) {
                tizen.application.getCurrentApplication().exit();
                return;
            }
        } catch (e) { log('SERVICE_QUIT_EXIT_FAILED', e && e.message); }
        // Tizen 10 runs the service inside the web runtime (Electron): ending
        // the process there could take more than the service with it.  The
        // page stops it through wrt:service instead.
        var realProcess = typeof process !== 'undefined' && process && typeof process.pid === 'number';
        if (realProcess && !(process.versions && process.versions.electron)) process.exit(0);
    }, 100);
}

// Start now (plain node, or the Tizen 10 vm.runInThisContext loader); the lifecycle hooks
// below start it as well, for hosts that call onStart. startServer is idempotent.
startServer();

process.on('uncaughtException', function (e) {
    var where = (e && e.stack) ? String(e.stack).split('\n').slice(0, 4).join(' <- ') : '';
    log('UNCAUGHT', (e && e.message) + (where ? ' | ' + where : ''));
    if (activeStreams > 0) writeTrail();
});

var onStart = function () { startServer(); log('service onStart'); };
var onRequest = function () { startServer(); log('service onRequest'); };
var onStop = function () { log('service onStop'); };
var onExit = function () { log('service onExit'); };

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        server: server,
        PORT: PORT,
        LISTEN_HOST: LISTEN_HOST,
        startServer: startServer,
        onStart: onStart,
        onRequest: onRequest,
        onStop: onStop,
        onExit: onExit,
        smbRemoveTree: smbRemoveTree,   // for the delete tests
        smbRenameTarget: smbRenameTarget
    };
}
