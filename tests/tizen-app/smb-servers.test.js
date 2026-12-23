/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');

var JS = path.join(__dirname, '../../tizen-app/js/');
var SMB_SRC    = fs.readFileSync(JS + 'smb.js', 'utf8');
var SERVER_SRC = fs.readFileSync(JS + 'server.js', 'utf8');

var BOX    = 'http://192.168.1.20:8200';
var STREAM = 'http://127.0.0.1:8127/smb/stream?path=';

var NAS   = { host: 'nas', port: 445, share: 'Media', user: 'tv', pass: 'pw', domain: '', anonymous: false };
var OTHER = { host: '192.168.1.5', port: 445, share: 'Films', user: 'tv', pass: 'pw2', domain: '', anonymous: false };

/* smb.js and server.js together, against a fake background service and box.
 * opts.api is what the box's /api/hello says; opts.probe answers /api/probe. */
function load(opts) {
    opts = opts || {};
    var store = {};
    if (opts.creds) store.vlctv_smb_v1 = JSON.stringify(opts.creds);
    if (opts.extra) store.vlctv_smb_extra_v1 = JSON.stringify(opts.extra);
    if (opts.paired !== false)
        store.vlctv_server_v1 = JSON.stringify({ url: BOX, token: 'tok', name: 'box', api: opts.cachedApi || opts.api || 2 });
    var connected = [];        // server ids the fake service holds
    var sent = [];             // every request, for the assertions
    var picker = null;
    var toasts = [];
    var shareRequests = [];    // what "find shares" asked the service
    var inputs = {};
    // Like a real <input>, whatever is assigned to .value reads back as text.
    function fakeInput() {
        var v = '';
        return Object.defineProperty({}, 'value', { get: function () { return v; }, set: function (x) { v = String(x); } });
    }
    ['host', 'port', 'share', 'user', 'pass', 'domain'].forEach(function (k) { inputs['smb-' + k] = fakeInput(); });
    var handlers = {};
    var buttons = {
        'smb-save': { addEventListener: function (ev, fn) { handlers.save = fn; } },
        'smb-server': { addEventListener: function (ev, fn) { handlers.server = fn; } },
        'smb-remove': { addEventListener: function (ev, fn) { handlers.remove = fn; }, style: {} },
        'smb-add-share': { addEventListener: function (ev, fn) { handlers.addShare = fn; }, style: {} },
        'smb-server-val': { textContent: '' },
        'smb-anon-val': { textContent: '' }
    };

    function reply(x, status, body) {
        x.readyState = 4; x.status = status;
        x.responseText = typeof body === 'string' ? body : JSON.stringify(body);
        if (x.onreadystatechange) x.onreadystatechange();
        if (x.onload) x.onload();
    }
    function FakeXHR() {}
    FakeXHR.prototype.open = function (method, url) { this.url = url; };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function (body) {
        var u = this.url;
        sent.push(u);
        if (/\/smb\/ping$/.test(u)) return reply(this, 200, { ok: true, servers: connected.slice() });
        if (/\/smb\/connect$/.test(u)) {
            var c = JSON.parse(body);
            connected.push(c.id);
            return reply(this, 200, { ok: true, dialect: 0x311, signing: false });
        }
        if (/\/smb\/shares$/.test(u)) {
            shareRequests.push(JSON.parse(body));
            return reply(this, 200, opts.shares ? { ok: true, shares: opts.shares } : { ok: false, error: 'access denied' });
        }
        if (/\/api\/hello$/.test(u)) return reply(this, 200, { app: 'vlc-tv-transcode', api: opts.api || 2 });
        if (/\/api\/adopt/.test(u)) return reply(this, 200, opts.adopt);
        if (/\/api\/probe\?/.test(u)) return reply(this, 200, opts.probe ? opts.probe(u) : { direct: true, reason: 'remux only' });
        reply(this, 404, 'not found');
    };

    var sandbox = {
        module: { exports: {} },
        Debug: { send: function () {}, net: function () {} },
        I18n: I18n,
        WatchHistory: opts.history,
        FileTypes: require('../../tizen-app/js/filetypes.js'),
        UI: { toast: function (m) { toasts.push(m); }, focusOn: function () {} },
        Settings: { get: function (k) { return k === 'smartRouting' ? opts.smart !== false : false; } },
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function (k, v) { store[k] = String(v); },
            removeItem: function (k) { delete store[k]; }
        },
        document: {
            readyState: 'complete',
            addEventListener: function () {},
            getElementById: function (id) { return inputs[id] || buttons[id] || null; }
        },
        window: { VlcApp: { openPicker: function (title, items, cur, cb) { picker = { title: title, items: items, cb: cb }; } } },
        setTimeout: function (fn) { fn(); },
        XMLHttpRequest: FakeXHR
    };
    vm.createContext(sandbox);
    vm.runInContext(SMB_SRC + '\nvar SMB_ = SMB;', sandbox);
    vm.runInContext(SERVER_SRC + '\nvar TS_ = TranscodeServer;', sandbox);
    var SMB = sandbox.SMB_, TS = sandbox.TS_;

    return {
        SMB: SMB, TS: TS, store: store, sent: sent, toasts: toasts, connected: connected,
        extra: function () { return JSON.parse(store.vlctv_smb_extra_v1 || '[]'); },
        first: function () { return JSON.parse(store.vlctv_smb_v1 || '{}'); },
        type: function (c) { for (var k in c) if (inputs['smb-' + k]) inputs['smb-' + k].value = String(c[k]); },
        save: function () { handlers.save(); },
        pick: function (code) { handlers.server(); var p = picker; picker = null; p.cb(code); return p; },
        remove: function (code) { handlers.remove(); var p = picker; picker = null; p.cb(code); },
        // Press "Add another share from this server"; the picker it opened, or null.
        addShare: function () { picker = null; handlers.addShare(); var p = picker; picker = null; return p; },
        shareRequests: shareRequests,
        field: function (k) { return inputs['smb-' + k].value; },
        shown: function (id) { return buttons[id].style.display !== 'none'; },
        resolve: function (uri) {
            var out = null;
            TS.resolvePlaybackUri(uri, function (u, route) { out = { url: u, route: route || null }; });
            assert.ok(out, 'resolver must call back synchronously with these stubs');
            return out;
        }
    };
}

