/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Settings → Manage files on shares.  A file or folder deleted from a
 * share comes off Recently Played (and so off Continue watching) and off
 * Favorites; a renamed one is followed to its new name by both.  The
 * functions are app.js's own, sliced out as settings-panes.test.js does,
 * with Favorites as the app has it and smb.js's own refAt. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var Favorites = require('../../tizen-app/js/favorites.js');
var SubMatch  = require('../../tizen-app/js/sub-match.js');

var JS = path.join(__dirname, '../../tizen-app/js/');
function slice(file, from, to) {
    var src = fs.readFileSync(JS + file, 'utf8');
    var a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a >= 0 && b > a, from);
    return src.slice(a, b);
}
var APP = slice('app.js', '    function shareRefOfOld(uri) {', '    function refreshRecent() {');
var REF_AT = slice('smb.js', '    function refAt(ref, srv, path, isDir) {', '    /* The stored history keys of the file at path');

var STREAM = 'http://127.0.0.1:8127/smb/stream?path=';
var BOX    = 'http://192.168.1.20:8200/play?path=';
function stream(p, srv) { return STREAM + encodeURIComponent(p) + (srv ? '&srv=' + srv : ''); }
function box(p)         { return BOX + encodeURIComponent(p) + '&token=tok'; }

/* The app's lists around the two functions: Recently Played in `recent`,
 * Favorites in a store of its own.  Files play through the transcode
 * server when `paired`, as SMB.historyKey answers in the app. */
function app(recent, favs, paired) {
    var memory = {};
    var sb = {
        recent: JSON.parse(JSON.stringify(recent || [])),
        SubMatch: SubMatch,
        Favorites: Favorites.create({
            getItem: function (k) { return k in memory ? memory[k] : null; },
            setItem: function (k, v) { memory[k] = String(v); }
        }),
        SMB: {
            historyRef: function (u) {
                var m = /^http:\/\/127\.0\.0\.1:8127\/smb\/stream\?path=([^&]*)(?:&srv=([^&]*))?/.exec(u) ||
                        /^http:\/\/192\.168\.1\.20:8200\/play\?path=([^&]*)()/.exec(u);
                return m ? { srv: m[2] || '', path: decodeURIComponent(m[1]) } : null;
            },
            historyKey: function (srv, p) { return paired ? box(p) : stream(p, srv); },
            streamUrl:  stream,
            // The share: a rename is refused when the name is in `taken`.
            renameEntry: function (p, isDir, newName, cb) {
                asked.push([p, newName]);
                if ((sb.taken || []).indexOf(newName) >= 0) return cb(new Error('something with that name is already there'));
                cb(null, p.replace(/[^\/]*$/, '') + newName);
            }
        }
    };
    var asked = [];
    (favs || []).forEach(function (f) { sb.Favorites.add(f); });
    vm.runInNewContext(
        'var saved = 0;\nfunction getRecent() { return recent; }\nfunction setRecent(l) { recent = l; saved++; }\n' +
        REF_AT + 'SMB.refAt = refAt;\n' + APP +
        'this.drop = dropDeletedFromShare; this.follow = followRenameOnShare; this.subs = renameSubsOnShare;\n' +
        'this.state = function () { return { recent: recent, saved: saved }; };', sb);
    return {
        drop: sb.drop, follow: sb.follow,
        asked: asked, taken: function (names) { sb.taken = names; },
        subs: function (d, newName) {
            var out = null;
            sb.subs(d, newName, function (renamed, failed) { out = JSON.parse(JSON.stringify({ renamed: renamed, failed: failed })); });
            return out;
        },
        recent: function () { return JSON.parse(JSON.stringify(sb.state().recent)); },
        saved:  function () { return sb.state().saved; },
        favs:   function () { return sb.Favorites.list().map(function (f) { return [f.srv, f.path, f.name]; }); }
    };
}
function uris(a) { return a.recent().map(function (e) { return e.uri; }); }

/* ── delete ───────────────────────────────────────────────────────────── */

test('a deleted file comes off Recently Played, however it was played, and nothing else does', function () {
    var a = app([
        { uri: stream('/Films/a.mkv'), title: 'a.mkv' },
        { uri: box('/Films/a.mkv'), title: 'a.mkv' },               // the same file through the transcode server
        { uri: stream('/Films/a.mkv', 'k3x9'), title: 'a.mkv' },    // the same path on another server
        { uri: stream('/Films/a.mkv.old.mkv'), title: 'a.mkv.old.mkv' },
        { uri: 'usb:/Films/a.mkv', title: 'a.mkv' }
    ]);
    a.drop('', '/Films/a.mkv', false);
    assert.deepStrictEqual(uris(a), [stream('/Films/a.mkv', 'k3x9'), stream('/Films/a.mkv.old.mkv'), 'usb:/Films/a.mkv']);
});

