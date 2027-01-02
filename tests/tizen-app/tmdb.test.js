/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #237: posters and details from The Movie Database for videos that
 * have none next to them, with the viewer's own API key. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
var SRC = fs.readFileSync(path.join(APP, 'js/tmdb.js'), 'utf8');

/* tmdb.js with a TMDB that answers from `routes`: { '/search/movie': fn(params) → json | { status } }.
 * Returns { Tmdb, calls, store }. */
function load(opts) {
    opts = opts || {};
    var calls = [], store = {};
    var settings = { showMeta: true, tmdbKey: 'a'.repeat(32) };
    Object.keys(opts.settings || {}).forEach(function (k) { settings[k] = opts.settings[k]; });
    function XHR() { this.headers = {}; }
    XHR.prototype.open = function (m, url) { this.url = url; };
    XHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
    XHR.prototype.send = function () {
        var x = this, u = new URL(x.url), params = {};
        u.searchParams.forEach(function (v, k) { params[k] = v; });
        var route = u.pathname.replace(/^\/3/, '');
        calls.push({ route: route, params: params, headers: x.headers });
        var handler = (opts.routes || {})[route];
        var out = handler ? handler(params) : { status: 404 };
        setTimeout(function () {
            if (out && out.status) { x.status = out.status; x.responseText = '{}'; }
            else { x.status = 200; x.responseText = JSON.stringify(out); }
            x.onload();
        }, 0);
    };
    var sandbox = {
        module: { exports: {} },
        Settings: { get: function (k) { return settings[k]; }, set: function (k, v) { settings[k] = v; } },
        I18n: { current: function () { return opts.language || 'en'; } },
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem: function (k, v) { store[k] = String(v); },
            removeItem: function (k) { delete store[k]; }
        },
        XMLHttpRequest: XHR,
        setTimeout: setTimeout, clearTimeout: clearTimeout, Date: Date, URL: URL
    };
    if (opts.networkAccess) sandbox.NetworkAccess = opts.networkAccess;
    if (opts.log) sandbox.Debug = { net: function (m) { opts.log.push(m); } };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return { Tmdb: sandbox.module.exports, calls: calls, store: store, settings: settings };
}
function plain(o) { return JSON.parse(JSON.stringify(o)); }

var Tmdb = load().Tmdb;

/* ── What a file name says ──────────────────────────────────────────── */

test('a release name is a film with a year', function () {
    assert.deepStrictEqual(plain(Tmdb.guess('Heat.1995.1080p.BluRay.x264-GRP.mkv')),
        { kind: 'movie', title: 'Heat', year: 1995, season: null, episode: null });
    assert.deepStrictEqual(plain(Tmdb.guess('The Grand Budapest Hotel (2014).mp4')),
        { kind: 'movie', title: 'The Grand Budapest Hotel', year: 2014, season: null, episode: null });
    assert.strictEqual(Tmdb.guess('Inception 2010 2160p UHD BluRay REMUX HDR HEVC.mkv').title, 'Inception');
    // "(Genre) Title (Year)": the genre in front is not part of the title (issue #226).
    assert.deepStrictEqual(plain(Tmdb.guess('(Action) Sample Movie (2019).mkv')),
        { kind: 'movie', title: 'Sample Movie', year: 2019, season: null, episode: null });
    assert.strictEqual(Tmdb.guess('(Sci-Fi) Blade Runner 2049 (2017).mkv').title, 'Blade Runner 2049');
    assert.strictEqual(Tmdb.guess('Amélie.2001.FRENCH.720p.mkv').title, 'Amélie');
});

test('a year that is the title, or lies in the future, stays in the title', function () {
    var a = Tmdb.guess('2001.A.Space.Odyssey.1968.1080p.mkv');
    assert.strictEqual(a.title, '2001 A Space Odyssey'); assert.strictEqual(a.year, 1968);
    var b = Tmdb.guess('1917.2019.1080p.WEB-DL.mkv');
    assert.strictEqual(b.title, '1917'); assert.strictEqual(b.year, 2019);
    var c = Tmdb.guess('Blade.Runner.2049.2017.mkv');
    assert.strictEqual(c.title, 'Blade Runner 2049'); assert.strictEqual(c.year, 2017);
    var d = Tmdb.guess('Blade Runner 2049 1080p.mkv');
    assert.strictEqual(d.title, 'Blade Runner 2049'); assert.strictEqual(d.year, null);
});

test('a film without a year is searched by its title; junk after it is dropped', function () {
    var g = Tmdb.guess('Spirited_Away_720p_x265.mkv');
    assert.strictEqual(g.kind, 'movie'); assert.strictEqual(g.title, 'Spirited Away'); assert.strictEqual(g.year, null);
    assert.strictEqual(Tmdb.guess('[Group] Your Name [1080p][ABCD1234].mkv').title, 'Your Name');
});

