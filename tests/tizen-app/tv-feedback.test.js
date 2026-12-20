/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226, what a real TV and a Serviio server showed after 1.47.0:
 * the picture size a DLNA server lists, covers for its films, titles
 * without ".mp4", no ".." row, folder counts, a drawn subtitle mark,
 * short audio names, "2:12 h left" and home tiles that stay on one line. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');

var APP = path.join(__dirname, '../../tizen-app');
function read(f) { return fs.readFileSync(path.join(APP, f), 'utf8'); }
function json(name) { return JSON.parse(read('i18n/' + name)); }
var OsdFormat = require(path.join(APP, 'js/osd-format.js'));
var FileTypes = require(path.join(APP, 'js/filetypes.js'));
var HTML = read('index.html'), CSS = read('css/style.css'), APPJS = read('js/app.js');

/* ── the service ─────────────────────────────────────────────────────── */
function parseDidl(didl) {
    var sandbox = {
        module: { exports: {} }, Buffer: Buffer, console: console,
        setTimeout: setTimeout, clearTimeout: clearTimeout, process: { on: function () {} },
        require: function (name) {
            if (name === 'http') return { createServer: function () { return { listen: function () {} }; } };
            return require(name);
        }
    };
    vm.runInNewContext(read('service/service.js') + '\nmodule.exports = { parseDidl: parseDidl };', sandbox);
    return JSON.parse(JSON.stringify(sandbox.module.exports.parseDidl(didl)));
}
function item(resAttrs) {
    return '<DIDL-Lite><item id="1"><dc:title>Film (2016).mp4</dc:title><upnp:class>object.item.videoItem</upnp:class>' +
           '<upnp:albumArtURI>http://s:8895/cover/1.jpg</upnp:albumArtURI>' +
           '<res ' + resAttrs + ' protocolInfo="http-get:*:video/mp4:DLNA.ORG_PN=HEVC_MP4">http://s:8895/resource/1/MEDIA_ITEM</res>' +
           '</item></DIDL-Lite>';
}

test('the picture size a server lists with a file comes through', function () {
    var e = parseDidl(item('bitrate="1623875" duration="2:52:35.000" resolution="3840x2160" size="16817364957"'))[0];
    assert.strictEqual(e.width, 3840);
    assert.strictEqual(e.height, 2160);
    assert.strictEqual(e.duration, 10355);
    assert.strictEqual(e.art, 'http://s:8895/cover/1.jpg');
});

test('a file without one, or with one that is not a size, has none', function () {
    assert.strictEqual('width' in parseDidl(item('duration="0:10:00"'))[0], false);
    assert.strictEqual('width' in parseDidl(item('resolution="unknown"'))[0], false);
});

/* ── the list ────────────────────────────────────────────────────────── */
/* dlna.js showing one folder of a pinned server. */
function folder(entries) {
    var rows = [], handlers = [];
    function el() {
        var e = { dataset: {}, handlers: {}, classList: { add: function () {} },
                  addEventListener: function (ev, fn) { e.handlers[ev] = fn; } };
        return e;
    }
    var list = el();
    list.appendChild = function (li) { rows.push(li); };
    Object.defineProperty(list, 'innerHTML', { set: function (v) { if (v === '') rows.length = 0; } });
    function XHR() {}
    XHR.prototype.open = function () {};
    XHR.prototype.setRequestHeader = function () {};
    XHR.prototype.send = function () { this.responseText = JSON.stringify({ ok: true, entries: entries }); this.onload(); };
    var played = [];
    var sandbox = {
        module: { exports: {} }, XMLHttpRequest: XHR, I18n: I18n, OsdFormat: OsdFormat, FileTypes: FileTypes,
        SMB: { getBase: function () { return 'http://svc'; }, ensureService: function (cb) { cb(null); } },
        Settings: { get: function () { return 'all'; } },
        Favorites: { find: function () { return null; } },
        UI: { showView: function () {}, focusInList: function () {}, toast: function () {} },
        Remote: { KEY: { BACK: 10009 }, push: function (fn) { handlers.unshift(fn); return fn; }, pop: function () {} },
        document: { createElement: function () { return el(); },
                    getElementById: function (id) { return id === 'browse-list' ? list : el(); } },
        window: { VlcApp: { play: function (kind, playlist, idx) { played.push(playlist[idx]); } } }
    };
    vm.createContext(sandbox);
    vm.runInContext(read('js/dlna.js') + '\nvar D_ = DLNA;', sandbox);
    sandbox.D_.openFolder({ kind: 'dlna', srv: 'uuid:s', srvName: 'Serviio', control: 'http://s/ctl', path: 'F1', name: 'Films' },
                          function () {}, [{ id: '0', title: 'Serviio' }]);
    return { D: sandbox.D_, rows: rows, played: played,
             text: function () { return rows.map(function (r) { return r.innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }); } };
}
var FILMS = [
    { id: 'd1', title: 'Doku', isDir: true, count: 12 },
    { id: 'd2', title: 'One', isDir: true, count: 1 },
    { id: 'd3', title: 'Uncounted', isDir: true, count: 0 },
    { id: 'm1', title: 'Arrival (2016).mp4', isDir: false, kind: 'video', url: 'http://s/1', duration: 6960,
      width: 3840, height: 1600, art: 'http://s/cover/1.jpg',
      subs: [{ url: 'http://s/1.srt', ext: 'srt' }, { url: 'http://s/1b.srt', ext: 'srt' }] },
    { id: 'm2', title: 'Old film', isDir: false, kind: 'video', url: 'http://s/2', duration: 5400, width: 720, height: 576,
      subs: [{ url: 'http://s/2.srt', ext: 'srt' }] }
];

