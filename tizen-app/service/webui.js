/* webui.js — the remote page, served by the same service as the SMB proxy.
 *
 * The TV is the only thing that can play something, and a .wgt in the retail
 * WebView cannot listen on a socket (see docs/SEND-URL-FROM-DEVICE.md), so the
 * page is a remote, not a player: it queues a command here, and the TV's own
 * page (js/webui-bridge.js) picks it up on its next poll, runs it, and reports
 * back what is playing.  One queue, one snapshot, no second protocol.
 *
 * Who may open it: the TV itself, always; anyone else only with the key the TV
 * mints and hands over at POST /webui/api/arm.  Without that key the guard in
 * service.js answers 403 on every route, exactly as before.
 *
 * ES5 on purpose, like the rest of the service: Tizen 4 runs Node 4.4.3.
 */

var PAGE = require('./webui-page.js');

var KEY_MIN   = 4;     // a short code is typed by hand into the TV's browser
var MAX_QUEUE = 20;    // a stale remote must not pile up commands
var ALIVE_MS  = 15000; // no poll for this long and the TV page is gone

/* Four digits is 10 000 guesses, which a script on the LAN walks through in a
 * second.  The code stays short because it is typed; the guessing is what gets
 * stopped: this many wrong keys in a row and the door shuts for a while. */
var GUESS_MAX = 20;
var LOCK_MS   = 30000;

var ALLOWED = { play: 1, 'play-smb': 1, 'play-dav': 1, toggle: 1, pause: 1, resume: 1,
                stop: 1, seek: 1, home: 1, settings: 1, toast: 1 };

var key = '';          // minted by the TV page, empty until it arms
var queue = [];        // [{ id, cmd, arg }]
var seq = 0;
var lastPoll = 0;
var reported = { state: 'NONE', title: '', position: 0, duration: 0 };

function log(ctx, what, extra) {
    if (ctx && typeof ctx.log === 'function') ctx.log(what, extra);
}

/* Constant-time-ish compare: the key guards the SMB credentials of the house,
 * so it is not compared with ===, which returns on the first wrong byte. */
function same(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    var d = 0;
    for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
}

/* True when the request carries the key the TV handed over.  The guard in
 * service.js calls this for a peer that is not the TV.  Wrong keys are counted:
 * with four digits a burst of guesses would otherwise find the code. */
var wrong = 0, shutUntil = 0;

function authorized(query) {
    if (!key) return false;
    var now = Date.now();
    if (shutUntil > now) return false;
    var given = (query && query.key) || '';
    if (typeof given === 'string' && same(given, key)) { wrong = 0; return true; }
    if (++wrong >= GUESS_MAX) {
        wrong = 0;
        shutUntil = now + LOCK_MS;
        log(null, 'WEBUI_LOCKED_OUT', { for_ms: LOCK_MS });
    }
    return false;
}

function armed() { return !!key; }
function currentKey() { return key; }

function readBody(req, cb) {
    var raw = '', over = false;
    req.on('data', function (c) {
        if (over) return;
        raw += c;
        if (raw.length > 16384) over = true;
    });
    req.on('end', function () {
        if (over) return cb(new Error('too large'));
        var b;
        try { b = JSON.parse(raw || '{}'); } catch (e) { return cb(new Error('bad json')); }
        cb(null, b);
    });
}

function snapshot(ctx) {
    var smb = [], dav = [], id;
    var creds = (ctx && ctx.credsById) ? ctx.credsById() : {};
    for (id in creds) {
        if (!Object.prototype.hasOwnProperty.call(creds, id)) continue;
        var c = creds[id] || {};
        smb.push({ id: id, host: c.host || '', share: c.share || '' });
    }
    var tvs = (ctx && ctx.davById) ? ctx.davById() : {};
    for (id in tvs) {
        if (!Object.prototype.hasOwnProperty.call(tvs, id)) continue;
        var d = tvs[id] || {};
        dav.push({ id: id, url: d.url || '', user: d.user || '' });
    }
    var urls = [];
    if (key && ctx && typeof ctx.lanAddress === 'function') {
        var ip = '';
        try { ip = ctx.lanAddress() || ''; } catch (e) { ip = ''; }
        if (ip) urls.push('http://' + ip + ':' + (ctx.port || 8127) + '/webui?key=' + key);
        urls.push('http://127.0.0.1:' + (ctx.port || 8127) + '/webui?key=' + key);
    }
    return {
        ok: true,
        armed: armed(),
        bridge: { alive: !!lastPoll && (Date.now() - lastPoll) < ALIVE_MS, at: lastPoll },
        player: { state: reported.state, title: reported.title,
                  position: reported.position, duration: reported.duration },
        servers: smb,
        dav: dav,
        urls: urls
    };
}

