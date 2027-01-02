/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

global.FileTypes = require('../../tizen-app/js/filetypes.js');
var MediaMeta = require('../../tizen-app/js/media-meta.js');

/* ── Which files belong to which video (issue #203) ─────────────────── */

test('JRiver: a video is matched with its _JRSidecar.xml and the picture of the same name', function () {
    // The file names of the season folder attached to issue #203.
    var names = [
        'One Hundred Years of Solitude - S01E01 - Macondo.mkv',
        'One Hundred Years of Solitude - S01E01 - Macondo.jpg',
        'One Hundred Years of Solitude - S01E01 - Macondo_mkv_JRSidecar.xml',
        'One Hundred Years of Solitude - S01E02 - It\'s Like an Earthquake.mkv',
        'One Hundred Years of Solitude - S01E02 - It\'s Like an Earthquake.jpg',
        'One Hundred Years of Solitude - S01E02 - It\'s Like an Earthquake_mkv_JRSidecar.xml'
    ];
    var p = MediaMeta.pair(names);
    assert.deepStrictEqual(Object.keys(p), [names[0], names[3]]);
    assert.deepStrictEqual(p[names[0]], { info: names[2], kind: 'jriver', art: names[1] });
    assert.deepStrictEqual(p[names[3]], { info: names[5], kind: 'jriver', art: names[4] });
});

test('JRiver: the sidecar carries the video\'s own extension', function () {
    var p = MediaMeta.pair(['Film.mp4', 'Film_mkv_JRSidecar.xml', 'Film_MP4_jrsidecar.XML']);
    assert.strictEqual(p['Film.mp4'].info, 'Film_MP4_jrsidecar.XML');
});

test('Kodi, Jellyfin, Emby: Film.nfo with Film-poster.jpg, an episode with its -thumb', function () {
    var p = MediaMeta.pair(['Film (2019).mkv', 'Film (2019).nfo', 'Film (2019)-poster.jpg', 'Film (2019)-fanart.jpg',
                            'Show S01E01.mkv', 'Show S01E01.NFO', 'Show S01E01-thumb.png']);
    assert.deepStrictEqual(p['Film (2019).mkv'], { info: 'Film (2019).nfo', kind: 'nfo', art: 'Film (2019)-poster.jpg' });
    assert.deepStrictEqual(p['Show S01E01.mkv'], { info: 'Show S01E01.NFO', kind: 'nfo', art: 'Show S01E01-thumb.png' });
});

test('a film with a folder to itself also takes movie.nfo and poster.jpg', function () {
    assert.deepStrictEqual(MediaMeta.pair(['Film.mkv', 'movie.nfo', 'poster.jpg', 'fanart.jpg', 'Film.en.srt']),
                           { 'Film.mkv': { info: 'movie.nfo', kind: 'nfo', art: 'poster.jpg' } });
    assert.strictEqual(MediaMeta.pair(['Film.mkv', 'folder.jpg'])['Film.mkv'].art, 'folder.jpg');
});

test('folder-wide files are nobody\'s when the folder holds several videos', function () {
    // A season folder: poster.jpg and tvshow.nfo are the season's, not an episode's.
    assert.deepStrictEqual(MediaMeta.pair(['E01.mkv', 'E02.mkv', 'poster.jpg', 'movie.nfo', 'tvshow.nfo']), {});
});

test('a video with nothing next to it, music and loose pictures are left alone', function () {
    assert.deepStrictEqual(MediaMeta.pair(['Film.mkv', 'Other.jpg', 'Song.mp3', 'Song.jpg', 'cover.jpg', 'Song.nfo', '']), {});
    assert.deepStrictEqual(MediaMeta.pair([]), {});
});

/* ── Reading the files ──────────────────────────────────────────────── */

test('JRiver: the sidecar from issue #203 is read', function () {
    var xml = fs.readFileSync(path.join(__dirname, 'fixtures/jriver-episode_mkv_JRSidecar.xml'), 'utf8');
    var m = MediaMeta.parse(xml, 'jriver');
    assert.strictEqual(m.title, 'One Hundred Years of Solitude - S01E01 - Macondo');
    assert.strictEqual(m.show, 'One Hundred Years of Solitude');
    assert.strictEqual(m.season, 1);
    assert.strictEqual(m.episode, 1);
    assert.strictEqual(m.year, 2024);          // Date 45637 = 11 December 2024
    assert.strictEqual(m.runtime, 65);         // Duration 3879 s
    assert.strictEqual(m.rating, 'TMDB 10.0');
    assert.strictEqual(m.age, 'TV-MA');
    assert.deepStrictEqual(m.genres, ['Drama', 'Family', 'Sci-Fi & Fantasy']);
    assert.deepStrictEqual(m.directors, ['Alex Garcia Lopez']);
    assert.strictEqual(m.cast.length, 6);
    assert.strictEqual(m.cast[0], 'Claudio Cataño');
    assert.ok(/^Fearing a ghost and a curse, Úrsula/.test(m.plot));
});