test('an episode names its show, season and episode', function () {
    assert.deepStrictEqual(plain(Tmdb.guess('Dark.S01E03.1080p.WEB.mkv')),
        { kind: 'tv', title: 'Dark', year: null, season: 1, episode: 3 });
    assert.deepStrictEqual(plain(Tmdb.guess('One Hundred Years of Solitude - S01E02 - It\'s Like an Earthquake.mkv')),
        { kind: 'tv', title: 'One Hundred Years of Solitude', year: null, season: 1, episode: 2 });
    var g = Tmdb.guess('The.Office.(2005).2x07.mkv');
    assert.strictEqual(g.title, 'The Office'); assert.strictEqual(g.year, 2005);
    assert.strictEqual(g.season, 2); assert.strictEqual(g.episode, 7);
    assert.strictEqual(Tmdb.guess('Show Season 3 Episode 11.mkv').episode, 11);
});

test('an episode named only by its number takes the show from its folder', function () {
    var g = Tmdb.guess('S02E05.mkv', '/opt/media/USBDriveA1/Series/Breaking Bad (2008)/Season 2');
    assert.deepStrictEqual(plain(g), { kind: 'tv', title: 'Breaking Bad', year: 2008, season: 2, episode: 5 });
    assert.strictEqual(Tmdb.guess('s01e01 - Pilot.mkv', 'TV\\Severance\\Staffel 1').title, 'Severance');
    assert.strictEqual(Tmdb.guess('S01E01.mkv', ''), null);
});

test('a name that says nothing is not searched for', function () {
    assert.strictEqual(Tmdb.guess('01.mkv'), null);
    assert.strictEqual(Tmdb.guess('VTS_01_1.VOB') && Tmdb.guess('VTS_01_1.VOB').kind, 'movie');   // a guess; TMDB will not know it
    assert.strictEqual(Tmdb.guess('ab.mkv'), null);
    assert.strictEqual(Tmdb.guess('[720p].mkv'), null);
});

/* ── Shaping the answers ────────────────────────────────────────────── */

var HEAT = { id: 949, title: 'Heat', release_date: '1995-12-15', overview: 'Obsessive master thief…',
             vote_average: 7.92, poster_path: '/heat.jpg' };

test('with a year, the result of that year is taken; a film of another year is no match', function () {
    var results = [{ id: 1, title: 'Heat', release_date: '2013-06-27' }, HEAT];
    assert.strictEqual(Tmdb.pickResult(results, { kind: 'movie', title: 'Heat', year: 1995 }).id, 949);
    assert.strictEqual(Tmdb.pickResult(results, { kind: 'movie', title: 'Heat', year: 1972 }), null);
    assert.strictEqual(Tmdb.pickResult(results, { kind: 'movie', title: 'Heat', year: null }).id, 1);
    assert.strictEqual(Tmdb.pickResult([], { kind: 'movie', title: 'Heat', year: null }), null);
});

test('a hit becomes what the panel paints', function () {
    var hit = Tmdb.fromSearch(HEAT, 'movie');
    Tmdb.addDetails(hit, { runtime: 170, genres: [{ name: 'Crime' }, { name: 'Drama' }],
        credits: { cast: [{ name: 'Al Pacino' }, { name: 'Robert De Niro' }],
                   crew: [{ job: 'Producer', name: 'Art Linson' }, { job: 'Director', name: 'Michael Mann' }] } });
    var m = plain(Tmdb.toMeta(hit, { kind: 'movie', season: null, episode: null }, null));
    assert.deepStrictEqual(m, {
        title: 'Heat', show: '', season: null, episode: null, year: 1995, plot: 'Obsessive master thief…',
        genres: ['Crime', 'Drama'], cast: ['Al Pacino', 'Robert De Niro'], directors: ['Michael Mann'],
        runtime: 170, rating: '7.9', age: '', art: 'https://image.tmdb.org/t/p/w342/heat.jpg', source: 'TMDB'
    });
});

test('an episode shows its own title and plot under the show\'s name', function () {
    var hit = Tmdb.fromSearch({ id: 70523, name: 'Dark', first_air_date: '2017-12-01', overview: 'A missing child…',
                                vote_average: 8.4, poster_path: '/dark.jpg' }, 'tv');
    var g = { kind: 'tv', season: 1, episode: 3 };
    var m = Tmdb.toMeta(hit, g, { name: 'Past and Present', overview: 'It is 1986…', air_date: '2017-12-01', runtime: 45, vote_average: 8.1 });
    assert.strictEqual(m.title, 'Past and Present'); assert.strictEqual(m.show, 'Dark');
    assert.strictEqual(m.season, 1); assert.strictEqual(m.episode, 3);
    assert.strictEqual(m.plot, 'It is 1986…'); assert.strictEqual(m.runtime, 45); assert.strictEqual(m.rating, '8.1');
    // TMDB knows the show but not this episode: the show's own details stand in.
    var n = Tmdb.toMeta(hit, g, null);
    assert.strictEqual(n.title, 'Dark'); assert.strictEqual(n.plot, 'A missing child…');
});

/* ── Asking TMDB ────────────────────────────────────────────────────── */

function later(ms) { return new Promise(function (r) { setTimeout(r, ms || 20); }); }

