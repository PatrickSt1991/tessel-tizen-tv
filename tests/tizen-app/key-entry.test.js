/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: a TMDB key of the wrong shape is not saved, both keys can be
 * typed on a phone or PC, and a film on a media server can take TMDB's
 * picture before the server's. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var APP   = path.join(__dirname, '../../tizen-app');
var APPJS = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
var HTML  = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
var Tmdb  = require('../../tizen-app/js/tmdb.js');

function fn(src, name) {
    var at = src.indexOf('function ' + name + '(');
    assert.ok(at > 0, name + ' exists');
    return src.slice(at, src.indexOf('\n    }\n', at) + 6);
}
function json(name) { return JSON.parse(fs.readFileSync(path.join(APP, 'i18n', name), 'utf8')); }

/* saveTmdbKey() as app.js has it, with a TMDB that answers `answer` to the
 * test of a key. */
function saver(saved, answer) {
    var s = { settings: { tmdbKey: saved, showMeta: true }, toasts: [], input: { value: '' }, tested: [], changed: 0, done: 0 };
    var sandbox = {
        document: { getElementById: function (id) { return id === 'tmdb-key' ? s.input : null; } },
        Settings: { get: function (k) { return s.settings[k]; }, set: function (k, v) { s.settings[k] = v; } },
        I18n: { t: function (k) { return k; } },
        UI: { toast: function (m) { s.toasts.push(m); } },
        NetworkAccess: { allows: function () { return true; } },
        Tmdb: { plausibleKey: Tmdb.plausibleKey, keyChanged: function () { s.changed++; },
                test: function (k, cb) { s.tested.push(k); cb(answer || null); } },
        tmdbKeyState: function () {}
    };
    vm.runInNewContext(fn(APPJS, 'saveTmdbKey') + '\nthis.save = saveTmdbKey;', sandbox);
    s.save = function (k) { sandbox.save(k, function () { s.done++; }); };
    return s;
}
var GOOD = '0123456789abcdef0123456789abcdef';

test('a key of the wrong shape is not saved: the one that works stays', function () {
    var s = saver(GOOD);
    s.save('0123456789abcdef-123456789abcdef');
    assert.strictEqual(s.settings.tmdbKey, GOOD);
    assert.deepStrictEqual(s.toasts, ['tmdb.badShape']);
    assert.strictEqual(s.input.value, '0123456789abcdef-123456789abcdef', 'it stays in the field to be put right');
    assert.deepStrictEqual([s.tested.length, s.changed, s.done], [0, 0, 1]);

    var none = saver('');
    none.save('not a key');
    assert.strictEqual(none.settings.tmdbKey, '');
    var en = json('en.json'), de = json('de-DE.json');
    assert.ok(/^Not saved/.test(en['tmdb.badShape']) && /^Nicht gespeichert/.test(de['tmdb.badShape']));
});

test('a key of the right shape is saved and tried, spaces and line ends taken out', function () {
    var s = saver('');
    s.save(' 01234567 89abcdef0123456789abcdef\n');
    assert.strictEqual(s.settings.tmdbKey, GOOD);
    assert.deepStrictEqual(s.tested, [GOOD]);
    assert.deepStrictEqual(s.toasts, ['tmdb.testing', 'tmdb.works']);
    assert.deepStrictEqual([s.changed, s.done], [1, 1]);

    var refused = saver('');
    var err = new Error('HTTP 401'); err.status = 401;
    refused = saver('', err);
    refused.save(GOOD);
    assert.deepStrictEqual(refused.toasts, ['tmdb.testing', 'tmdb.refused']);

    var gone = saver(GOOD);
    gone.save('');
    assert.strictEqual(gone.settings.tmdbKey, '');
    assert.deepStrictEqual(gone.toasts, ['tmdb.removed']);
});

test('Settings says when the saved key is one TMDB refused', function () {
    var state = fn(APPJS, 'tmdbKeyState');
    assert.ok(/Tmdb\.keyRefused\(\) \? 'tmdb\.setRefused' : 'tmdb\.set'/.test(state));
    // …and after the test of a key, not only when Settings is opened.
    assert.ok(/UI\.toast\(I18n\.t\('tmdb\.refused'\)\);[\s\S]*tmdbKeyState\(\);\s*done\(\);/.test(fn(APPJS, 'saveTmdbKey')));
});