function jriver(fields) {
    return '<?xml version="1.0" encoding="UTF-8"?>\r\n<MPL Version="2.0" Title="JRSidecar">\r\n<Item>\r\n' +
        Object.keys(fields).map(function (k) { return '<Field Name="' + k + '">' + fields[k] + '</Field>'; }).join('\r\n') +
        '\r\n</Item>\r\n</MPL>';
}

test('JRiver: a film has no season, and a rating of zero is no rating', function () {
    var m = MediaMeta.parse(jriver({ Name: 'Heat', 'Critic Rating': 'TMDB 0.0', Season: '0', Duration: '10200.5',
                                     'Date (year)': '1995', 'MPAA Rating': 'R' }), 'jriver');
    assert.strictEqual(m.title, 'Heat');
    assert.strictEqual(m.season, null);
    assert.strictEqual(m.episode, null);
    assert.strictEqual(m.rating, '');
    assert.strictEqual(m.year, 1995);
    assert.strictEqual(m.runtime, 170);
    assert.strictEqual(m.age, 'R');
});

test('JRiver: a sidecar with only technical fields gives nothing to show', function () {
    assert.strictEqual(MediaMeta.parse(jriver({ FPS: '23.97', Duration: '60' }), 'jriver'), null);
    assert.strictEqual(MediaMeta.parse('', 'jriver'), null);
    assert.strictEqual(MediaMeta.parse('not xml at all', 'jriver'), null);
});

var MOVIE_NFO = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<movie>',
    '  <title>Am&#233;lie &amp; Co</title>',
    '  <originaltitle>Le Fabuleux Destin</originaltitle>',
    '  <ratings>',
    '    <rating name="themoviedb" max="10"><value>7.9</value><votes>100</votes></rating>',
    '    <rating name="imdb" max="10" default="true"><value>8.26</value><votes>700000</votes></rating>',
    '  </ratings>',
    '  <set><name>Some Collection</name><overview>Not the plot</overview></set>',
    '  <plot><![CDATA[A shy waitress decides to change <b>lives</b> & more.]]></plot>',
    '  <runtime>122</runtime>',
    '  <mpaa>R</mpaa>',
    '  <genre>Comedy</genre>',
    '  <genre>Romance</genre>',
    '  <director>Jean-Pierre Jeunet</director>',
    '  <premiered>2001-04-25</premiered>',
    '  <actor><name>Audrey Tautou</name><role>Amélie</role><thumb>http://x/a.jpg</thumb></actor>',
    '  <actor><name>Mathieu Kassovitz</name><role>Nino</role></actor>',
    '  <fileinfo><streamdetails><video><codec>h264</codec></video></streamdetails></fileinfo>',
    '</movie>'
].join('\n');

test('.nfo: a film as Kodi, Jellyfin and Emby write it', function () {
    var m = MediaMeta.parse(MOVIE_NFO, 'nfo');
    assert.strictEqual(m.title, 'Amélie & Co');
    assert.strictEqual(m.show, '');
    assert.strictEqual(m.season, null);
    assert.strictEqual(m.year, 2001);
    assert.strictEqual(m.runtime, 122);
    assert.strictEqual(m.rating, '8.3');       // the default rating, not the first
    assert.strictEqual(m.age, 'R');
    assert.strictEqual(m.plot, 'A shy waitress decides to change <b>lives</b> & more.');
    assert.deepStrictEqual(m.genres, ['Comedy', 'Romance']);
    assert.deepStrictEqual(m.directors, ['Jean-Pierre Jeunet']);
    assert.deepStrictEqual(m.cast, ['Audrey Tautou', 'Mathieu Kassovitz']);
});

test('.nfo: an episode, with the older single rating and slash-separated genres', function () {
    var m = MediaMeta.parse('<episodedetails><title>Pilot</title><showtitle>The Show</showtitle>' +
        '<season>2</season><episode>5</episode><aired>2019-03-01</aired><rating>7.25</rating>' +
        '<genre>Drama / Crime</genre><outline>Short version.</outline></episodedetails>' +
        '<episodedetails><title>Second half</title></episodedetails>', 'nfo');
    assert.strictEqual(m.title, 'Pilot');
    assert.strictEqual(m.show, 'The Show');
    assert.strictEqual(m.season, 2);
    assert.strictEqual(m.episode, 5);
    assert.strictEqual(m.year, 2019);
    assert.strictEqual(m.rating, '7.3');
    assert.strictEqual(m.plot, 'Short version.');
    assert.deepStrictEqual(m.genres, ['Drama', 'Crime']);
    assert.strictEqual(m.runtime, null);
});

test('.nfo: a release group\'s text file or a bare link is not film info', function () {
    assert.strictEqual(MediaMeta.parse('▄▄▄ SOME.GROUP presents ▄▄▄\nRelease: Film.2019.1080p\n', 'nfo'), null);
    assert.strictEqual(MediaMeta.parse('https://www.imdb.com/title/tt0211915/', 'nfo'), null);
    assert.strictEqual(MediaMeta.parse('<movie></movie>', 'nfo'), null);
});

/* ── What the browsers ask ──────────────────────────────────────────── */