test('nothing is asked without a key, with the setting off, or with the network closed', async function () {
    var none = load({ settings: { tmdbKey: '' } });
    assert.strictEqual(none.Tmdb.enabled(), false);
    var off = load({ settings: { showMeta: false } });
    assert.strictEqual(off.Tmdb.enabled(), false);
    var closed = load({ networkAccess: { allows: function () { return false; } } });
    assert.strictEqual(closed.Tmdb.enabled(), false);
    var got = 'unset';
    none.Tmdb.thumb(none.Tmdb.guess('Heat.1995.mkv'), function (u) { got = u; });
    await later();
    assert.strictEqual(got, '');
    assert.strictEqual(none.calls.length, 0);
});

test('the panel\'s poster for a video with its own details costs no search beyond the row\'s', async function () {
    var t = load({ routes: { '/search/movie': function () { return { results: [HEAT] }; } } });
    var g = t.Tmdb.guess('Heat.1995.1080p.mkv'), urls = [];
    t.Tmdb.thumb(g, function (u) { urls.push(u); });
    await later();
    t.Tmdb.poster(g, function (u) { urls.push(u); });
    await later();
    assert.deepStrictEqual(urls, ['https://image.tmdb.org/t/p/w185/heat.jpg', 'https://image.tmdb.org/t/p/w342/heat.jpg']);
    assert.strictEqual(t.calls.length, 1);
});

test('a row\'s poster costs one search, once: the answer is kept, also across a restart', async function () {
    var routes = { '/search/movie': function () { return { results: [HEAT] }; } };
    var t = load({ routes: routes });
    var g = t.Tmdb.guess('Heat.1995.1080p.mkv'), urls = [];
    t.Tmdb.thumb(g, function (u) { urls.push(u); });
    t.Tmdb.thumb(g, function (u) { urls.push(u); });        // the same film twice in a folder
    await later();
    t.Tmdb.thumb(g, function (u) { urls.push(u); });
    await later();
    assert.deepStrictEqual(urls, ['https://image.tmdb.org/t/p/w185/heat.jpg', 'https://image.tmdb.org/t/p/w185/heat.jpg',
                                  'https://image.tmdb.org/t/p/w185/heat.jpg']);
    assert.strictEqual(t.calls.length, 1);
    assert.strictEqual(t.calls[0].params.query, 'Heat');
    assert.strictEqual(t.calls[0].params.year, '1995');
    assert.strictEqual(t.calls[0].params.api_key, 'a'.repeat(32));
    await later(1700);                                     // the store is written a moment later
    assert.ok(/"poster":"\/heat\.jpg"/.test(t.store.tessel_tmdb_v1 || ''), 'kept on the TV');
});

test('a film TMDB does not know is not asked for again', async function () {
    var t = load({ routes: { '/search/movie': function () { return { results: [] }; },
                             '/search/tv':    function () { return { results: [] }; } } });
    var g = t.Tmdb.guess('Holiday Video Of Us.mkv'), n = 0;
    t.Tmdb.thumb(g, function (u) { assert.strictEqual(u, ''); n++; });
    await later();
    t.Tmdb.thumb(g, function (u) { assert.strictEqual(u, ''); n++; });
    await later();
    assert.strictEqual(n, 2);
    // No year and no S01E01: it was tried as a film, then as a series, and that was it.
    assert.deepStrictEqual(t.calls.map(function (c) { return c.route; }), ['/search/movie', '/search/tv']);
});

test('the panel asks for the details once, and for an episode its own page', async function () {
    var t = load({ language: 'nl-NL', routes: {
        '/search/tv': function () { return { results: [{ id: 70523, name: 'Dark', first_air_date: '2017-12-01', poster_path: '/dark.jpg' }] }; },
        '/tv/70523':  function () { return { genres: [{ name: 'Drama' }], created_by: [{ name: 'Baran bo Odar' }],
                                             episode_run_time: [50], credits: { cast: [{ name: 'Louis Hofmann' }] } }; },
        '/tv/70523/season/1/episode/3': function () { return { name: 'Gisteren en vandaag', overview: 'Het is 1986…', runtime: 45 }; }
    } });
    var g = t.Tmdb.guess('Dark.S01E03.mkv'), metas = [];
    t.Tmdb.details(g, function (m) { metas.push(m); });
    await later(40);
    t.Tmdb.details(g, function (m) { metas.push(m); });
    await later(40);
    assert.strictEqual(metas.length, 2);
    assert.strictEqual(metas[0].title, 'Gisteren en vandaag');
    assert.strictEqual(metas[0].show, 'Dark');
    assert.deepStrictEqual(plain(metas[0].directors), ['Baran bo Odar']);
    assert.deepStrictEqual(plain(metas[1]), plain(metas[0]));
    assert.deepStrictEqual(t.calls.map(function (c) { return c.route; }),
        ['/search/tv', '/tv/70523', '/tv/70523/season/1/episode/3']);
    assert.strictEqual(t.calls[0].params.language, 'nl-NL');
});

