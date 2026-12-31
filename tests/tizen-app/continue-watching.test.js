/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226, daveman1000 on 1.49.0:
 * 1. a Continue watching card shows a globe and no picture, and the name is
 *    cut off: the picture next to the file, and two lines for the name;
 * 2. a card plays an MKV that the same file from its folder plays fine:
 *    the entry kept the URL of an earlier play (straight off the share,
 *    from before a transcode server was paired), so it is brought to the
 *    URL the file gets today, watched mark and position along;
 * 3. Recently Played shows the SMB link: it shows the share and folder;
 * 4. a way to take a file off the list: → in Recently Played, OK held on
 *    a card. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
function read(f) { return fs.readFileSync(path.join(APP, f), 'utf8'); }
var APPJS = read('js/app.js'), HTML = read('index.html'), CSS = read('css/style.css');
var WatchHistory = require(path.join(APP, 'js/watch-history.js'));
var UsbPaths = require(path.join(APP, 'js/usb-paths.js'));
var FileTypes = require(path.join(APP, 'js/filetypes.js'));

function fn(src, name) {
    var at = src.indexOf('function ' + name + '(');
    assert.ok(at > 0, name + ' exists');
    return src.slice(at, src.indexOf('\n    }\n', at) + 6);
}

function storage() {
    var s = {};
    return { getItem: function (k) { return k in s ? s[k] : null; }, setItem: function (k, v) { s[k] = String(v); } };
}

/* ── WatchHistory.move ───────────────────────────────────────────────── */
test('moving a file to another URI takes its position and watched mark along', function () {
    var t = 1000;
    var h = WatchHistory.create(storage(), function () { return t += 1000; });
    h.saveResumePos('old', 20 * 60000, 40 * 60000);
    h.markWatched('seen-old');
    assert.strictEqual(h.move('old', 'new'), true);
    assert.strictEqual(h.resumePosFor('old'), 0);
    assert.strictEqual(h.resumePosFor('new'), 20 * 60000);
    h.move('seen-old', 'seen-new');
    assert.ok(h.isWatched('seen-new') && !h.isWatched('seen-old'));
    assert.strictEqual(h.move('nothing', 'x'), false);
    assert.strictEqual(h.move('new', 'new'), false);
});

test('a newer position already under the new URI is kept', function () {
    var t = 1000;
    var h = WatchHistory.create(storage(), function () { return t += 1000; });
    h.saveResumePos('old', 5 * 60000, 40 * 60000);
    h.saveResumePos('new', 30 * 60000, 40 * 60000);
    h.move('old', 'new');
    assert.strictEqual(h.resumePosFor('new'), 30 * 60000);
    assert.strictEqual(h.resumePosFor('old'), 0);
});

/* ── the entries, run out of app.js ──────────────────────────────────── */
var BOX = 'http://192.168.1.5:8200';
var SERVERS = { '': { host: 'nas', share: 'Media' }, b: { host: 'pi', share: 'TV' } };
function load(opts) {
    opts = opts || {};
    var store = storage();
    var moved = [];
    var smbStream = function (p, srv) { return 'http://127.0.0.1:8127/smb/stream?path=' + encodeURIComponent(p) + (srv ? '&srv=' + srv : ''); };
    var SMB = {
        historyRef: function (u) {
            var m = /\/smb\/stream\?path=([^&]*)(?:&srv=([^&]*))?/.exec(u);
            if (m) return { srv: m[2] || '', path: decodeURIComponent(m[1]) };
            if (u.indexOf(BOX + '/play?') !== 0) return null;
            var p = /[?&]path=([^&]*)/.exec(u);
            return p ? { srv: '', path: decodeURIComponent(p[1]) } : null;
        },
        historyKey: function (srv, p) {
            return opts.paired ? BOX + '/play?path=' + encodeURIComponent(p) + '&token=t2' : smbStream(p, srv);
        },
        findServer: function (host, share) {
            for (var k in SERVERS) if (SERVERS[k].host === host && SERVERS[k].share === share) return k;
            return null;
        },
        serverById: function (id) { return SERVERS[id] || null; }
    };
    var sandbox = {
        localStorage: store, SMB: SMB, UsbPaths: UsbPaths, FileTypes: FileTypes,
        WatchHistory: { move: function (a, b) { moved.push([a, b]); return true; } },
        Settings: { get: function () { return true; } }, Debug: { browse: function () {} },
        out: null
    };
    var src = 'var RECENT_KEY = "vlctv_recent_v1";\n' +
              ['getRecent', 'setRecent', 'removeRecent', 'shareRefOfOld', 'refreshRecent', 'recentWhere', 'continueIcon']
                  .map(function (n) { return fn(APPJS, n); }).join('\n') +
              '\nout = { getRecent: getRecent, setRecent: setRecent, removeRecent: removeRecent, refreshRecent: refreshRecent,' +
              ' recentWhere: recentWhere, continueIcon: continueIcon };';
    vm.runInNewContext(src, sandbox);
    sandbox.out.moved = moved;
    return sandbox.out;
}