function withSetting(on, fn) {
    global.Settings = { get: function (k) { return k === 'showMeta' ? on : undefined; } };
    try { fn(); } finally { delete global.Settings; }
}

test('with the setting off a folder is listed as it always was', function () {
    withSetting(false, function () {
        var f = MediaMeta.forFolder(['Film.mkv', 'Film.nfo', 'Film-poster.jpg']);
        assert.strictEqual(f.of('Film.mkv'), null);
        assert.strictEqual(f.hides('Film.nfo'), false);
        assert.strictEqual(f.hides('Film-poster.jpg'), false);
    });
});

test('with the setting on a video\'s files are its own, and no row of the list', function () {
    withSetting(true, function () {
        var f = MediaMeta.forFolder(['Film.mkv', 'Film.nfo', 'Film-poster.jpg', 'Film-fanart.jpg', 'Holiday.jpg', 'notes.nfo']);
        assert.strictEqual(f.of('Film.mkv').art, 'Film-poster.jpg');
        assert.strictEqual(f.hides('Film.nfo'), true);
        assert.strictEqual(f.hides('Film-poster.jpg'), true);
        // Only what is shown with the video is taken out of the list.
        assert.strictEqual(f.hides('Film-fanart.jpg'), false);
        assert.strictEqual(f.hides('Holiday.jpg'), false);
        assert.strictEqual(f.hides('notes.nfo'), false);
        assert.strictEqual(f.hides('Film.mkv'), false);
        assert.strictEqual(f.hides('toString'), false);
    });
});

/* ── Issue #226: a media server lists a video by its title ──────────── */
function withTmdb(on, key, fn) {
    var asked = [];
    global.Settings = { get: function (k) { return k === 'showMeta' ? on : undefined; } };
    global.Tmdb = {
        enabled: function () { return key; },
        guess: function (name, folder) { asked.push([name, folder]); return { kind: 'movie', title: 'Heat', year: 1995 }; }
    };
    try { fn(asked); } finally { delete global.Settings; delete global.Tmdb; }
}

test('a DLNA video is looked up at TMDB by its title, whole, with the folders above it', function () {
    withTmdb(true, true, function (asked) {
        var f = MediaMeta.forTitle('Heat.1995.1080p', 'Films/Crime');
        assert.deepStrictEqual(f, { info: null, kind: null, art: null, tmdb: { kind: 'movie', title: 'Heat', year: 1995 } });
        // The title is all name: nothing after its last dot is taken for an ending.
        assert.deepStrictEqual(asked, [['Heat.1995.1080p.mkv', 'Films/Crime']]);
    });
});

test('without the setting or without a TMDB key a DLNA list stays as it was', function () {
    withTmdb(false, true, function (asked) {
        assert.strictEqual(MediaMeta.forTitle('Heat (1995)', ''), null);
        assert.deepStrictEqual(asked, []);
    });
    withTmdb(true, false, function (asked) {
        assert.strictEqual(MediaMeta.forTitle('Heat (1995)', ''), null);
        assert.deepStrictEqual(asked, []);
    });
});

test('the picture a media server lists with a film is used first, with or without a TMDB key', function () {
    withTmdb(true, false, function (asked) {
        var f = MediaMeta.forTitle('Heat (1995)', '', 'http://nas:23424/cds/resource/7/COVER_IMAGE');
        assert.deepStrictEqual(f, { info: null, kind: null, art: 'http://nas:23424/cds/resource/7/COVER_IMAGE', tmdb: null });
        assert.deepStrictEqual(asked, []);
    });
    withTmdb(true, true, function () {
        var f = MediaMeta.forTitle('Heat (1995)', '', 'http://nas/cover.jpg');
        assert.strictEqual(f.art, 'http://nas/cover.jpg');
        assert.deepStrictEqual(f.tmdb, { kind: 'movie', title: 'Heat', year: 1995 });   // the details still come from TMDB
    });
    withTmdb(false, true, function () {
        assert.strictEqual(MediaMeta.forTitle('Heat (1995)', '', 'http://nas/cover.jpg'), null);
    });
});

test('a row tagged by title shows that title, not a name cut at its last dot', function () {
    var li = { dataset: {} };
    MediaMeta.tag(li, { info: null, kind: null, art: null, tmdb: { kind: 'movie', title: 'Heat' } }, 'Heat.1995', null, 'Heat.1995');
    assert.strictEqual(li.metaFiles.title, 'Heat.1995');
    assert.strictEqual(li.dataset.tmdb, '1');
    assert.strictEqual(li.dataset.meta, '1');
    var plain = { dataset: {} };
    MediaMeta.tag(plain, { info: null, kind: null, art: null, tmdb: {} }, 'Film.mkv', null);
    assert.strictEqual(plain.metaFiles.title, 'Film');
});

/* ── A folder shows the poster of what it holds ─────────────────────── */
var realTmdb = require('../../tizen-app/js/tmdb.js');