test('no ".." row: the first row is the first entry, even below the top folder', function () {
    var t = folder(FILMS);
    assert.strictEqual(t.rows.length, FILMS.length);
    assert.ok(t.text().every(function (r) { return r.indexOf('..') < 0; }));
    assert.match(t.text()[0], /Doku/);
});

test('a folder says how many entries it has, when the server counted them', function () {
    var t = folder(FILMS).text();
    assert.strictEqual(t[0], '📁 Doku ♥ 12 items');
    assert.strictEqual(t[1], '📁 One ♥ 1 item');
    assert.strictEqual(t[2], '📁 Uncounted ♥');
});

test('a film row: the title without its ending, 4K, the captions drawing and the length', function () {
    var t = folder(FILMS), row = t.rows[3].innerHTML;
    assert.match(row, /<span class="name">Arrival \(2016\)<\/span>/);
    assert.match(row, /<span class="meta badge">4K<\/span><span class="meta subs"><span class="glyph" data-icon="captions"><\/span>2<\/span><span class="meta">1:56:00<\/span>$/);
    var small = t.rows[4].innerHTML;
    assert.doesNotMatch(small, /meta badge/, 'nothing below 720p');
    assert.match(small, /data-icon="captions"><\/span><\/span>/, 'one subtitle file: the drawing alone');
});

test('no list writes "CC" any more, and the drawing is one the icon set has', function () {
    ['js/dlna.js', 'js/smb.js', 'js/webdav.js', 'js/app.js'].forEach(function (f) {
        var src = read(f);
        assert.doesNotMatch(src, /CC ×/, f);
        assert.match(src, /class="meta subs"><span class="glyph" data-icon="captions">/, f);
    });
    assert.ok(require(path.join(APP, 'js/icons.js')).has('captions'));
});

test('only an ending that names a media file is taken off a title', function () {
    var D = folder([]).D;
    assert.strictEqual(D.titleOf({ title: 'Film (2016).mp4' }), 'Film (2016)');
    assert.strictEqual(D.titleOf({ title: 'Song.flac' }), 'Song');
    assert.strictEqual(D.titleOf({ title: 'Vol. 2' }), 'Vol. 2');
    assert.strictEqual(D.titleOf({ title: 'Blade Runner 2049' }), 'Blade Runner 2049');
    assert.strictEqual(D.titleOf({ title: 'Version 1.5' }), 'Version 1.5');
    assert.strictEqual(D.titleOf({ title: 'notes.txt' }), 'notes.txt');
    assert.strictEqual(D.titleOf({ title: 'Season.mkv', isDir: true }), 'Season.mkv', 'a folder keeps its name');
    assert.strictEqual(D.titleOf({ title: '.mp4' }), '.mp4');
});

test('the player gets the film\'s cover and picture size, under the shortened title', function () {
    var t = folder(FILMS);
    t.rows[3].handlers.click();
    var it = JSON.parse(JSON.stringify(t.played[0]));
    assert.strictEqual(it.title, 'Arrival (2016)');
    assert.strictEqual(it.art, 'http://s/cover/1.jpg');
    assert.strictEqual(it.width, 3840);
    assert.strictEqual(it.height, 1600);
    assert.deepStrictEqual(it.subtitles.map(function (s) { return s.name; }), ['Arrival (2016) 1.srt', 'Arrival (2016) 2.srt']);
});