test('a refused key stops the asking; a failed connection is tried again later', async function () {
    var t = load({ routes: { '/search/movie': function () { return { status: 401 }; } } });
    t.Tmdb.thumb(t.Tmdb.guess('Heat.1995.mkv'), function () {});
    await later();
    t.Tmdb.thumb(t.Tmdb.guess('Ronin.1998.mkv'), function () {});
    await later();
    assert.strictEqual(t.calls.length, 1, 'no second request with a key TMDB turned down');
    t.Tmdb.keyChanged();
    t.Tmdb.thumb(t.Tmdb.guess('Ronin.1998.mkv'), function () {});
    await later();
    assert.strictEqual(t.calls.length, 2);

    var down = load({ routes: { '/search/movie': function () { return { status: 503 }; } } });
    down.Tmdb.thumb(down.Tmdb.guess('Heat.1995.mkv'), function () {});
    await later();
    down.Tmdb.thumb(down.Tmdb.guess('Heat.1995.mkv'), function () {});
    await later();
    assert.strictEqual(down.calls.length, 2, 'an error is not kept as "not found"');
});

test('the long read access token goes in a header, the short key in the address', async function () {
    var token = 'eyJhbGciOiJIUzI1NiJ9.' + 'x'.repeat(60) + '.sig';
    assert.strictEqual(Tmdb.plausibleKey(token), true);
    assert.strictEqual(Tmdb.plausibleKey('0123456789abcdef0123456789ABCDEF'), true);
    assert.strictEqual(Tmdb.plausibleKey('0123456789abcdef'), false);
    var t = load({ settings: { tmdbKey: token }, routes: { '/configuration': function () { return { images: {} }; } } });
    var err = 'unset';
    t.Tmdb.test(token, function (e) { err = e; });
    await later();
    assert.strictEqual(err, null);
    assert.strictEqual(t.calls[0].headers.Authorization, 'Bearer ' + token);
    assert.strictEqual(t.calls[0].params.api_key, undefined);
});

/* ── In the folder list ─────────────────────────────────────────────── */

test('a video is matched with what to ask TMDB, and keeps its own files', function () {
    var sandbox = {
        module: { exports: {} },
        Settings: { get: function (k) { return k === 'showMeta'; } },
        FileTypes: require('../../tizen-app/js/filetypes.js'),
        Tmdb: { enabled: function () { return true; }, guess: Tmdb.guess }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(APP, 'js/media-meta.js'), 'utf8'), sandbox);
    var meta = sandbox.module.exports.forFolder(
        ['Heat.1995.mkv', 'Ronin.1998.mkv', 'Ronin.1998.nfo', 'Alien.1979.mkv', 'Alien.1979-poster.jpg', 'notes.txt'], '/Films');
    assert.strictEqual(meta.of('Heat.1995.mkv').tmdb.title, 'Heat');
    // Read first; asked about only when it turns out to say nothing (media-meta.test.js).
    assert.strictEqual(meta.of('Ronin.1998.mkv').info, 'Ronin.1998.nfo');
    assert.strictEqual(meta.of('Ronin.1998.mkv').tmdb.title, 'Ronin');
    // Its own poster stays; only the details come from TMDB.
    assert.strictEqual(meta.of('Alien.1979.mkv').art, 'Alien.1979-poster.jpg');
    assert.strictEqual(meta.of('Alien.1979.mkv').tmdb.year, 1979);
    assert.strictEqual(meta.of('notes.txt'), null);
});

test('the page loads tmdb.js before media-meta.js, and the settings row explains itself', function () {
    var html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
    var a = html.indexOf('<script src="js/tmdb.js">'), b = html.indexOf('<script src="js/media-meta.js">');
    assert.ok(a > 0 && a < b);
    assert.ok(/id="tmdb-key"/.test(html) && /id="tmdb-save"/.test(html));
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    assert.ok(/not endorsed or certified by TMDB/.test(en['settings.desc.tmdbKey']), 'the notice TMDB asks for');
});

/* Issue #226: a DLNA list showed no details, and nothing said why. */
test('saving the key asks again for what was not found', async function () {
    var found = false;
    var t = load({ routes: { '/search/movie': function () {
        return { results: found ? [{ id: 949, title: 'Heat', release_date: '1995-12-15' }] : [] };
    } } });
    var g = t.Tmdb.guess('Heat (1995).mkv'), hits = [];
    t.Tmdb.thumb(g, function () {});
    await later();
    found = true;
    t.Tmdb.thumb(g, function () {});
    await later();
    assert.strictEqual(t.calls.length, 1, 'a "not found" is kept for a week');
    t.Tmdb.keyChanged();
    t.Tmdb.details(g, function (m) { hits.push(m); });
    await later();
    await later();
    assert.strictEqual(t.calls[1].route, '/search/movie', 'and asked again once the key is saved');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0] && hits[0].title, 'Heat');
});