// Objects made inside the vm context don't deepEqual ones made out here.
function plain(x) { return JSON.parse(JSON.stringify(x)); }

test('a single-server setup keeps the URLs it always had', function () {
    var t = load({ creds: NAS, paired: false });
    assert.deepStrictEqual(plain(t.SMB.servers().map(function (s) { return s.id; })), ['']);
    assert.strictEqual(t.SMB.streamUrl('Movies/a.mkv', ''), STREAM + 'Movies%2Fa.mkv');
    assert.strictEqual(t.SMB.streamServerOf(STREAM + 'Movies%2Fa.mkv'), '');
});

test('a server added next to the first one is stored apart, and its URLs name it', function () {
    var t = load({ creds: NAS, paired: false });
    var p = t.pick('new');
    assert.deepStrictEqual(plain(p.items.map(function (i) { return i.code; })), ['', 'new']);
    t.type({ host: '\\\\192.168.1.5\\Films', share: '', user: 'tv', pass: 'pw2' });
    t.save();
    assert.strictEqual(t.first().host, 'nas', 'the first server is left alone');
    var extra = t.extra();
    assert.strictEqual(extra.length, 1);
    assert.strictEqual(extra[0].share, 'Films');
    assert.ok(extra[0].id);
    assert.strictEqual(t.SMB.findServer('192.168.1.5', 'FILMS'), extra[0].id);
    var u = t.SMB.streamUrl('a.mkv', extra[0].id);
    assert.strictEqual(u, STREAM + 'a.mkv&srv=' + extra[0].id);
    assert.strictEqual(t.SMB.streamServerOf(u), extra[0].id);
});