test('an entry that played straight off the share plays through the paired server now, under one entry', function () {
    var r = load({ paired: true });
    var direct = 'http://127.0.0.1:8127/smb/stream?path=%2FTV%2FSVU%2FS28E01.mkv';
    var viaBox = BOX + '/play?path=%2FTV%2FSVU%2FS28E01.mkv&token=t2';
    r.setRecent([{ uri: viaBox, title: 'S28E01.mkv' }, { uri: direct, title: 'S28E01.mkv' },
                 { uri: 'https://example.com/live.m3u8', title: 'Live' }]);
    r.refreshRecent();
    var list = r.getRecent();
    assert.deepStrictEqual(Array.from(list.map(function (e) { return e.uri; })), [viaBox, 'https://example.com/live.m3u8']);
    assert.deepStrictEqual(Array.from(r.moved[0]), [direct, viaBox]);
});

test('a server URL with an old token or another address of the box is brought up to date too', function () {
    var r = load({ paired: true });
    r.setRecent([{ uri: BOX + '/play?path=%2Fa.mkv&token=t1', title: 'a.mkv' },
                 { uri: 'http://10.0.0.9:8200/play?path=%2Fb.mkv&host=pi&share=TV&token=old', title: 'b.mkv' },
                 { uri: 'http://10.0.0.9:8200/play?src=abc', title: 'usb.mkv' }]);
    r.refreshRecent();
    var uris = r.getRecent().map(function (e) { return e.uri; });
    assert.strictEqual(uris[0], BOX + '/play?path=%2Fa.mkv&token=t2');
    assert.strictEqual(uris[1], BOX + '/play?path=%2Fb.mkv&token=t2');
    assert.strictEqual(uris[2], 'http://10.0.0.9:8200/play?src=abc', 'a USB relay URL is left alone');
});

test('nothing is written when every entry is already as it would be today', function () {
    var r = load({ paired: false });
    var direct = 'http://127.0.0.1:8127/smb/stream?path=%2Fa.mkv';
    r.setRecent([{ uri: direct, title: 'a.mkv' }]);
    r.refreshRecent();
    assert.strictEqual(r.moved.length, 0);
});

test('Recently Played says where a file is, not its URL', function () {
    var r = load();
    assert.strictEqual(r.recentWhere('http://127.0.0.1:8127/smb/stream?path=%2FTV%2FSVU%2FS28E01.mkv'), '\\\\nas\\Media\\TV\\SVU');
    assert.strictEqual(r.recentWhere('http://127.0.0.1:8127/smb/stream?path=%2Fa.mkv&srv=b'), '\\\\pi\\TV');
    assert.strictEqual(r.recentWhere(BOX + '/play?path=%2FFilms%2Fx.mkv&token=secret'), '\\\\nas\\Media\\Films');
    assert.strictEqual(r.recentWhere('/opt/media/USBDriveA1/Shows/a.mkv'), 'USB/Shows');
    assert.strictEqual(r.recentWhere('https://cdn.example.com/hls/live/index.m3u8?token=x'), 'cdn.example.com/hls/live');
    assert.ok(!/token/.test(r.recentWhere(BOX + '/play?path=%2Fx.mkv&token=secret')));
});