test('the debug log says what was searched, what came back and why nothing is asked', async function () {
    var log = [];
    var t = load({ log: log, routes: { '/search/movie': function (p) {
        return { results: p.query === 'Heat' ? [{ id: 949, title: 'Heat', release_date: '1995-12-15' }] : [] };
    } } });
    t.Tmdb.thumb(t.Tmdb.guess('Heat (1995).mkv'), function () {});
    t.Tmdb.thumb(t.Tmdb.guess('No Such Film (2001).mkv'), function () {});
    await later();
    await later();
    assert.ok(log.some(function (l) { return /search movie "Heat" \(1995\), en: 1 results, took movie 949 "Heat"/.test(l); }), log.join('\n'));
    assert.ok(log.some(function (l) { return /search movie "No Such Film" \(2001\), en: 0 results, none fits/.test(l); }), log.join('\n'));
    t.Tmdb.thumb(t.Tmdb.guess('No Such Film (2001).mkv'), function () {});
    assert.ok(log.some(function (l) { return /"No Such Film" \(2001\): not found when last asked/.test(l); }), log.join('\n'));

    var off = [];
    var none = load({ log: off, settings: { tmdbKey: '' } });
    none.Tmdb.thumb(none.Tmdb.guess('Heat (1995).mkv'), function () {});
    none.Tmdb.thumb(none.Tmdb.guess('Ronin (1998).mkv'), function () {});
    assert.deepStrictEqual(off, ['[tmdb] not asking: no key']);
});

/* ── Issue #226: a key TMDB refuses shows, and TMDB's pictures first ── */
test('a refused key is known as refused, from a search or from the test of the saved key', async function () {
    var t = load({ routes: { '/search/movie': function () { return { status: 401 }; } } });
    assert.strictEqual(t.Tmdb.keyRefused(), false);
    t.Tmdb.thumb(t.Tmdb.guess('Heat.1995.mkv'), function () {});
    await later();
    assert.strictEqual(t.Tmdb.keyRefused(), true);
    t.Tmdb.keyChanged();
    assert.strictEqual(t.Tmdb.keyRefused(), false, 'another key gets its chance');

    var s = load({ routes: { '/configuration': function () { return { status: 401 }; } } });
    var errs = [];
    // A key that is only tried, not the saved one, says nothing about the saved one.
    s.Tmdb.test('b'.repeat(32), function (e) { errs.push(e && e.status); });
    await later();
    assert.strictEqual(s.Tmdb.keyRefused(), false);
    s.Tmdb.test(s.settings.tmdbKey, function (e) { errs.push(e && e.status); });
    await later();
    assert.deepStrictEqual(errs, [401, 401]);
    assert.strictEqual(s.Tmdb.keyRefused(), true);
});

test('a key with a hyphen, or too short, is not a TMDB key', function () {
    assert.strictEqual(Tmdb.plausibleKey('0123456789abcdef0123456789abcdef'), true);
    assert.strictEqual(Tmdb.plausibleKey('0123456789abcdef-123456789abcdef'), false);
    assert.strictEqual(Tmdb.plausibleKey('0123456789abcdef0123456789abcde'), false);
    assert.strictEqual(Tmdb.plausibleKey('eyJhbGciOiJIUzI1NiJ9.' + 'x'.repeat(60) + '.si-g_1'), true);
});

test('a wide card gets TMDB\'s wide picture, the poster where there is none, at no extra search', async function () {
    var t = load({ routes: { '/search/movie': function (p) {
        return { results: p.query === 'Heat'
            ? [{ id: 949, title: 'Heat', release_date: '1995-12-15', poster_path: '/heat.jpg', backdrop_path: '/heat-wide.jpg' }]
            : p.query === 'Ronin' ? [{ id: 8195, title: 'Ronin', release_date: '1998-09-25', poster_path: '/ronin.jpg' }] : [] };
    } } });
    var got = [];
    t.Tmdb.thumb(t.Tmdb.guess('Heat (1995).mkv'), function () {});
    await later();
    t.Tmdb.wide(t.Tmdb.guess('Heat (1995).mkv'), function (u) { got.push(u); });
    t.Tmdb.wide(t.Tmdb.guess('Ronin (1998).mkv'), function (u) { got.push(u); });
    t.Tmdb.wide(t.Tmdb.guess('Nothing Like It (1990).mkv'), function (u) { got.push(u); });
    await later();
    assert.deepStrictEqual(got, ['https://image.tmdb.org/t/p/w780/heat-wide.jpg',
                                 'https://image.tmdb.org/t/p/w342/ronin.jpg', '']);
    assert.deepStrictEqual(t.calls.map(function (c) { return c.params.query; }), ['Heat', 'Ronin', 'Nothing Like It']);
});