test('the first server added to an empty TV goes where older builds look', function () {
    var t = load({ paired: false });
    t.type({ host: 'nas', share: 'Media' });
    t.save();
    assert.strictEqual(t.first().share, 'Media');
    assert.strictEqual(t.extra().length, 0);
});

test('saving a server that is already in the list is refused', function () {
    var t = load({ creds: NAS, paired: false });
    t.pick('new');
    t.type({ host: 'NAS', share: 'media' });
    t.save();
    assert.strictEqual(t.extra().length, 0);
    assert.ok(t.toasts.indexOf(I18n.t('smb.duplicate')) >= 0, t.toasts.join(' | '));
});

test('removing a server asks first, and keeps it on Cancel', function () {
    var t = load({ creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], paired: false });
    t.pick('x1');
    t.remove('keep');
    assert.strictEqual(t.extra().length, 1);
    t.remove('remove');
    assert.strictEqual(t.extra().length, 0);
    assert.strictEqual(t.first().host, 'nas');
});

test('adopting from a box with two shares fills the first server and adds the other', function () {
    var t = load({
        creds: OTHER, api: 3,
        adopt: { ok: true, smb: NAS, extra_smb: [Object.assign({ id: 'ab12' }, OTHER)] }
    });
    var got = null;
    t.TS.adoptShare(function (err, smb) { assert.ifError(err); got = smb; });
    assert.strictEqual(got.label, 'nas/Media, 192.168.1.5/Films');
    assert.strictEqual(t.first().host, 'nas');
    var extra = t.extra();
    assert.strictEqual(extra.length, 1, 'the box\'s other share is added, with its own password');
    assert.strictEqual(extra[0].pass, 'pw2');
    // Adopting again updates rather than duplicates.
    t.TS.adoptShare(function () {});
    assert.strictEqual(t.extra().length, 1);
});

test('files on an added server go through a box that knows several shares, named by host and share', function () {
    var t = load({ creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], api: 3, smart: false });
    var u = t.TS.playUrl('a b.mkv', t.SMB.serverById('x1'));
    assert.strictEqual(u, BOX + '/play?path=a%20b.mkv&host=192.168.1.5&share=Films&token=tok');
    assert.strictEqual(t.TS.playUrl('a b.mkv', null), BOX + '/play?path=a%20b.mkv&token=tok');
});

test('an older box never sees files on an added server; they play straight from the TV', function () {
    // The box's cached API is 2 and it still says 2 when asked.
    var t = load({ creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], api: 2 });
    assert.strictEqual(t.TS.playUrl('a.mkv', t.SMB.serverById('x1')), null);
});

test('an updated box is noticed at launch, so added servers start going through it', function () {
    var t = load({ creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], cachedApi: 2, api: 3 });
    assert.ok(t.TS.playUrl('a.mkv', t.SMB.serverById('x1')));
});

test('smart routing plays an added server\'s file from that server, and remembers it apart', function () {
    var probed = [];
    var t = load({
        creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], api: 3,
        probe: function (u) { probed.push(u); return { direct: true, reason: 'remux only' }; }
    });
    var uri = t.TS.playUrl('Movies/a.mkv', t.SMB.serverById('x1'));
    var r = t.resolve(uri);
    assert.strictEqual(r.url, STREAM + 'Movies%2Fa.mkv&srv=x1');
    assert.deepStrictEqual(plain(r.route), { fallback: uri });
    assert.deepStrictEqual(plain(t.connected), ['x1'], 'the service is connected to that server, not the first');
    assert.ok(/probe\?path=Movies%2Fa\.mkv&host=192\.168\.1\.5&share=Films&token=tok$/.test(probed[0]), probed[0]);

    // The same path on the first server is a different file.
    t.TS.markDirectFailed(uri);
    var first = t.TS.playUrl('Movies/a.mkv', null);
    assert.strictEqual(t.resolve(first).url, STREAM + 'Movies%2Fa.mkv');
    assert.strictEqual(t.resolve(uri).url, uri, 'the added server\'s file now goes through the box');
});