function handleArm(req, res, ctx) {
    readBody(req, function (err, b) {
        if (err) return ctx.sendJson(res, 400, { ok: false, error: err.message });
        var k = String(b.key || '');
        if (!/^[0-9]{4,24}$/.test(k)) return ctx.sendJson(res, 400, { ok: false, error: 'key must be 4 to 24 digits' });
        key = k;
        log(ctx, 'WEBUI_ARMED', { key: k.length + ' chars' });
        ctx.sendJson(res, 200, snapshot(ctx));
    });
}

function handleCommand(req, res, ctx) {
    readBody(req, function (err, b) {
        if (err) return ctx.sendJson(res, 400, { ok: false, error: err.message });
        var cmd = String(b.cmd || '');
        if (!ALLOWED[cmd]) return ctx.sendJson(res, 400, { ok: false, error: 'unknown command' });
        while (queue.length >= MAX_QUEUE) queue.shift();
        seq++;
        queue.push({ id: seq, cmd: cmd, arg: b.arg === undefined ? null : b.arg });
        log(ctx, 'WEBUI_CMD', { cmd: cmd, queued: queue.length });
        ctx.sendJson(res, 200, { ok: true, queued: queue.length });
    });
}

/* The TV page asks for what to do next.  It is the only reader of the queue,
 * and it takes it whole: a command runs once, or not at all. */
function handlePoll(req, res, ctx) {
    lastPoll = Date.now();
    var out = queue;
    queue = [];
    ctx.sendJson(res, 200, { ok: true, commands: out });
}

function handleReport(req, res, ctx) {
    readBody(req, function (err, b) {
        if (err) return ctx.sendJson(res, 400, { ok: false, error: err.message });
        lastPoll = Date.now();
        reported = {
            state:    String(b.state || 'NONE'),
            title:    String(b.title || ''),
            position: Number(b.position) || 0,
            duration: Number(b.duration) || 0
        };
        ctx.sendJson(res, 200, { ok: true });
    });
}

/* The remote browses a share the TV has connected: same listings the TV shows,
 * through the same service functions.  The phone never holds the credentials;
 * it only names a server id the TV already connected. */
function handleList(req, res, url, ctx) {
    var q = url.query || {};
    var kind = String(q.kind || 'smb');
    var query = { srv: String(q.srv || ''), path: String(q.path || '') };
    var fn = kind === 'dav' ? (ctx.davEntries || null) : (ctx.listEntries || null);
    if (!fn) return ctx.sendJson(res, 400, { ok: false, error: 'unknown share kind' });
    fn(query, function (err, entries) {
        if (err) {
            log(ctx, 'WEBUI_LIST_FAIL', { kind: kind, error: err.message });
            return ctx.sendJson(res, err.message === 'not connected' ? 409 : 502,
                                { ok: false, error: err.message });
        }
        ctx.sendJson(res, 200, { ok: true, path: query.path, entries: entries });
    });
}

function handle(req, res, url, ctx) {
    var p = url.pathname;

    if (p === '/webui' || p === '/webui/') {
        ctx.cors(res, 200, 'text/html; charset=utf-8');
        return res.end(PAGE.html);
    }
    if (p === '/webui/api/arm' && req.method === 'POST')     return handleArm(req, res, ctx);
    if (p === '/webui/api/command' && req.method === 'POST') return handleCommand(req, res, ctx);
    if (p === '/webui/api/poll')                             return handlePoll(req, res, ctx);
    if (p === '/webui/api/report' && req.method === 'POST')  return handleReport(req, res, ctx);
    if (p === '/webui/api/list')                             return handleList(req, res, url, ctx);
    if (p === '/webui/api/state')                            return ctx.sendJson(res, 200, snapshot(ctx));

    ctx.cors(res, 404, 'text/plain');
    res.end('Not Found');
}

/* Node tests reset the module between cases. */
function reset() {
    key = ''; queue = []; seq = 0; lastPoll = 0; wrong = 0; shutUntil = 0;
    reported = { state: 'NONE', title: '', position: 0, duration: 0 };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        handle: handle, authorized: authorized, armed: armed, currentKey: currentKey,
        reset: reset, KEY_MIN: KEY_MIN, snapshot: snapshot,
        // The test suite checks this list against the bridge's switch.
        ALLOWED: Object.keys(ALLOWED)
    };
}