function guessed(name, names) {
    global.Tmdb = { guess: realTmdb.guess };
    try {
        return MediaMeta.guessFolder(name, '/Films/' + name, names.map(function (n) {
            return n.slice(-1) === '/' ? { name: n.slice(0, -1), isDir: true } : { name: n, isDir: false };
        }));
    } finally { delete global.Tmdb; }
}
function film(title, year) { return { kind: 'movie', title: title, year: year, season: null, episode: null }; }
function series(title, year) { return { kind: 'tv', title: title, year: year, season: null, episode: null }; }

test('a folder is known by the video in it, whatever the folder is called', function () {
    assert.deepStrictEqual(guessed('new', ['Heat.1995.1080p.mkv', 'Heat.1995.1080p.nfo']), film('Heat', 1995));
    assert.deepStrictEqual(guessed('Heat (1995)', ['film.mkv']), film('Heat', 1995));
    // Two versions of one film are still that film.
    assert.deepStrictEqual(guessed('x', ['Heat.1995.2160p.mkv', 'Heat.1995.720p.mkv']), film('Heat', 1995));
});

test('a folder with episodes or seasons is the series, not one episode', function () {
    assert.deepStrictEqual(guessed('Dark.S01.1080p', ['Dark.S01E01.mkv', 'Dark.S01E02.mkv']), series('Dark', null));
    assert.deepStrictEqual(guessed('Breaking Bad (2008)', ['Season 1/', 'Season 2/']), series('Breaking Bad', 2008));
});

test('a folder without a film of its own is not looked up', function () {
    assert.strictEqual(guessed('Cyberpunk 2077 (2020)', ['setup.exe', 'data.bin', 'MD5/']), null);
    assert.strictEqual(guessed('Heat (1995)', ['sample.mkv']), null);
    assert.strictEqual(guessed('Films', ['Heat.1995.mkv', 'Ronin.1998.mkv']), null);
    assert.strictEqual(guessed('Empty (1995)', []), null);
});

test('a sample clip is told from a film with the word in its title', function () {
    assert.strictEqual(guessed('Heat (1995)', ['sample.mkv']), null);
    assert.strictEqual(guessed('Heat (1995)', ['Heat.1995.sample.mkv', 'sample-heat.mkv']), null);
    assert.deepStrictEqual(guessed('x', ['Heat.1995.mkv', 'Heat.1995.Sample.mkv']), film('Heat', 1995));
    assert.deepStrictEqual(guessed('The Sample (2020)', ['The.Sample.2020.mkv']), film('The Sample', 2020));
});

test('a film is asked for with its year, so a folder of home videos gets no film\'s poster', function () {
    // By title alone TMDB gives its first hit: "Kids" is a film of 1995.
    assert.strictEqual(guessed('Kids', ['birthday.mp4', 'photo1.jpg']), null);
    assert.strictEqual(guessed('Wedding', ['wedding.mp4']), null);
    assert.strictEqual(guessed('Camera', ['VID_20190812_101500.mp4']), null);
    assert.strictEqual(guessed('Heat', ['film.mkv']), null);
    // The year may come from either name.
    assert.deepStrictEqual(guessed('Heat', ['Heat.1995.mkv']), film('Heat', 1995));
    assert.deepStrictEqual(guessed('Heat (1995)', ['film.mkv']), film('Heat', 1995));
    // A series is known by its episodes and needs none.
    assert.deepStrictEqual(guessed('Dark', ['Dark.S01E01.mkv']), series('Dark', null));
});

/* A list of folders { name: [files] } drawn once: { rows, listed, asked, most:
 * how many listings ran at a time }. */