/* ── The keys from a phone or PC ────────────────────────────────────── */
function keyEntry(service) {
    var sent = [];
    function XHR() { this.headers = {}; }
    XHR.prototype.open = function (m, url) { this.method = m; this.url = url; };
    XHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
    XHR.prototype.send = function (body) {
        var x = this;
        sent.push({ method: x.method, url: x.url, body: body ? JSON.parse(body) : null });
        var out = service(x.method, x.url.replace(/^http:\/\/[^/]+/, ''), body ? JSON.parse(body) : null);
        x.status = out.status || 200;
        x.responseText = JSON.stringify(out.json || {});
        x.onload();
    };
    var sandbox = {
        module: { exports: {} }, XMLHttpRequest: XHR,
        window: { crypto: { getRandomValues: function (a) { a[0] = 4000123456; } } },
        Uint32Array: Uint32Array,
        SMB: { serviceBase: function () { return 'http://192.168.1.20:8127'; },
               ensureService: function (cb) { cb(service.down ? new Error('Network access is off') : null); } }
    };
    vm.runInNewContext(fs.readFileSync(path.join(APP, 'js/key-entry.js'), 'utf8'), sandbox);
    return { KeyEntry: sandbox.module.exports, sent: sent };
}

test('the app starts the service, opens the page with a six-digit code and its own texts', function () {
    var k = keyEntry(function () { return { json: { ok: true, url: 'http://192.168.1.20:8129/' } }; });
    var got = null;
    k.KeyEntry.open({ title: 'Titel' }, function (err, info) { got = err || info; });
    assert.strictEqual(got.url, 'http://192.168.1.20:8129/');
    assert.strictEqual(got.code, '123456');
    assert.strictEqual(k.sent[0].url, 'http://192.168.1.20:8127/keys/open', 'over the port that answers this TV alone');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(k.sent[0].body)), { code: '123456', texts: { title: 'Titel' } });
    assert.strictEqual(k.KeyEntry.withCode(got.url, got.code), 'http://192.168.1.20:8129/?c=123456');
    for (var i = 0; i < 50; i++) assert.ok(/^\d{6}$/.test(k.KeyEntry.newCode()));
});

test('a service that is off, or one from before this version, is an error to show', function () {
    var off = function () { return {}; };
    off.down = true;
    var a = keyEntry(off), errs = [];
    a.KeyEntry.open({}, function (err) { errs.push(err && err.message); });
    assert.strictEqual(a.sent.length, 0);
    var old = keyEntry(function () { return { status: 404 }; });
    old.KeyEntry.open({}, function (err) { errs.push(err && err.message); });
    assert.deepStrictEqual(errs, ['Network access is off', 'HTTP 404']);
});

test('the page\'s texts are the app\'s, in English and in German', function () {
    var en = json('en.json'), de = json('de-DE.json');
    var texts = fn(APPJS, 'keysPageTexts');
    var service = fs.readFileSync(path.join(APP, 'service/service.js'), 'utf8');
    var own = /var KEYS_TEXTS = \{([\s\S]*?)\n\};/.exec(service)[1].match(/^\s+(\w+):/gm).map(function (l) { return l.replace(/[\s:]/g, ''); });
    assert.strictEqual(own.length, 10);
    own.forEach(function (name) {
        assert.ok(new RegExp(name + ':\\s+I18n\\.t\\(\'keys\\.page\\.' + name + '\'\\)').test(texts), name);
        assert.ok(en['keys.page.' + name] && de['keys.page.' + name], name);
    });
});