test('a deleted folder takes every file below it off Recently Played, and none beside it', function () {
    var a = app([
        { uri: stream('/S1/e1.mkv'), title: 'e1.mkv' },
        { uri: stream('/S1/sub/e2.mkv'), title: 'e2.mkv' },
        { uri: stream('/S10/e1.mkv'), title: 'e1.mkv' },            // starts with "/S1" but is another folder
        { uri: stream('/S1/e1.mkv', 'k3x9'), title: 'e1.mkv' }
    ]);
    a.drop('', '/S1', true);
    assert.deepStrictEqual(uris(a), [stream('/S10/e1.mkv'), stream('/S1/e1.mkv', 'k3x9')]);
});

test('a delete that touches nothing in Recently Played does not write the list', function () {
    var a = app([{ uri: stream('/Films/b.mkv'), title: 'b.mkv' }]);
    a.drop('', '/Films/a.mkv', false);
    assert.strictEqual(a.saved(), 0);
    assert.deepStrictEqual(uris(a), [stream('/Films/b.mkv')]);
});

test('a deleted folder comes off Favorites with the pinned folders below it', function () {
    var a = app([], [
        { kind: 'smb', srv: '', path: '/S1', name: 'S1' },
        { kind: 'smb', srv: '', path: '/S1/Extras', name: 'Extras' },
        { kind: 'smb', srv: '', path: '/S10', name: 'S10' },
        { kind: 'smb', srv: 'k3x9', path: '/S1', name: 'S1' },
        { kind: 'webdav', srv: '', path: '/S1', name: 'S1' }
    ]);
    a.drop('', '/S1', true);
    assert.deepStrictEqual(a.favs(), [['', '/S10', 'S10'], ['k3x9', '/S1', 'S1'], ['', '/S1', 'S1']]);
});

test('a deleted file leaves Favorites alone', function () {
    var a = app([], [{ kind: 'smb', srv: '', path: '/Films', name: 'Films' }]);
    a.drop('', '/Films', false);
    assert.deepStrictEqual(a.favs(), [['', '/Films', 'Films']]);
});

/* ── rename ───────────────────────────────────────────────────────────── */

test('a renamed file is followed by Recently Played: its URL, its name and where its tags are read', function () {
    var a = app([
        { uri: stream('/Music/a.flac'), title: 'a.flac', tagSrc: stream('/Music/a.flac'), art: stream('/Music/cover.jpg'),
          subtitles: [{ name: 'a.srt', uri: stream('/Music/a.srt') }] },
        { uri: stream('/Music/b.flac'), title: 'b.flac' },
        { uri: stream('/Music/a.flac', 'k3x9'), title: 'a.flac' }
    ]);
    a.follow('', '/Music/a.flac', '/Music/Ałfa.flac', false);
    var r = a.recent();
    assert.deepStrictEqual(r[0], {
        uri: stream('/Music/Ałfa.flac'), title: 'Ałfa.flac', tagSrc: stream('/Music/Ałfa.flac'),
        art: stream('/Music/cover.jpg'),                            // the cover was not renamed
        subtitles: [{ name: 'a.srt', uri: stream('/Music/a.srt') }] // nor the subtitle file beside it
    });
    assert.deepStrictEqual(r.slice(1), [{ uri: stream('/Music/b.flac'), title: 'b.flac' },
                                        { uri: stream('/Music/a.flac', 'k3x9'), title: 'a.flac' }]);
});

test('a title that is not the file name is kept on a rename', function () {
    var a = app([{ uri: stream('/Films/a.mkv'), title: 'The Film (1999)' }]);
    a.follow('', '/Films/a.mkv', '/Films/b.mkv', false);
    assert.deepStrictEqual(a.recent(), [{ uri: stream('/Films/b.mkv'), title: 'The Film (1999)' }]);
});

test('a file played through the transcode server is followed to the URL it gets today', function () {
    var a = app([{ uri: box('/Films/a.mkv'), title: 'a.mkv', tagSrc: stream('/Films/a.mkv') }], [], true);
    a.follow('', '/Films/a.mkv', '/Films/b.mkv', false);
    assert.deepStrictEqual(a.recent(), [{ uri: box('/Films/b.mkv'), title: 'b.mkv', tagSrc: stream('/Films/b.mkv') }]);
});