test('the player\'s size badge falls back on what the list knew, and Recently Played keeps it', function () {
    assert.match(APPJS, /function describePlaying\(\)[\s\S]{0,400}!d\.video\.width && cur && cur\.width > 0/);
    assert.strictEqual(APPJS.split('= Player.describe()').length, 2, 'asked in one place');
    assert.match(APPJS, /if \(item\.width > 0 && item\.height > 0\) \{ entry\.width = item\.width; entry\.height = item\.height; \}/);
});

/* ── the player ──────────────────────────────────────────────────────── */
test('audio codecs by a short name, whichever way the TV spells them', function () {
    assert.strictEqual(OsdFormat.audioCodec('audio/mpeg'), 'AAC');
    assert.strictEqual(OsdFormat.audioCodec('audio/mpeg', true), 'MP3');
    assert.strictEqual(OsdFormat.audioCodec('AAC'), 'AAC');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-eac3'), 'E-AC-3');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-ac3'), 'AC-3');
    assert.strictEqual(OsdFormat.audioCodec('AC3'), 'AC-3');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-dts'), 'DTS');
    assert.strictEqual(OsdFormat.audioCodec('DTS-HD'), 'DTS-HD');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-true-hd'), 'TrueHD');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-flac'), 'FLAC');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-opus'), 'Opus');
    assert.strictEqual(OsdFormat.audioCodec('audio/x-something-new'), 'something-new', 'unknown: as it came, less the prefix');
    assert.strictEqual(OsdFormat.audioCodec(''), '');
});

test('channels as a layout', function () {
    assert.strictEqual(OsdFormat.channels(2), '2.0');
    assert.strictEqual(OsdFormat.channels(6), '5.1');
    assert.strictEqual(OsdFormat.channels(8), '7.1');
    assert.strictEqual(OsdFormat.channels(1), '1.0');
    assert.strictEqual(OsdFormat.channels(4), '4ch');
    assert.strictEqual(OsdFormat.channels(0), '');
});

test('the track label uses both, and osd-format.js is loaded for it', function () {
    var P = read('js/player.js');
    assert.match(P, /OsdFormat\.audioCodec\(codec, mpegAudioIsMp3\(\)\)/);
    assert.match(P, /OsdFormat\.channels\(channels\)/);
    assert.ok(HTML.indexOf('js/osd-format.js') > 0);
});

/* ── time left ───────────────────────────────────────────────────────── */
test('what is left: minutes under an hour, hours and minutes from there', function () {
    assert.deepStrictEqual(OsdFormat.left(6 * 60000), { minutes: 6 });
    assert.deepStrictEqual(OsdFormat.left(59.4 * 60000), { minutes: 59 });
    assert.deepStrictEqual(OsdFormat.left(132 * 60000), { hours: '2:12' });
    assert.deepStrictEqual(OsdFormat.left(60 * 60000), { hours: '1:00' });
    assert.deepStrictEqual(OsdFormat.left(59.6 * 60000), { hours: '1:00' });
    assert.deepStrictEqual(OsdFormat.left(5000), { minutes: 1 });
});

/* ── home ────────────────────────────────────────────────────────────── */
test('every home tile has a short label and a translated line under it', function () {
    var tiles = HTML.slice(HTML.indexOf('class="home-tiles"'), HTML.indexOf('<footer class="hint">'));
    var subs = tiles.match(/<div class="tile-sub"[^>]*>/g);
    assert.ok(subs.length >= 5);
    subs.forEach(function (s) { assert.match(s, /data-i18n="home\.\w+Sub"/, s); });
    ['en.json', 'de-DE.json', 'nl-NL.json'].forEach(function (f) {
        var d = json(f);
        ['home.favorites', 'home.servers', 'home.usb', 'home.url', 'home.recent'].forEach(function (k) {
            assert.ok(d[k].length <= 18, f + ' ' + k + ': ' + d[k]);
        });
        ['home.favoritesSub', 'home.serversSub', 'home.usbSub', 'home.urlSub', 'home.recentSub'].forEach(function (k) {
            assert.ok(d[k] && d[k].length <= 28, f + ' ' + k + ': ' + d[k]);
        });
    });
});

test('the size badge in a list is styled, also under the cursor', function () {
    assert.match(CSS, /\.browse-list \.meta\.badge \{[^}]*border: 2px solid/);
    assert.match(CSS, /\.browse-list li\.focused \.meta\.badge \{/);
});