test('a stream opened from Recents connects the service to its server first', function () {
    var t = load({ creds: NAS, extra: [Object.assign({ id: 'x1' }, OTHER)], paired: false });
    var u = STREAM + 'a.mkv&srv=x1';
    assert.strictEqual(t.resolve(u).url, u);
    assert.deepStrictEqual(plain(t.connected), ['x1']);
    t.resolve(u);
    assert.deepStrictEqual(plain(t.connected), ['x1'], 'an existing connection is reused');
});

test('parentPaths: the way back up from a folder opened straight from Favorites (issue #140)', function () {
    var SMB = load({ creds: NAS, paired: false }).SMB;
    assert.deepStrictEqual(plain(SMB.parentPaths('')), []);
    assert.deepStrictEqual(plain(SMB.parentPaths('/Shows')), ['']);
    assert.deepStrictEqual(plain(SMB.parentPaths('/Shows/Foo/Season 1')), ['', '/Shows', '/Shows/Foo']);
});

/* ── "Add another share from this server" (issue #213) ─────────────── */

var SHARES = [{ name: 'Media', remark: '' }, { name: 'Films', remark: 'Movies' }, { name: 'Music', remark: '' }];

test('another share from a saved server is added with that server\'s address and login', function () {
    var t = load({ creds: NAS, paired: false, shares: SHARES });
    var p = t.addShare();
    assert.deepStrictEqual(plain(t.shareRequests[0]),
        { host: 'nas', user: 'tv', pass: 'pw', domain: '', port: 445, anonymous: false });
    assert.deepStrictEqual(plain(p.items.map(function (i) { return i.code; })), ['Films', 'Music'],
        'the share already saved is not offered again');
    p.cb('Films');
    assert.strictEqual(t.first().share, 'Media', 'the server it started from is left alone');
    var extra = t.extra();
    assert.strictEqual(extra.length, 1);
    assert.deepStrictEqual(
        plain([extra[0].host, extra[0].port, extra[0].share, extra[0].user, extra[0].pass]),
        ['nas', 445, 'Films', 'tv', 'pw']);
    assert.ok(t.toasts.indexOf(I18n.t('smb.saved')) >= 0);
    assert.ok(t.shown('smb-add-share'), 'the new share is saved, so a third can follow');

    var again = t.addShare();
    assert.deepStrictEqual(plain(again.items.map(function (i) { return i.code; })), ['Music']);
});

test('with every share already added, the form goes back to the server it started from', function () {
    var t = load({ creds: NAS, paired: false, shares: [{ name: 'MEDIA', remark: '' }] });
    assert.strictEqual(t.addShare(), null);
    assert.ok(t.toasts.indexOf(I18n.t('smb.allSharesAdded')) >= 0);
    assert.strictEqual(t.field('share'), 'Media');
    assert.strictEqual(t.extra().length, 0);
    assert.ok(t.shown('smb-add-share'));
});

test('a server that will not list its shares leaves the login filled in for the name to be typed', function () {
    var t = load({ creds: NAS, paired: false });
    assert.strictEqual(t.addShare(), null);
    assert.ok(t.toasts.indexOf(I18n.t('smb.sharesFailed', 'access denied')) >= 0);
    assert.deepStrictEqual([t.field('host'), t.field('share'), t.field('user'), t.field('pass')], ['nas', '', 'tv', 'pw']);
    assert.ok(!t.shown('smb-add-share'), 'nothing is saved yet');
    t.type({ share: 'Films' });
    t.save();
    assert.strictEqual(t.first().share, 'Media');
    assert.strictEqual(t.extra()[0].share, 'Films');
});