test('each key has a row that opens the block under it, and the block goes when its group folds', function () {
    ['tmdb', 'osub'].forEach(function (id) {
        var save = HTML.indexOf('id="' + id + '-save"'), row = HTML.indexOf('id="' + id + '-phone"'),
            block = HTML.indexOf('id="' + id + '-phone-block"');
        assert.ok(save > 0 && row > save && block > row, id);
        assert.ok(new RegExp('<div class="support-block keys-block hidden" id="' + id + '-phone-block"></div>').test(HTML));
    });
    assert.ok(/<script src="js\/key-entry\.js"><\/script>/.test(HTML));
    var open = fn(APPJS, 'openKeysFromPhone');
    assert.ok(/block\.offsetParent === null\) \{ if \(keysBlock === block\) closeKeysFromPhone\(\);/.test(open));
    // Closing asks once more for what was sent, then takes the page down.
    assert.ok(/KeyEntry\.poll\(function \(e, r\) \{\s*KeyEntry\.close\(\);\s*if \(!e && r && r\.keys\) takeKeysFromPhone\(r\.keys\);/.test(fn(APPJS, 'closeKeysFromPhone')));
    // Closed while the service was still starting: the page does not stay up unwatched.
    assert.ok(/if \(!err && !keysBlock\) KeyEntry\.close\(\);/.test(open));
    // What is shown comes through escapeHtml: the address is the service's word.
    var draw = fn(APPJS, 'drawKeysBlock');
    assert.ok(/function emph\(t\) \{ return '<span class="pair-emph">' \+ escapeHtml\(t\)/.test(draw));
    // The key itself is not written to the debug log.
    assert.ok(!/Debug\.\w+\([^;]*\b(tmdb|osub)\s*[+)]/.test(fn(APPJS, 'takeKeysFromPhone').replace(/\(tmdb \? ' TMDB' : ''\) \+ \(osub \? ' OpenSubtitles' : ''\)/, '')));
});

/* ── Whose picture a film on a media server gets ────────────────────── */
test('a film on a media server shows the server\'s picture unless TMDB\'s is chosen', function () {
    function settings(stored) {
        var store = {};
        if (stored) store.vlctv_settings_v1 = JSON.stringify(stored);
        var sandbox = {
            module: { exports: {} },
            localStorage: { getItem: function (k) { return k in store ? store[k] : null; }, setItem: function (k, v) { store[k] = String(v); } },
            navigator: { userAgent: 'test' },
            document:  { createElement: function () { return { canPlayType: function () { return ''; } }; } }
        };
        vm.createContext(sandbox);
        vm.runInContext(fs.readFileSync(path.join(APP, 'js/settings.js'), 'utf8'), sandbox);
        return sandbox.module.exports.Settings;
    }
    assert.strictEqual(settings(null).get('serverPictures'), 'server');
    assert.strictEqual(settings({ showMeta: true }).get('serverPictures'), 'server', 'a TV that had the setting before this one');
    assert.strictEqual(settings({ serverPictures: 'tmdb' }).get('serverPictures'), 'tmdb');
    assert.ok(/data-action="setting-server-pictures" data-help="settings\.desc\.serverPictures"/.test(HTML));
    assert.ok(/case 'setting-server-pictures': openServerPicturesPicker\(\); break;/.test(APPJS));
    assert.ok(/Settings\.set\('serverPictures', val\);/.test(fn(APPJS, 'openServerPicturesPicker')));
});

test('a film played from a media server is kept with where it came from, for its card', function () {
    var push = fn(APPJS, 'pushRecent');
    assert.ok(/if \(typeof item\.above === 'string' && item\.above\) entry\.above = item\.above\.slice\(0, 300\);/.test(push));
    // The list it was opened from knew: without this the card had no "from" at all.
    assert.ok(/from: listed\.from, above: listed\.above, width: listed\.width, height: listed\.height/.test(APPJS));
    var dlna = fs.readFileSync(path.join(APP, 'js/dlna.js'), 'utf8');
    assert.ok(/if \(above\) playlist\.forEach\(function \(item\) \{ if \(!item\.tagSrc\) item\.above = above; \}\);/.test(dlna));
    var card = APPJS.slice(APPJS.indexOf('function renderContinue()'), APPJS.indexOf('Icons.decorate(row);'));
    assert.ok(/MediaMeta\.serverFilmArt\(c\.item\.title, c\.item\.above, function \(url\) \{\s*picture\(url \|\| own, url \? own : ''\);/.test(card));
    // …and with the place it lay at, for Settings → Look up at TMDB (issue #293).
    assert.ok(/if \(typeof item\.lookup === 'string' && item\.lookup\) entry\.lookup = item\.lookup\.slice\(0, 2000\);/.test(push));
    assert.ok(/height: listed\.height, lookup: listed\.lookup \}\);/.test(APPJS));
    assert.ok(/\}, cardLookup\(c\.item\)\);/.test(card));
    // A card from before 1.69.0 has the folders but not the server: the film's address tells it.
    var look = fn(APPJS, 'cardLookup');
    assert.ok(/if \(item\.lookup\) return item\.lookup;/.test(look) && /DLNA\.serverKeyOf\(item\.uri\)/.test(look));
    assert.ok(/function serverKeyOf\(url\)/.test(dlna) && /serverKeyOf: serverKeyOf/.test(dlna));
    // The row is drawn again when the setting changes.
    assert.ok(/Settings\.get\('serverPictures'\), typeof Tmdb !== 'undefined' && Tmdb\.enabled\(\)/.test(card));
    // A song from a media server is no film to look up, and a film's address often has no ending.
    assert.ok(/var film = fromServer && !c\.item\.tagSrc && icon !== 'music' && icon !== 'image';/.test(card));
});