test('an answer kept by an older version is asked for its wide picture once', async function () {
    var t = load({ routes: { '/movie/949': function () { return { id: 949, backdrop_path: '/heat-wide.jpg' }; } } });
    var g = t.Tmdb.guess('Heat (1995).mkv');
    // What 1.67 kept: a hit without a word on a wide picture.
    var kept = {};
    kept['movie|heat|1995|en'] = { at: Date.now(), hit: { kind: 'movie', id: 949, title: 'Heat', year: 1995, poster: '/heat.jpg' } };
    t.store.tessel_tmdb_v1 = JSON.stringify(kept);
    var got = [];
    t.Tmdb.wide(g, function (u) { got.push(u); });
    await later();
    t.Tmdb.wide(g, function (u) { got.push(u); });
    await later();
    assert.deepStrictEqual(got, ['https://image.tmdb.org/t/p/w780/heat-wide.jpg', 'https://image.tmdb.org/t/p/w780/heat-wide.jpg']);
    assert.deepStrictEqual(t.calls.map(function (c) { return c.route; }), ['/movie/949']);
});

/* ── Issue #294: the series' name in the file name twice ────────────── */

test('a numbered film with its series named before and after the number is searched with the name once', function () {
    assert.deepStrictEqual(plain(Tmdb.guess('Example Saga - (01) Example Saga - The First Part (2001).mkv')),
        { kind: 'movie', title: 'Example Saga The First Part', year: 2001, season: null, episode: null });
    assert.strictEqual(Tmdb.guess('Example.Saga.[02].example saga.The.Second.Part.2003.1080p.mkv').title, 'example saga The Second Part');
    // Named once, the series stays: "The First Part" alone could be any film.
    assert.strictEqual(Tmdb.guess('Example Saga - (01) The First Part (2001).mkv').title, 'Example Saga The First Part');
    // Only whole words count as the same name…
    assert.strictEqual(Tmdb.guess('Star - (01) Stardust (2007).mkv').title, 'Star Stardust');
    // …and only with a number in between: this is a title.
    assert.strictEqual(Tmdb.guess('Tora! Tora! Tora! (1970).mkv').title, 'Tora! Tora! Tora!');
    // The first film, named like its series.
    assert.strictEqual(Tmdb.guess('Example Saga - (01) Example Saga (2001).mkv').title, 'Example Saga');
    assert.strictEqual(Tmdb.guess('Example Saga - (01) Example Saga.mkv').title, 'Example Saga Example Saga', 'with nothing after it, it is left alone');
    // The genre in front still goes first.
    assert.strictEqual(Tmdb.guess('(Fantasy) Example Saga - (03) Example Saga - The End (2005).mkv').title, 'Example Saga The End');
});

test('a name that starts with the same words twice is searched as it is, and with them once when that finds nothing', async function () {
    var g = Tmdb.guess('Example Saga - Example Saga - The First Part (2001).mkv');
    assert.strictEqual(g.title, 'Example Saga Example Saga The First Part');
    assert.strictEqual(g.alt, 'Example Saga The First Part');
    assert.strictEqual(Tmdb.guess('Tora! Tora! Tora! (1970).mkv').alt, 'Tora! Tora!');
    assert.strictEqual(Tmdb.guess('New York New York (1977).mkv').alt, undefined, 'nothing would be left but the repeat');
    assert.strictEqual(Tmdb.guess('Heat (1995).mkv').alt, undefined);

    var hit = { results: [{ id: 7, title: 'Example Saga: The First Part', release_date: '2001-05-01', poster_path: '/saga.jpg' }] };
    var t = load({ routes: { '/search/movie': function (p) { return p.query === 'Example Saga The First Part' ? hit : { results: [] }; } } });
    var got = [];
    t.Tmdb.thumb(t.Tmdb.guess('Example Saga - Example Saga - The First Part (2001).mkv'), function (u) { got.push(u); });
    await new Promise(function (r) { setTimeout(r, 30); });
    assert.deepStrictEqual(got, ['https://image.tmdb.org/t/p/w185/saga.jpg']);
    assert.deepStrictEqual(t.calls.map(function (c) { return c.params.query; }),
        ['Example Saga Example Saga The First Part', 'Example Saga The First Part']);

    // A title that is found as it stands is not asked for twice.
    var tora = load({ routes: { '/search/movie': function () { return { results: [{ id: 1, title: 'Tora! Tora! Tora!', release_date: '1970-09-23', poster_path: '/t.jpg' }] }; } } });
    tora.Tmdb.thumb(tora.Tmdb.guess('Tora! Tora! Tora! (1970).mkv'), function () {});
    await new Promise(function (r) { setTimeout(r, 30); });
    assert.strictEqual(tora.calls.length, 1);
});

/* ── Issue #293: only in the folders that were chosen ───────────────── */

test('a place is a kind, a server and a path, however its slashes are written', function () {
    assert.strictEqual(Tmdb.where('usb', '', '/opt/media/USBDriveA1/Films/'), 'usb||opt/media/USBDriveA1/Films');
    assert.strictEqual(Tmdb.where('smb', 'nas', '\\Films\\Crime'), 'smb|nas|Films/Crime');
    assert.strictEqual(Tmdb.where('dlna', 'uuid:1', ''), 'dlna|uuid:1|');
});