test('"Add another share" is only offered for a server that is saved', function () {
    var t = load({ paired: false });
    assert.ok(!t.shown('smb-add-share'));
    t.type({ host: 'nas', share: 'Media' });
    t.save();
    assert.ok(t.shown('smb-add-share'));
});

test('a played URL names its file on a share whichever way it is played (issue #217)', function () {
    var t = load({ creds: NAS, extra: [{ id: 'k3x9', host: '192.168.1.5', port: 445, share: 'Films', user: 'tv', pass: 'pw2' }], api: 3 });
    var ref = { srv: 'k3x9', path: '/Series/a b.mkv' };
    assert.deepStrictEqual(plain(t.SMB.historyRef(STREAM + '%2FSeries%2Fa%20b.mkv&srv=k3x9')), ref);
    assert.deepStrictEqual(plain(t.SMB.historyRef(STREAM + '%2Fa.mkv')), { srv: '', path: '/a.mkv' });
    // Through the transcode server: the first share is named by nothing, an added one by host and share.
    assert.deepStrictEqual(plain(t.SMB.historyRef(t.SMB.historyKey('', '/a.mkv'))), { srv: '', path: '/a.mkv' });
    var viaBox = t.SMB.historyKey('k3x9', '/Series/a b.mkv');
    assert.strictEqual(viaBox.indexOf(BOX + '/play?'), 0);
    assert.deepStrictEqual(plain(t.SMB.historyRef(viaBox)), ref);
    // Not on a saved share: a share since removed, WebDAV through the box, anything else.
    assert.strictEqual(t.SMB.historyRef(BOX + '/play?path=%2Fa.mkv&host=gone&share=Old&token=tok'), null);
    assert.strictEqual(t.SMB.historyRef(BOX + '/play?dav=d1&path=%2Fa.mkv&token=tok'), null);
    assert.strictEqual(t.SMB.historyRef('usb:/Films/a.mkv'), null);
    assert.strictEqual(t.SMB.historyRef('http://example.com/a.mkv?path=%2Fa.mkv'), null);
});

test('the history below a share folder is found by path, on that server only, however it was played', function () {
    var held = {};
    [STREAM + '%2FSeries%2FS01%2Fe01.mkv', STREAM + '%2FSeries%2Fe02.mkv', BOX + '/play?path=%2FSeries%2Fe03.mkv&token=tok',
     STREAM + '%2FSeries%20old%2Fe01.mkv', STREAM + '%2FSeries%2Fe01.mkv&srv=k3x9', 'usb:/Series/e01.mkv'
    ].forEach(function (k) { held[k] = { w: 1 }; });
    held[STREAM + '%2FSeries%2Fcleared.mkv'] = { x: 2 };   // forgotten before: nothing left to forget
    var t = load({ creds: NAS, extra: [{ id: 'k3x9', host: '192.168.1.5', port: 445, share: 'Films', user: 'tv', pass: 'pw2' }],
                   api: 3, history: { entries: function () { return held; } } });
    assert.deepStrictEqual(plain(t.SMB.historyUnder('/Series')), Object.keys(held).slice(0, 3));
    assert.deepStrictEqual(plain(t.SMB.historyUnder('/Nothing')), []);
});

/* ── Settings → Manage files on shares: a rename keeps the history ───── */

function memStore() {
    var m = {};
    return { getItem: function (k) { return k in m ? m[k] : null; }, setItem: function (k, v) { m[k] = String(v); } };
}

test('a renamed file keeps its watched mark and position', function () {
    var h = require('../../tizen-app/js/watch-history.js').create(memStore());
    var t = load({ creds: NAS, paired: false, history: h });
    var a = t.SMB.streamUrl('/Seriale/a.mkv', ''), b = t.SMB.streamUrl('/Seriale/b.mkv', '');
    h.markWatched(a);
    assert.strictEqual(t.SMB.moveHistory('', '/Seriale/a.mkv', '/Seriale/b.mkv', false), 1);
    assert.ok(h.isWatched(b) && !h.isWatched(a));
});