test('a card\'s icon goes by the file name: a share film is a film, not a stream', function () {
    var r = load();
    assert.strictEqual(r.continueIcon({ uri: BOX + '/play?path=%2Fa.mkv&token=t', title: 'Law and Order SVU - S28E01.mkv' }), 'film');
    assert.strictEqual(r.continueIcon({ uri: 'http://127.0.0.1:8127/smb/stream?path=%2Fs.flac', title: 's.flac' }), 'music');
    assert.strictEqual(r.continueIcon({ uri: 'https://example.com/live', title: 'Live TV' }), 'globe');
});

test('a card shows the name without the ending of a media file', function () {
    var sandbox = { FileTypes: FileTypes, out: null };
    vm.runInNewContext(fn(APPJS, 'cardTitle') + '\nout = cardTitle;', sandbox);
    assert.strictEqual(sandbox.out('Law and Order SVU - S28E01 - Pilot.mkv'), 'Law and Order SVU - S28E01 - Pilot');
    assert.strictEqual(sandbox.out('Live TV'), 'Live TV');
    assert.strictEqual(sandbox.out('Version 1.5'), 'Version 1.5');
    assert.ok(/escapeHtml\(cardTitle\(c\.item\.title\)\)/.test(APPJS));
});

test('removing an entry takes it off Recently Played, and so off Continue watching', function () {
    var r = load();
    r.setRecent([{ uri: 'a', title: 'A' }, { uri: 'b', title: 'B' }]);
    r.removeRecent('a');
    assert.deepStrictEqual(Array.from(r.getRecent().map(function (e) { return e.uri; })), ['b']);
});

/* ── on screen ───────────────────────────────────────────────────────── */
test('a film\'s own picture goes into the list it plays from, on SMB, WebDAV and USB', function () {
    [read('js/smb.js'), read('js/webdav.js'), APPJS].forEach(function (src) {
        assert.ok(/MediaMeta\.artUri\(meta\.of\(e\.name\), locate\)/.test(src));
    });
    global.FileTypes = FileTypes;
    var MediaMeta = require(path.join(APP, 'js/media-meta.js'));
    var found = MediaMeta.pair(['S28E01.mkv', 'S28E01.jpg', 'S28E02.mkv'])['S28E01.mkv'];
    assert.strictEqual(MediaMeta.artUri(found, function (n) { return { uri: 'u/' + n }; }), 'u/S28E01.jpg');
    assert.strictEqual(MediaMeta.artUri(null, function () { return null; }), null);
});