test('with all folders every place is looked up; with chosen ones only those and what lies below', function () {
    var t = load(), T = t.Tmdb;
    var films = T.where('dlna', 'srv', 'Folders/Films');
    assert.strictEqual(T.allows(films), true);
    assert.strictEqual(T.allows(undefined), true);
    t.settings.tmdbScope = 'chosen';
    assert.strictEqual(T.allows(films), false, 'nothing is chosen yet');
    assert.strictEqual(T.allows(undefined), false, 'a place that is not known is not a chosen one');
    assert.strictEqual(T.choose(films, 'NAS/Folders/Films'), true);
    assert.strictEqual(T.allows(films), true);
    assert.strictEqual(T.allows(T.where('dlna', 'srv', 'Folders/Films/Crime')), true);
    assert.strictEqual(T.allows(T.where('dlna', 'srv', 'Folders/Films 2')), false, 'a name that merely starts the same');
    assert.strictEqual(T.allows(T.where('dlna', 'srv', 'Folders/Private')), false);
    assert.strictEqual(T.allows(T.where('dlna', 'srv', 'All videos')), false, 'another view of the same server');
    assert.strictEqual(T.allows(T.where('dlna', 'other', 'Folders/Films')), false, 'another server');
    assert.strictEqual(T.allows(T.where('smb', 'srv', 'Folders/Films')), false);
    assert.deepStrictEqual(plain(T.chosenFolders()), [{ w: films, n: 'NAS/Folders/Films' }]);
});

test('a folder above chosen ones takes their place; the top of a server covers all of it', function () {
    var t = load({ settings: { tmdbScope: 'chosen' } }), T = t.Tmdb;
    T.choose(T.where('smb', 'nas', '/Films/Crime'), 'Crime');
    T.choose(T.where('smb', 'nas', '/Series'), 'Series');
    assert.strictEqual(T.choose(T.where('smb', 'nas', '/Films/Crime/Heat'), 'Heat'), false, 'it is covered already');
    assert.strictEqual(T.choose(T.where('smb', 'nas', '/Films'), 'Films'), true);
    assert.deepStrictEqual(plain(T.chosenFolders().map(function (f) { return f.n; })), ['Series', 'Films']);
    assert.strictEqual(T.chosenAbove(T.where('smb', 'nas', '/Films/Crime')).n, 'Films');
    T.choose(T.where('smb', 'nas', ''), 'nas');
    assert.deepStrictEqual(plain(T.chosenFolders().map(function (f) { return f.n; })), ['nas']);
    assert.strictEqual(T.allows(T.where('smb', 'nas', '/Anything/At/All')), true);
    // All drives as one, as Settings adds them: a drive is mounted under
    // another name the next time.
    assert.strictEqual(T.allows(T.where('usb', '', '/opt/media/USBDriveB1/Films')), false);
    T.choose(T.where('usb', '', ''), 'USB');
    assert.strictEqual(T.allows(T.where('usb', '', '/opt/media/USBDriveB1/Films')), true);
    assert.strictEqual(T.allows(T.where('usb', '', 'removable_sda1/Films')), true);
    assert.strictEqual(T.allows(T.where('webdav', 'nas', '/Films')), false);
});

test('a folder on a media server is the same folder from the top and through a favourite', function () {
    var t = load({ settings: { tmdbScope: 'chosen' } }), T = t.Tmdb;
    function id(i) { return T.where('dlna', 'srv', '#' + encodeURIComponent(i)); }
    // Chosen from the top of the server: OK held on the row of "Films".
    T.choose(id('F^1/2'), 'NAS/Folders/Films');
    // Listed from the top: the ids walked, then the titles.
    assert.strictEqual(T.allows([id('ROOT'), id('F^1/2'), T.where('dlna', 'srv', 'Folders/Films')].join('\n')), true);
    // Opened as a favourite: it starts at the folder itself.
    assert.strictEqual(T.allows(id('F^1/2')), true);
    // A favourite below it, which knows what lies above it, and a folder below that.
    assert.strictEqual(T.allows([id('ROOT'), id('F^1/2'), id('CRIME'), id('HEAT')].join('\n')), true);
    // The same film under another view of the server, and a folder beside it.
    assert.strictEqual(T.allows([id('ALL'), T.where('dlna', 'srv', 'All videos')].join('\n')), false);
    assert.strictEqual(T.allows([id('ROOT'), id('PRIVATE'), T.where('dlna', 'srv', 'Folders/Private')].join('\n')), false);
    assert.strictEqual(T.allows(id('F^1/2') .replace('|srv|', '|other|')), false, 'another server');
    // The row of the chosen folder knows itself, and one below it its parent.
    assert.strictEqual(T.chosenAbove([id('F^1/2'), id('ROOT')].join('\n')).w, id('F^1/2'));
    assert.strictEqual(T.chosenAbove([id('CRIME'), id('ROOT'), id('F^1/2')].join('\n')).n, 'NAS/Folders/Films');

    var Favorites = require('../../tizen-app/js/favorites.js');
    var kept = {};
    var favs = Favorites.create({ getItem: function (k) { return kept[k] || null; }, setItem: function (k, v) { kept[k] = v; } });
    var base = { kind: 'dlna', srv: 'srv', srvName: 'NAS', control: 'http://nas:8895/control' };
    function fav(path, name, up) { var f = { path: path, name: name }; Object.keys(base).forEach(function (k) { f[k] = base[k]; }); if (up) f.up = up; return f; }
    // Pinned with what lies above it; pinning it again does not change it.
    assert.deepStrictEqual(favs.add(fav('CRIME', 'Crime', ['ROOT', 'F^1/2'])).up, ['ROOT', 'F^1/2']);
    // One pinned by an older version has none, and learns them when it is seen from the top.
    var old = favs.add(fav('OLD', 'Old'));
    assert.strictEqual(old.up, undefined);
    assert.strictEqual(favs.ancestry('srv', 'OLD', ['ROOT', 'F^1/2']), true);
    assert.strictEqual(favs.ancestry('srv', 'OLD', ['ROOT', 'F^1/2']), false, 'written once');
    assert.deepStrictEqual(favs.get(old.id).up, ['ROOT', 'F^1/2']);
    assert.strictEqual(favs.ancestry('other', 'OLD', ['X']), false);
    // A folder at the top has none above it, and says so.
    assert.deepStrictEqual(favs.add(fav('TOP', 'Top', [])).up, []);

    var dlna = fs.readFileSync(path.join(APP, 'js/dlna.js'), 'utf8');
    assert.ok(/li\.dataset\.lookup = idPlace\(e\.id\) \+ '\\n' \+ place;/.test(dlna), 'a row is chosen by its id');
    assert.ok(/topKnown = Array\.isArray\(fav\.up\);/.test(dlna) && /Favorites\.ancestry\(srvKey, e\.id, ids\)/.test(dlna));
});