test('a renamed folder takes the history of everything in it, and nothing beside it', function () {
    var h = require('../../tizen-app/js/watch-history.js').create(memStore());
    var t = load({ creds: NAS, paired: false, history: h });
    function u(p) { return t.SMB.streamUrl(p, ''); }
    h.markWatched(u('/S1/e1.mkv'));
    h.saveResumePos(u('/S1/sub/e2.mkv'), 600000, 2400000);
    h.markWatched(u('/S10/e1.mkv'));          // starts with "/S1" but is another folder
    assert.strictEqual(t.SMB.moveHistory('', '/S1', '/Sezon 1', true), 2);
    assert.ok(h.isWatched(u('/Sezon 1/e1.mkv')));
    assert.strictEqual(h.resumePosFor(u('/Sezon 1/sub/e2.mkv')), 600000);
    assert.ok(h.isWatched(u('/S10/e1.mkv')));
    assert.ok(!h.isWatched(u('/S1/e1.mkv')));
});

/* ── a delete takes the history along: nothing stays to open ───────────── */

test('a deleted file loses its watched mark and position', function () {
    var h = require('../../tizen-app/js/watch-history.js').create(memStore());
    var t = load({ creds: NAS, paired: false, history: h });
    var a = t.SMB.streamUrl('/Seriale/a.mkv', ''), b = t.SMB.streamUrl('/Seriale/a.mkv.bak.mkv', '');
    h.markWatched(a);
    h.saveResumePos(a, 600000, 2400000);
    h.markWatched(b);
    assert.strictEqual(t.SMB.forgetHistory('', '/Seriale/a.mkv', false), 1);
    assert.ok(!h.isWatched(a));
    assert.ok(!h.resumePosFor(a));
    assert.ok(h.isWatched(b));
    assert.strictEqual(t.SMB.forgetHistory('', '/Seriale/a.mkv', false), 0);   // nothing left
});

test('a deleted folder takes the history of everything in it, and nothing beside it', function () {
    var h = require('../../tizen-app/js/watch-history.js').create(memStore());
    var t = load({ creds: NAS, paired: false, history: h });
    function u(p) { return t.SMB.streamUrl(p, ''); }
    h.markWatched(u('/S1/e1.mkv'));
    h.saveResumePos(u('/S1/sub/e2.mkv'), 600000, 2400000);
    h.markWatched(u('/S10/e1.mkv'));
    assert.strictEqual(t.SMB.forgetHistory('', '/S1', true), 2);
    assert.ok(!h.isWatched(u('/S1/e1.mkv')));
    assert.ok(!h.resumePosFor(u('/S1/sub/e2.mkv')));
    assert.ok(h.isWatched(u('/S10/e1.mkv')));
});

test('refAt: the file itself, or a file below the folder, on that server only', function () {
    var t = load({ creds: NAS, paired: false });
    var ref = { srv: '', path: '/S1/sub/e2.mkv' };
    assert.strictEqual(t.SMB.refAt(ref, '', '/S1/sub/e2.mkv', false), true);
    assert.strictEqual(t.SMB.refAt(ref, '', '/S1', true), true);
    assert.strictEqual(t.SMB.refAt(ref, '', '/S1/', true), true);
    assert.strictEqual(t.SMB.refAt(ref, '', '/S1', false), false);
    assert.strictEqual(t.SMB.refAt({ srv: '', path: '/S10/e1.mkv' }, '', '/S1', true), false);
    assert.strictEqual(t.SMB.refAt(ref, 'k3x9', '/S1', true), false);
    assert.strictEqual(t.SMB.refAt(null, '', '/S1', true), false);
});