test('a renamed folder is followed by every file below it, with cover and subtitle files, and none beside it', function () {
    var a = app([
        { uri: stream('/S1/e1.mkv'), title: 'e1.mkv', art: stream('/S1/folder.jpg'),
          subtitles: [{ name: 'e1.srt', uri: stream('/S1/e1.srt') }, { name: 'x.srt', uri: stream('/Subs/x.srt') }] },
        { uri: stream('/S1/sub/e2.mkv'), title: 'e2.mkv' },
        { uri: stream('/S10/e1.mkv'), title: 'e1.mkv' },
        { uri: 'usb:/S1/e1.mkv', title: 'e1.mkv' }
    ]);
    a.follow('', '/S1', '/Sezon 1', true);
    assert.deepStrictEqual(a.recent(), [
        { uri: stream('/Sezon 1/e1.mkv'), title: 'e1.mkv', art: stream('/Sezon 1/folder.jpg'),
          subtitles: [{ name: 'e1.srt', uri: stream('/Sezon 1/e1.srt') }, { name: 'x.srt', uri: stream('/Subs/x.srt') }] },
        { uri: stream('/Sezon 1/sub/e2.mkv'), title: 'e2.mkv' },
        { uri: stream('/S10/e1.mkv'), title: 'e1.mkv' },
        { uri: 'usb:/S1/e1.mkv', title: 'e1.mkv' }
    ]);
});

test('a rename that touches nothing in Recently Played does not write the list', function () {
    var a = app([{ uri: stream('/Films/b.mkv'), title: 'b.mkv' }]);
    a.follow('', '/Films/a.mkv', '/Films/c.mkv', false);
    a.follow('', '/Films/a.mkv', '/Films/a.mkv', false);
    assert.strictEqual(a.saved(), 0);
});

test('a renamed folder is found again by Favorites: itself under its new name, the pinned folders below it by path', function () {
    var a = app([], [
        { kind: 'smb', srv: '', path: '/S1', name: 'S1' },
        { kind: 'smb', srv: '', path: '/S1/Extras', name: 'Extras' },
        { kind: 'smb', srv: '', path: '/S10', name: 'S10' },
        { kind: 'smb', srv: 'k3x9', path: '/S1', name: 'S1' }
    ]);
    a.follow('', '/S1', '/Sezon 1', true);
    assert.deepStrictEqual(a.favs(), [['', '/Sezon 1', 'Sezon 1'], ['', '/Sezon 1/Extras', 'Extras'],
                                      ['', '/S10', 'S10'], ['k3x9', '/S1', 'S1']]);
});

/* ── a renamed film's own subtitle files ──────────────────────────────── */

function film(subs) {
    return { srv: '', dir: '/Films', path: '/Films/Film.mkv', name: 'Film.mkv', isDir: false, subs: subs };
}

test('the subtitle files carrying a film\'s name are renamed with it, and Recently Played opens them under the new name', function () {
    var a = app([{ uri: stream('/Films/Film.mkv'), title: 'Film.mkv',
                   subtitles: [{ name: 'Film.srt', uri: stream('/Films/Film.srt') }, { name: 'Film.en.srt', uri: stream('/Films/Film.en.srt') },
                               { name: 'English.srt', uri: stream('/Films/English.srt'), loose: true }] }]);
    a.follow('', '/Films/Film.mkv', '/Films/New.mkv', false);
    var r = a.subs(film(['Film.srt', 'Film.en.srt']), 'New.mkv');
    assert.deepStrictEqual(a.asked, [['/Films/Film.srt', 'New.srt'], ['/Films/Film.en.srt', 'New.en.srt']]);
    assert.deepStrictEqual(r, { renamed: [{ from: 'Film.srt', to: 'New.srt' }, { from: 'Film.en.srt', to: 'New.en.srt' }], failed: [] });
    assert.deepStrictEqual(a.recent(), [{ uri: stream('/Films/New.mkv'), title: 'New.mkv',
        subtitles: [{ name: 'New.srt', uri: stream('/Films/New.srt') }, { name: 'New.en.srt', uri: stream('/Films/New.en.srt') },
                    { name: 'English.srt', uri: stream('/Films/English.srt'), loose: true }] }]);
});

test('a subtitle file that can\'t be renamed is left as it was, and the others still go', function () {
    var a = app([{ uri: stream('/Films/New.mkv'), title: 'New.mkv',
                   subtitles: [{ name: 'Film.srt', uri: stream('/Films/Film.srt') }, { name: 'Film.en.srt', uri: stream('/Films/Film.en.srt') }] }]);
    a.taken(['New.srt']);
    var r = a.subs(film(['Film.srt', 'Film.en.srt']), 'New.mkv');
    assert.deepStrictEqual(r, { renamed: [{ from: 'Film.en.srt', to: 'New.en.srt' }],
                                failed: [{ name: 'Film.srt', error: 'something with that name is already there' }] });
    assert.deepStrictEqual(a.recent()[0].subtitles, [{ name: 'Film.srt', uri: stream('/Films/Film.srt') },
                                                     { name: 'New.en.srt', uri: stream('/Films/New.en.srt') }]);
});

test('no subtitle file is renamed when the film has none, or only its extension changed', function () {
    var a = app([]);
    assert.deepStrictEqual(a.subs(film(undefined), 'New.mkv'), { renamed: [], failed: [] });
    assert.deepStrictEqual(a.subs(film(['Film.srt']), 'Film.mp4'), { renamed: [], failed: [] });
    assert.deepStrictEqual(a.asked, []);
});