test('taking a folder off the list also drops the answers that were kept', async function () {
    var t = load({ settings: { tmdbScope: 'chosen' },
                   routes: { '/search/movie': function () { return { results: [{ id: 949, title: 'Heat', release_date: '1995-12-15', poster_path: '/heat.jpg' }] }; } } });
    var T = t.Tmdb, w = T.where('usb', '', '/opt/media/USBDriveA1/Films');
    T.choose(w, 'USB/Films');
    var got = [];
    T.thumb(T.guess('Heat (1995).mkv'), function (u) { got.push(u); });
    await new Promise(function (r) { setTimeout(r, 20); });
    assert.strictEqual(got.length, 1);
    assert.strictEqual(T.unchoose(w), true);
    assert.strictEqual(T.chosenFolders().length, 0);
    assert.strictEqual(T.unchoose(w), false);
    // Asked again, not answered from what was kept.
    T.thumb(T.guess('Heat (1995).mkv'), function (u) { got.push(u); });
    await new Promise(function (r) { setTimeout(r, 20); });
    assert.strictEqual(t.calls.length, 2);
});

test('a folder can be added from Settings: whole, or by going to it and holding OK there', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var picker = app.slice(app.indexOf('function openTmdbFoldersPicker()'), app.indexOf('function tmdbWholePlaces()'));
    assert.ok(/code: 'drive',  name: I18n\.t\('tmdbScope\.addOnDrive'\)/.test(picker) && /code: 'server', name: I18n\.t\('tmdbScope\.addOnServer'\)/.test(picker));
    assert.ok(/if \(what === 'drive'\) openBrowserAtRoot\(\); else Servers\.openBrowser\(\);/.test(picker));
    // On the way there OK held on a folder offers it, also with "All folders" set; Home and Settings end that.
    assert.ok(/if \(!tmdbChoosing && !\(Tmdb\.chosenOnly\(\) && Tmdb\.enabled\(\)\)\) return null;/.test(app));
    assert.ok(/function backToHome\(\) \{\s*tmdbChoosing = false;/.test(app) && /function openSettings\(group\) \{\s*tmdbChoosing = false;/.test(app));
    // A drive in the list of drives, and a server in the list of servers, can be chosen whole.
    assert.ok(/li\.dataset\.lookup = usbLookupAt\(r\.fullPath\);/.test(app));
    var servers = fs.readFileSync(path.join(APP, 'js/servers.js'), 'utf8');
    assert.ok(/li\.dataset\.lookup = Tmdb\.where\(s\.kind, s\.id, ''\);/.test(servers));
});

test('the settings have the two rows, with their texts in English and German', function () {
    var html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
    assert.ok(/data-action="setting-tmdb-scope"/.test(html) && /data-action="setting-tmdb-folders"/.test(html));
    ['en', 'de-DE'].forEach(function (l) {
        var texts = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/' + l + '.json'), 'utf8'));
        ['settings.tmdbScope', 'settings.desc.tmdbScope', 'settings.tmdbFolders', 'settings.desc.tmdbFolders',
         'tmdbScope.all', 'tmdbScope.chosen', 'tmdbScope.menuOn', 'tmdbScope.menuOff', 'tmdbScope.menuInside', 'tmdbScope.howTo']
            .forEach(function (k) { assert.ok(texts[k], l + ' ' + k); });
    });
});