test('a card picture off a share that does not load at first gets the share connected and one more try', function () {
    var draw = fn(APPJS, 'renderContinue');
    assert.ok(/SMB\.ensureConnected\(srv,/.test(draw));
    assert.ok(/tried = true/.test(draw));
});

test('the name on a card has two lines', function () {
    var rule = CSS.slice(CSS.indexOf('.continue-name {'));
    rule = rule.slice(0, rule.indexOf('}'));
    assert.ok(/-webkit-line-clamp: 2/.test(rule));
    assert.ok(/white-space: normal/.test(rule));
});

test('→ on a row of Recently Played takes it off; the hint says so', function () {
    assert.ok(/li\.dataset\.recent = '1'/.test(APPJS));
    assert.ok(/removeRecentRow\(\) \|\| toggleSavedChannel\(\)/.test(APPJS));
    assert.ok(/id="hint-remove"/.test(HTML));
    assert.ok(/escapeHtml\(recentWhere\(entry\.uri\)\)/.test(APPJS));
});

test('a pinned folder on a drive is shown the same way: USB and its path, not the mount', function () {
    var where = vm.runInNewContext(fn(APPJS, 'favoriteWhere') + '\nfavoriteWhere;', { UsbPaths: UsbPaths });
    assert.strictEqual(where({ kind: 'usb', path: '/opt/media/USBDriveA1/Series/Show' }), 'USB/Series/Show');
    assert.strictEqual(where({ kind: 'usb', path: 'removable_sda1/Series/Show' }), 'USB/Series/Show');
    assert.strictEqual(where({ kind: 'usb', path: '/opt/media/USBDriveB1' }), 'USB');
    // Anything that is not on a drive stays as it is.
    assert.strictEqual(where({ kind: 'usb', path: '/home/owner/content/Videos' }), '/home/owner/content/Videos');
});

test('OK held on a card opens Play / Remove; a short press plays on release; repeats do not pick', function () {
    assert.ok(/if \(!pickerOpen && focusedCard\(\)\) \{ holdCard\(focusedCard\(\)\); return true; \}/.test(APPJS));
    assert.ok(/window\.addEventListener\('keyup'/.test(APPJS));
    assert.ok(/HOLD_MS = 700/.test(APPJS));
    assert.ok(/Remote\.push\(swallowHeldOk\)/.test(APPJS));
    assert.ok(/id="hint-hold"/.test(HTML));
});

test('the new texts are there in English, German and Dutch', function () {
    ['en', 'de-DE', 'nl-NL'].forEach(function (l) {
        var j = JSON.parse(read('i18n/' + l + '.json'));
        ['hint.holdOk', 'hint.removeRecent', 'continue.play', 'continue.remove'].forEach(function (k) { assert.ok(j[k], l + ' ' + k); });
        assert.ok(/\{0\}/.test(j['recent.removed']), l);
    });
});

/* ── Issue #226, SteffenM-DE on 1.64.0: a film deleted on a DLNA server
 *    stays in Continue watching, and a network buffer to try. ─────────── */
function loadDropGone(env) {
    var sandbox = {
        DLNA: env.DLNA, Debug: { browse: function () {} },
        state: { view: env.view || 'home' },
        removed: [], drawn: 0, focused: [],
        focusedCard: function () { return env.at || null; },
        UI: { refreshFocusables: function () {}, focusOn: function (el) { sandbox.focused.push(el); } },
        document: {
            querySelectorAll: function () { return env.cards || []; },
            querySelector: function () { return env.tile || null; }
        }
    };
    sandbox.removeRecent = function (u) { sandbox.removed.push(u); };
    sandbox.renderContinue = function () { sandbox.drawn++; };
    var at = APPJS.indexOf('var GONE_ASK_MS');
    assert.ok(at > 0);
    vm.runInNewContext(APPJS.slice(at, APPJS.indexOf('function renderContinue()', at)), sandbox);
    return sandbox;
}
function card(uri) { return { dataset: { uri: uri } }; }

test('a card whose DLNA server says the film is gone comes off the list; one it still has stays', function () {
    var asked = [];
    var s = loadDropGone({ DLNA: {
        isServerUrl: function () { return false; },
        gone: function (u, cb) { asked.push(u); cb(u === 'http://nas/gone.mkv'); }
    } });
    s.dropGoneDlna([
        { item: { uri: 'http://nas/gone.mkv', from: 'dlna' } },
        { item: { uri: 'http://nas/there.mkv', from: 'dlna' } },
        { item: { uri: 'https://example.com/live.m3u8' } },
        { item: { uri: 'file:///opt/media/USBDriveA1/Film.mkv' } }
    ]);
    assert.deepStrictEqual(asked, ['http://nas/gone.mkv', 'http://nas/there.mkv']);
    assert.deepStrictEqual(s.removed, ['http://nas/gone.mkv']);
    assert.strictEqual(s.drawn, 1);
});

test('an entry from before the mark is asked about when its address is a known media server', function () {
    var asked = [];
    var s = loadDropGone({ DLNA: {
        isServerUrl: function (u) { return u.indexOf('http://nas/') === 0; },
        gone: function (u, cb) { asked.push(u); cb(false); }
    } });
    s.dropGoneDlna([{ item: { uri: 'http://nas/old.mkv' } }, { item: { uri: 'http://elsewhere/x.mkv' } }]);
    assert.deepStrictEqual(asked, ['http://nas/old.mkv']);
    assert.deepStrictEqual(s.removed, []);
});

test('a server is asked about a film once in five minutes, however often the home screen is drawn', function () {
    var n = 0;
    var s = loadDropGone({ DLNA: { gone: function (u, cb) { n++; cb(false); } } });
    var items = [{ item: { uri: 'http://nas/a.mkv', from: 'dlna' } }];
    s.dropGoneDlna(items); s.dropGoneDlna(items); s.dropGoneDlna(items);
    assert.strictEqual(n, 1);
    assert.strictEqual(vm.runInNewContext('GONE_ASK_MS', s), 300000);
});

test('the cursor stays on its card; from the card that went it goes to the first one left', function () {
    var a = card('http://nas/a.mkv'), b = card('http://nas/b.mkv');
    function run(at, cards) {
        var s = loadDropGone({ at: at, cards: cards, DLNA: { gone: function (u, cb) { cb(true); } } });
        s.dropGoneDlna([{ item: { uri: 'http://nas/gone.mkv', from: 'dlna' } }]);
        return s.focused;
    }
    assert.deepStrictEqual(run(b, [a, b]), [b]);
    assert.deepStrictEqual(run(card('http://nas/gone.mkv'), [a, b]), [a]);
    assert.deepStrictEqual(run(null, [a, b]), []);
});

test('a film found gone while another screen is up is taken off without drawing the home screen', function () {
    var s = loadDropGone({ view: 'player', DLNA: { gone: function (u, cb) { cb(true); } } });
    s.dropGoneDlna([{ item: { uri: 'http://nas/gone.mkv', from: 'dlna' } }]);
    assert.deepStrictEqual(s.removed, ['http://nas/gone.mkv']);
    assert.strictEqual(s.drawn, 0);
});

test('Recently Played keeps where a DLNA film came from, and plays it with that', function () {
    assert.ok(/if \(item\.from === 'dlna'\) entry\.from = 'dlna';/.test(fn(APPJS, 'pushRecent')));
    assert.ok(/from: item\.from/.test(fn(APPJS, 'recentPlaylist')));
    assert.ok(/dropGoneDlna\(items\);/.test(fn(APPJS, 'renderContinue')));
});

/* ── The network buffer ──────────────────────────────────────────────── */
function loadBuffer(seconds, refuse) {
    var PLAYER = read('js/player.js');
    var calls = [], notes = [];
    var sandbox = {
        Settings: { get: function (k) { return k === 'networkBuffer' ? seconds : undefined; } },
        Debug: { player: function (m) { notes.push(m); } },
        av: function () {
            return { setBufferingParam: function (a, b, c) {
                if (refuse) throw new Error('NotSupportedError');
                calls.push([a, b, c]);
            } };
        }
    };
    vm.runInNewContext(fn(PLAYER, 'avSetNetworkBuffer'), sandbox);
    return { set: sandbox.avSetNetworkBuffer, calls: calls, notes: notes };
}

test('with a network buffer chosen, AVPlay is told for the start and for after a stall, in seconds', function () {
    var b = loadBuffer(20);
    b.set('http://127.0.0.1:8127/smb/stream?path=Film.mkv');
    assert.deepStrictEqual(b.calls, [
        ['PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 20],
        ['PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 20]
    ]);
    assert.strictEqual(b.notes.length, 2);
});

test('TV default says nothing to AVPlay, and a USB file never gets a network buffer', function () {
    var off = loadBuffer(0);
    off.set('http://nas/film.mkv');
    assert.deepStrictEqual(off.calls, []);
    var usb = loadBuffer(20);
    usb.set('/opt/media/USBDriveA1/Film.mkv');
    assert.deepStrictEqual(usb.calls, []);
    assert.strictEqual(loadBuffer(undefined).set('http://nas/film.mkv'), undefined);
});

test('a TV that refuses the buffer plays on, and the debug log says so', function () {
    var b = loadBuffer(10, true);
    b.set('https://example.com/film.mp4');
    assert.deepStrictEqual(b.calls, []);
    assert.ok(/refused: NotSupportedError/.test(b.notes[0]));
});

test('the buffer is set between open and prepare, and the setting is off on a fresh install', function () {
    var PLAYER = read('js/player.js');
    var open = PLAYER.indexOf('av().open(path)'), set = PLAYER.indexOf('avSetNetworkBuffer(path);'), prep = PLAYER.indexOf('av().prepareAsync(');
    assert.ok(open > 0 && open < set && set < prep);
    assert.ok(/networkBuffer:\s+0,/.test(read('js/settings.js')));
    assert.ok(HTML.indexOf('data-action="setting-network-buffer"') > 0);
});