async function drawFolders(folders, opts) {
    var els = {}, changed = null, running = 0, out = { listed: [], asked: [], most: 0 };
    function el() {
        var on = {};
        return { attrs: {}, dataset: {}, textContent: '', children: [], scrollHeight: 0, clientHeight: 0,
                 classList: { add: function (c) { on[c] = true; }, remove: function (c) { delete on[c]; },
                              contains: function (c) { return !!on[c]; },
                              toggle: function (c, v) { if (v) on[c] = true; else delete on[c]; } },
                 getAttribute: function (k) { return this.attrs[k]; }, setAttribute: function (k, v) { this.attrs[k] = v; },
                 removeAttribute: function (k) { delete this.attrs[k]; }, appendChild: function (c) { this.children.push(c); },
                 querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
    }
    var stubs = {
        document: { getElementById: function (id) { return els[id] || (els[id] = el()); }, createElement: el },
        Settings: { get: function (k) { return k === 'showMeta' && !opts.off; } },
        I18n:     { t: function (k) { return k; } },
        UI:       { onFocus: function () {}, focusOn: function () {} },
        MutationObserver: function (cb) { changed = cb; this.observe = function () {}; },
        Tmdb: { enabled: function () { return !opts.noKey; }, guess: realTmdb.guess,
                thumb: function (g, cb) { out.asked.push(g.title); cb('poster/' + g.title); } }
    };
    Object.keys(stubs).forEach(function (k) { global[k] = stubs[k]; });
    try {
        MediaMeta.init();
        var ul = els['browse-list'];
        out.rows = Object.keys(folders).map(function (name) {
            var li = el(), slot = el();
            li.parentNode = ul;
            li.querySelector = function () { return slot; };
            MediaMeta.tagFolder(li, name, '/' + name, opts.key + name, function (cb) {
                out.listed.push(name);
                out.most = Math.max(out.most, ++running);
                if (folders[name] === 'silent') return;         // a drive the TV hangs on
                setTimeout(function () {
                    running--;
                    if (!folders[name]) cb(new Error('denied'));
                    else cb(null, folders[name].map(function (n) { return { name: n, isDir: false }; }));
                }, 5);
            });
            return li;
        });
        ul.querySelectorAll = function () { return out.rows.filter(function (r) { return r.dataset.folder || r.dataset.tmdb; }); };
        changed();
        await new Promise(function (r) { setTimeout(r, opts.wait || 120); });
        return out;
    } finally { Object.keys(stubs).forEach(function (k) { delete global[k]; }); }
}
var FOLDERS = { 'Heat (1995)': ['Heat.1995.mkv'], 'Game (2020)': ['setup.exe'], 'Locked (1998)': null, 'Dark': ['Dark.S01E01.mkv'] };

test('a folder row gets its poster once it was looked into, two at a time and once per film', async function () {
    var d = await drawFolders(FOLDERS, { key: 'a:' });
    assert.deepStrictEqual(d.rows.map(function (r) { return r.dataset.art; }), ['poster/Heat', undefined, undefined, 'poster/Dark']);
    assert.deepStrictEqual(d.rows.map(function (r) { return r.dataset.meta; }), ['1', undefined, undefined, '1']);
    assert.strictEqual(d.listed.length, 4);
    assert.strictEqual(d.most, 2);
    // The next time only the folder that could not be listed is looked into:
    // one without a film is not listed on every visit.
    var again = await drawFolders(FOLDERS, { key: 'a:' });
    assert.deepStrictEqual(again.listed, ['Locked (1998)']);
    assert.strictEqual(again.rows[0].dataset.art, 'poster/Heat');
});

test('folders that never answer give up their place, and the ones after them get their poster', async function (t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    var drawn = drawFolders({ 'One (1990)': 'silent', 'Two (1991)': 'silent', 'Heat (1995)': ['Heat.1995.mkv'] },
                            { key: 'd:', wait: 30000 });
    // Both places are taken, and stay taken for as long as a listing may.
    t.mock.timers.tick(19000);
    for (var i = 0; i < 30; i++) { t.mock.timers.tick(500); await Promise.resolve(); }
    var d = await drawn;
    assert.deepStrictEqual(d.listed, ['One (1990)', 'Two (1991)', 'Heat (1995)']);
    assert.strictEqual(d.rows[2].dataset.art, 'poster/Heat');
});

test('with the setting off or without a TMDB key no folder is looked into', async function () {
    var off = await drawFolders(FOLDERS, { key: 'b:', off: true }), noKey = await drawFolders(FOLDERS, { key: 'c:', noKey: true });
    assert.deepStrictEqual(off.listed.concat(noKey.listed), []);
    assert.deepStrictEqual(off.asked.concat(noKey.asked), []);
});

/* ── A .nfo that is a release group's text file ─────────────────────── */

/* The panel for 'Heat.1995.mkv' beside a .nfo of this text, once the cursor
 * has rested on its row: { title, asked: how often TMDB was asked, row }. */
async function panelWith(nfo) {
    var els = {}, onFocus = null, asked = 0;
    function el() {
        return { attrs: {}, dataset: {}, textContent: '', scrollHeight: 0, clientHeight: 0,
                 classList: { toggle: function () {}, contains: function () { return false; } },
                 getAttribute: function (k) { return this.attrs[k]; },
                 setAttribute: function (k, v) { this.attrs[k] = v; },
                 removeAttribute: function (k) { delete this.attrs[k]; } };
    }
    var stubs = {
        document:   { getElementById: function (id) { return els[id] || (els[id] = el()); } },
        Settings:   { get: function (k) { return k === 'showMeta'; } },
        I18n:       { t: function (k) { return k; } },
        UI:         { onFocus: function (fn) { onFocus = fn; } },
        TextDecode: require('../../tizen-app/js/text-decode.js'),
        Browser:    { readHead: function (src, max, cb) { cb(null, new Uint8Array(Buffer.from(nfo, 'utf8'))); } },
        Tmdb: {
            enabled: function () { return true; },
            guess:   function () { return { kind: 'movie', title: 'Heat', year: 1995 }; },
            details: function (g, cb) { asked++; cb({ title: 'Heat, from TMDB' }); },
            poster:  function (g, cb) { cb('poster/' + g.title); }
        }
    };
    Object.keys(stubs).forEach(function (k) { global[k] = stubs[k]; });
    try {
        MediaMeta.init();
        var row = { dataset: {}, parentNode: els['browse-list'] };
        var found = MediaMeta.forFolder(['Heat.1995.mkv', 'Heat.1995.nfo'], '/Films').of('Heat.1995.mkv');
        // A name of its own for each text: what was read is kept by address.
        MediaMeta.tag(row, found, 'Heat.1995.mkv', function (name) { return { uri: nfo.length + '/' + name }; });
        onFocus(row);
        await new Promise(function (r) { setTimeout(r, 350); });
        return { title: els['meta-title'].textContent, asked: asked, row: row, art: els['meta-art'].attrs.src };
    } finally { Object.keys(stubs).forEach(function (k) { delete global[k]; }); }
}

test('a release group\'s .nfo does not keep a video from TMDB', async function () {
    var p = await panelWith('▄▄▄ SOME.GROUP presents ▄▄▄\nRelease: Heat.1995.1080p\n');
    assert.strictEqual(p.title, 'Heat, from TMDB');
    assert.strictEqual(p.asked, 1);
    assert.strictEqual(p.row.dataset.tmdb, '1');        // and the row asks for its poster
});

test('a .nfo with film info still wins over TMDB', async function () {
    var p = await panelWith('<movie><title>Heat, from the file</title><year>1995</year></movie>');
    assert.strictEqual(p.title, 'Heat, from the file');
    assert.strictEqual(p.asked, 0);
    // It has no picture next to it: the panel shows TMDB's, as its row does.
    assert.strictEqual(p.art, 'poster/Heat');
});

/* ── Issue #226: TMDB's poster before the media server's picture ────── */
function withPictures(which, fn) {
    global.Settings = { get: function (k) { return k === 'showMeta' ? true : k === 'serverPictures' ? which : undefined; } };
    global.Tmdb = { enabled: function () { return true; },
                    guess: function (name) { return /^S\d+E\d+/.test(name) ? null : { kind: 'movie', title: 'Heat', year: 1995 }; },
                    wide: function (g, cb) { cb('tmdb/wide/' + g.title); } };
    try { return fn(); } finally { delete global.Settings; delete global.Tmdb; }
}

test('with TMDB\'s pictures wanted, the server\'s picture is the spare one', function () {
    withPictures('tmdb', function () {
        var f = MediaMeta.forTitle('Heat (1995)', '', 'http://nas/frame.jpg');
        assert.strictEqual(f.tmdbFirst, true);
        var li = { dataset: {} };
        MediaMeta.tag(li, f, 'Heat (1995)', function (u) { return { uri: u }; }, 'Heat (1995)');
        assert.strictEqual(li.dataset.art, undefined, 'the row waits for TMDB\'s poster');
        assert.strictEqual(li.dataset.tmdb, '1');
        assert.strictEqual(li.metaFiles.art, '');
        assert.strictEqual(li.metaFiles.spare, 'http://nas/frame.jpg');
        // Nothing to ask TMDB about: the server's picture is all there is.
        var bare = MediaMeta.forTitle('S01E03', '', 'http://nas/frame.jpg');
        assert.strictEqual(bare.tmdbFirst, undefined);
        assert.strictEqual(bare.art, 'http://nas/frame.jpg');
    });
    withPictures('server', function () {
        var f = MediaMeta.forTitle('Heat (1995)', '', 'http://nas/frame.jpg'), li = { dataset: {} };
        assert.strictEqual(f.tmdbFirst, undefined);
        MediaMeta.tag(li, f, 'Heat (1995)', function (u) { return { uri: u }; }, 'Heat (1995)');
        assert.strictEqual(li.dataset.art, 'http://nas/frame.jpg');
        assert.strictEqual(li.metaFiles.spare, undefined);
    });
});

test('a Continue watching card asks TMDB only when its pictures are the ones wanted', function () {
    var got = [];
    withPictures('tmdb', function () {
        MediaMeta.serverFilmArt('Heat (1995)', 'Films', function (u) { got.push(u); });
        MediaMeta.serverFilmArt('S01E03', '', function (u) { got.push(u); });
    });
    withPictures('server', function () { MediaMeta.serverFilmArt('Heat (1995)', 'Films', function (u) { got.push(u); }); });
    assert.deepStrictEqual(got, ['tmdb/wide/Heat', '', '']);
});

/* A list of one DLNA row, drawn and with the cursor on it.  tmdb: what the
 * stand-in TMDB does.  Returns the row, its picture slot and the panel. */
async function drawRow(which, tmdb) {
    var els = {}, changed = null, focus = null;
    function el() {
        var on = {};
        return { attrs: {}, dataset: {}, textContent: '', children: [], scrollHeight: 0, clientHeight: 0,
                 classList: { add: function (c) { on[c] = true; }, remove: function (c) { delete on[c]; },
                              contains: function (c) { return !!on[c]; },
                              toggle: function (c, v) { if (v) on[c] = true; else delete on[c]; } },
                 getAttribute: function (k) { return this.attrs[k]; }, setAttribute: function (k, v) { this.attrs[k] = v; },
                 removeAttribute: function (k) { delete this.attrs[k]; delete this.dataset[k.replace(/^data-/, '')]; },
                 appendChild: function (c) { c.parentNode = this; this.children.push(c); },
                 removeChild: function (c) { this.children.splice(this.children.indexOf(c), 1); c.parentNode = null; },
                 querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
    }
    var stubs = {
        document: { getElementById: function (id) { return els[id] || (els[id] = el()); }, createElement: el },
        Settings: { get: function (k) { return k === 'showMeta' ? true : k === 'serverPictures' ? which : undefined; } },
        I18n:     { t: function (k) { return k; } },
        UI:       { onFocus: function (f) { focus = f; }, focusOn: function () {} },
        MutationObserver: function (cb) { changed = cb; this.observe = function () {}; },
        Tmdb: tmdb
    };
    Object.keys(stubs).forEach(function (k) { global[k] = stubs[k]; });
    try {
        MediaMeta.init();
        var ul = els['browse-list'], li = el(), slot = el();
        li.parentNode = ul;
        li.querySelector = function () { return slot; };
        slot.querySelector = function () { return slot.children[0] || null; };
        MediaMeta.tag(li, MediaMeta.forTitle('Heat (1995)', '', 'http://nas/frame.jpg'), 'Heat (1995)',
                      function (u) { return { uri: u }; }, 'Heat (1995)');
        ul.querySelectorAll = function () { return [li]; };
        ul.querySelector = function () { return li; };
        changed();
        focus(li);
        await new Promise(function (r) { setTimeout(r, 320); });
        return { li: li, slot: slot, els: els, document: stubs.document };
    } finally { Object.keys(stubs).forEach(function (k) { delete global[k]; }); }
}
function standIn(over) {
    var t = { enabled: function () { return true; }, guess: function () { return { kind: 'movie', title: 'Heat', year: 1995 }; },
              thumb: function (g, cb) { cb('tmdb/thumb'); },
              details: function (g, cb) { cb({ title: 'Heat', year: 1995, art: 'tmdb/poster', source: 'TMDB' }); },
              keyRefused: function () { return false; } };
    Object.keys(over || {}).forEach(function (k) { t[k] = over[k]; });
    return t;
}

test('the row and the panel show TMDB\'s poster when it is the one wanted', async function () {
    var r = await drawRow('tmdb', standIn());
    assert.strictEqual(r.slot.children[0].src, 'tmdb/thumb');
    assert.strictEqual(r.els['meta-art'].attrs.src, 'tmdb/poster');
    var server = await drawRow('server', standIn());
    assert.strictEqual(server.slot.children[0].src, 'http://nas/frame.jpg');
    assert.strictEqual(server.els['meta-art'].attrs.src, 'http://nas/frame.jpg');
});

test('a film TMDB has no poster of, or whose poster does not load, keeps the server\'s picture', async function () {
    var none = await drawRow('tmdb', standIn({
        thumb: function (g, cb) { cb(''); },
        details: function (g, cb) { cb({ title: 'Heat', art: '', source: 'TMDB' }); } }));
    assert.strictEqual(none.slot.children[0].src, 'http://nas/frame.jpg');
    assert.strictEqual(none.els['meta-art'].attrs.src, 'http://nas/frame.jpg');

    var broken = await drawRow('tmdb', standIn());
    var img = broken.slot.children[0];
    global.document = broken.document;      // the picture fails after the list was drawn
    try {
        img.onerror();
        assert.strictEqual(broken.slot.children.length, 1);
        assert.strictEqual(broken.slot.children[0].src, 'http://nas/frame.jpg');
        // The spare one failing too ends it: no loop between the two.
        broken.slot.children[0].onerror();
        assert.strictEqual(broken.slot.children.length, 0);
    } finally { delete global.document; }
});

test('the panel says so when TMDB refused the key, and stays quiet for a film that is merely unknown', async function () {
    var refused = await drawRow('server', standIn({
        details: function (g, cb) { cb(null); }, keyRefused: function () { return true; } }));
    assert.strictEqual(refused.els['meta-note'].textContent, 'tmdb.refusedPanel');
    assert.strictEqual(refused.els['meta-note'].classList.contains('hidden'), false);
    assert.strictEqual(refused.els['meta-title'].textContent, 'Heat (1995)');

    var unknown = await drawRow('tmdb', standIn({ thumb: function (g, cb) { cb(''); }, details: function (g, cb) { cb(null); } }));
    assert.strictEqual(unknown.els['meta-note'].textContent, '');
    assert.strictEqual(unknown.els['meta-note'].classList.contains('hidden'), true);
    assert.strictEqual(unknown.els['meta-art'].attrs.src, 'http://nas/frame.jpg', 'with the server\'s picture after all');

    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    assert.ok(/id="meta-note"/.test(html));
});

/* ── Issue #293: TMDB is asked only in the folders that were chosen ─── */
function withScope(chosen, fn) {
    var asked = [];
    global.Settings = { get: function (k) { return k === 'showMeta' ? true : k === 'serverPictures' ? 'tmdb' : undefined; } };
    global.Tmdb = { enabled: function () { return true; },
                    allows: function (w) { return chosen.indexOf(w) >= 0; },
                    guess: function (name) { asked.push(name); return { kind: 'movie', title: 'Heat', year: 1995 }; },
                    wide: function (g, cb) { cb('tmdb/wide'); } };
    try { return fn(asked); } finally { delete global.Settings; delete global.Tmdb; }
}

test('a video outside the chosen folders is not looked up, and keeps the server\'s picture', function () {
    withScope(['films'], function (asked) {
        var out = MediaMeta.forTitle('Birthday 2019', 'Private', 'http://nas/frame.jpg', 'private');
        assert.deepStrictEqual(out, { info: null, kind: null, art: 'http://nas/frame.jpg', tmdb: null });
        assert.strictEqual(MediaMeta.forTitle('Birthday 2019', 'Private', null, 'private'), null);
        // A place that was not given is not a chosen one.
        assert.strictEqual(MediaMeta.forTitle('Birthday 2019', 'Private'), null);
        assert.deepStrictEqual(asked, [], 'its title is not even taken apart');
        var inside = MediaMeta.forTitle('Heat (1995)', 'Films', 'http://nas/frame.jpg', 'films');
        assert.ok(inside.tmdb && inside.tmdbFirst);
    });
});

test('in a USB or share folder outside the chosen ones only the files next to a video count', function () {
    withScope(['films'], function (asked) {
        var names = ['Birthday.mkv', 'Birthday.nfo', 'Birthday-poster.jpg', 'Holiday.mkv'];
        var out = MediaMeta.forFolder(names, '/Private', 'private');
        assert.strictEqual(out.of('Birthday.mkv').info, 'Birthday.nfo');
        assert.strictEqual(out.of('Birthday.mkv').tmdb, undefined);
        assert.strictEqual(out.of('Holiday.mkv'), null);
        assert.strictEqual(out.hides('Birthday.nfo'), true);
        assert.deepStrictEqual(asked, []);
        assert.ok(MediaMeta.forFolder(names, '/Films', 'films').of('Holiday.mkv').tmdb);
    });
});

test('a folder row and a Continue watching card follow the chosen folders too', function () {
    withScope(['films'], function () {
        var li = { dataset: {} }, got = [];
        MediaMeta.tagFolder(li, 'Private', '/Private', 'usb:/Private', function () {}, 'private');
        assert.strictEqual(li.dataset.folder, undefined);
        MediaMeta.tagFolder(li, 'Films', '/Films', 'usb:/Films-293', function () {}, 'films');
        assert.strictEqual(li.dataset.folder, '1');
        MediaMeta.serverFilmArt('Birthday 2019', 'Private', function (u) { got.push(u); }, 'private');
        // A film played before 1.69.0 does not say where it lay.
        MediaMeta.serverFilmArt('Heat (1995)', 'Films', function (u) { got.push(u); });
        MediaMeta.serverFilmArt('Heat (1995)', 'Films', function (u) { got.push(u); }, 'films');
        assert.deepStrictEqual(got, ['', '', 'tmdb/wide']);
    });
});

/* ── Issue #226: a long plot scrolls by itself ──────────────────────── */

test('the plot and the names are no longer cut off: what does not fit scrolls, waits and starts again', async function () {
    var was = { wait: MediaMeta.scroll.wait, tick: MediaMeta.scroll.tick, step: MediaMeta.scroll.step };
    MediaMeta.scroll.wait = 300; MediaMeta.scroll.tick = 2; MediaMeta.scroll.step = 5;
    function rest(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
    try {
        var r = await drawRow('tmdb', standIn({ details: function (g, cb) {
            cb({ title: 'Heat', plot: 'A long plot.', directors: ['Michael Mann'], cast: ['A', 'B', 'C'], source: 'TMDB' });
        } }));
        var box = r.els['meta-more'], people = r.els['meta-people'];
        // Director and cast both stay, whatever room there is.
        assert.strictEqual(people.children.length, 4);
        box.scrollTop = 0;
        box.scrollHeight = 205; box.clientHeight = 200;     // five pixels too many
        // The panel was painted some 70 ms ago, in drawRow: it waits 230 ms
        // more, moves, waits 300 ms at the end and goes back to the top.
        assert.strictEqual(box.scrollTop, 0, 'nothing moves while the cursor has only just come to rest');
        await rest(400);
        assert.strictEqual(box.scrollTop, 5, 'it moves to the end and stops there');
        await rest(300);
        assert.strictEqual(box.scrollTop, 0, 'then starts again from the top');
        // Text that fits stays where it is.
        var fits = await drawRow('tmdb', standIn());
        fits.els['meta-more'].scrollTop = 0;
        fits.els['meta-more'].scrollHeight = 200; fits.els['meta-more'].clientHeight = 200;
        await rest(300);
        assert.strictEqual(fits.els['meta-more'].scrollTop, 0);
    } finally { MediaMeta.scroll.wait = was.wait; MediaMeta.scroll.tick = was.tick; MediaMeta.scroll.step = was.step; }

    var html = fs.readFileSync(path.join(__dirname, '../../tizen-app/index.html'), 'utf8');
    assert.ok(/id="meta-more"[^>]*>\s*<div[^>]*id="meta-plot"[^>]*><\/div>\s*<dl[^>]*id="meta-people"/.test(html));
    var css = fs.readFileSync(path.join(__dirname, '../../tizen-app/css/style.css'), 'utf8');
    assert.ok(!/eight lines/.test(css), 'the plot has no height of its own any more');
});
