/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* "Find subtitles online" (online-subs.js), against a stand-in for
 * OpenSubtitles.com that answers in the shape its API documents. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var APP    = path.join(__dirname, '../../tizen-app');
var SubMatch = require(APP + '/js/sub-match.js');

function read(f) { return fs.readFileSync(path.join(APP, f), 'utf8'); }

/* routes: [[/regexp on "METHOD url"/, fn(request) → { status, json | bytes }]] */
function load(opts) {
    opts = opts || {};
    var asked = [], aborted = [], settings = { openSubtitlesKey: 'k'.repeat(32) };
    for (var k in opts.settings) settings[k] = opts.settings[k];
    function XHR() { this.headers = {}; }
    XHR.prototype.open = function (m, u) { this.method = m; this.url = u; };
    XHR.prototype.abort = function () { this.aborted = true; aborted.push(this.url); };
    XHR.prototype.setRequestHeader = function (n, v) { this.headers[n] = v; };
    XHR.prototype.send = function (body) {
        var x = this, line = x.method + ' ' + x.url;
        asked.push({ line: line, headers: x.headers, body: body ? JSON.parse(body) : null });
        setImmediate(function () {
            if (x.aborted || (opts.hangs && opts.hangs.test(line))) return;
            var hit = (opts.routes || []).filter(function (r) { return r[0].test(line); })[0];
            if (!hit) { x.onerror(); return; }
            var a = hit[1](asked[asked.length - 1]);
            x.status = a.status || 200;
            x.responseText = a.json ? JSON.stringify(a.json) : '';
            x.response = a.bytes ? new Uint8Array(Buffer.from(a.bytes)).buffer : null;
            x.onload();
        });
    };
    var sb = {
        XMLHttpRequest: XHR, module: { exports: {} }, Uint8Array: Uint8Array, DataView: DataView,
        Settings: { get: function (n) { return settings[n]; } },
        NetworkAccess: { allows: function () { return !opts.offline; } },
        Mp4Subs: opts.file ? { openReader: function (src, cb) { (opts.slowFile ? setImmediate : function (f) { f(); })(function () { cb(null, {
            getSize:   function (c) { c(null, opts.file.length); },
            readRange: function (at, len, c) { c(null, new Uint8Array(opts.file.subarray(at, at + len)).buffer); },
            close:     function () { opts.closed = true; } }); }); } } : undefined
    };
    vm.runInNewContext(read('js/text-decode.js') + '\n' + read('js/tmdb.js').replace(/if \(typeof module[\s\S]*$/, '') + '\n' + read('js/online-subs.js'), sb);
    return { subs: sb.module.exports, asked: asked, aborted: aborted, settings: settings, opts: opts };
}
function plain(x) { return JSON.parse(JSON.stringify(x)); }
function sub(id, lang, release, more) {
    var a = { language: lang, release: release, download_count: 10, moviehash_match: false,
              files: [{ file_id: id, file_name: release + '.srt' }] };
    for (var k in more) a[k] = more[k];
    return { id: String(id), type: 'subtitle', attributes: a };
}

test('the fingerprint: the size and both ends as 64-bit numbers, carried and cut to 64 bits', function () {
    var h = load().subs.movieHash;
    var zero = new ArrayBuffer(65536), ones = new Uint8Array(65536).fill(255).buffer;
    assert.strictEqual(h(131072, zero, zero), '0000000000020000');
    // 16384 numbers of 2^64 - 1 are -16384, on top of the size.
    assert.strictEqual(h(131072, ones, ones), '000000000001c000');
    assert.strictEqual(h(5000000000, zero, zero), ('000000000000000' + (5000000000).toString(16)).slice(-16));
    // Against a sum made with BigInt.
    var a = new Uint8Array(65536), b = new Uint8Array(65536), sum = BigInt(1453852386), i;
    for (i = 0; i < 65536; i++) { a[i] = (i * 197 + 31) & 255; b[i] = (i * 89 + 7) & 255; }
    [a, b].forEach(function (x) { var v = new DataView(x.buffer); for (var j = 0; j < 65536; j += 8) sum += v.getBigUint64(j, true); });
    assert.strictEqual(h(1453852386, a.buffer, b.buffer), ('000000000000000' + (sum & 0xffffffffffffffffn).toString(16)).slice(-16));
});

test('a search is spelled the one way the service answers without a redirect', function () {
    var s = load().subs;
    assert.strictEqual(s.queryString(s.paramsFor('The.X-Files.S05E09.1080p.Bluray.x265-HiQVE.mkv', '', '8E245D9679D31E12', ['pl', 'en'])),
        'episode_number=9&languages=en,pl&moviehash=8e245d9679d31e12&query=the+x-files&season_number=5');
    assert.strictEqual(s.queryString(s.paramsFor('Heat.1995.1080p.BluRay.mkv', '', '', ['en'])), 'languages=en&query=heat+1995');
    // Languages Tessel has one code for and the service two.
    assert.strictEqual(s.paramsFor('Heat.1995.mkv', '', '', ['pt']).languages, 'pt-br,pt-pt');
    assert.strictEqual(s.paramsFor('Heat.1995.mkv', '', '', ['zh']).languages, 'zh-cn,zh-tw');
    // The show's name out of the folder, and the whole name when asked for.
    assert.strictEqual(s.paramsFor('S01E03.mkv', '/Seriale/Dark/Season 1', '', ['en']).query, 'Dark');
    assert.strictEqual(s.paramsFor('Heat.1995.1080p.mkv', '', '', ['en'], 'name').query, 'Heat 1995 1080p');
    assert.strictEqual(s.paramsFor('Heat.1995.1080p.mkv', '', '', ['en'], 'title').query, 'Heat');
    assert.strictEqual(s.paramsFor('Blade.Runner.2049', '', '', ['en'], 'name').query, 'Blade Runner 2049');
});

test('the list: languages as asked for, this very file first, then the closest release', function () {
    var rows = load().subs.rowsFrom({ data: [
        sub(1, 'en', 'Heat.1995.1080p.BluRay.x264-GRP', { moviehash_match: true }),
        sub(2, 'pl', 'Heat.1995.DVDRip.XviD', { download_count: 9000 }),
        sub(3, 'pl', 'Heat.1995.1080p.BluRay.x264-GRP', { download_count: 5 }),
        sub(4, 'pl', 'Heat', { moviehash_match: true }),
        sub(5, 'pl', 'Heat.1995.1080p.BluRay.x264-GRP', { ai_translated: true, download_count: 99999 }),
        sub(3, 'pl', 'the same file again'),
        sub(6, 'pl', 'two halves', { files: [{ file_id: 6 }, { file_id: 7 }] }),
        sub(8, 'pt-BR', 'Heat.1995'),
        { attributes: {} }, {}
    ] }, 'Heat.1995.1080p.BluRay.x264-GRP.mkv', ['pl', 'en', 'pt']);
    assert.deepStrictEqual(plain(rows.map(function (r) { return r.id; })), [4, 3, 2, 5, 1, 8]);
    assert.strictEqual(rows[5].lang, 'pt');
    assert.strictEqual(rows[5].apiLang, 'pt-br');
    assert.deepStrictEqual(plain(load().subs.rowsFrom(null, 'x', ['en'])), []);
});

test('a search reads the fingerprint, sends the key, and tries wider when the title finds nothing', function (t, done) {
    var file = Buffer.alloc(200000, 7), n = 0;
    var l = load({ file: file, routes: [[/GET .*\/subtitles\?/, function () { return { json: { data: n++ > 1 ? [sub(1, 'en', 'Heat')] : [] } }; }]] });
    l.subs.search({ name: 'Heat.1995.1080p.mkv', folder: '', source: 'http://x/f' }, ['en'], function (err, rows) {
        assert.ifError(err);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(l.asked.length, 3);
        assert.ok(/moviehash=[0-9a-f]{16}&query=heat\+1995$/.test(l.asked[0].line), l.asked[0].line);
        assert.ok(/query=heat$/.test(l.asked[1].line), l.asked[1].line);
        assert.ok(/query=heat\+1995\+1080p$/.test(l.asked[2].line), l.asked[2].line);
        assert.strictEqual(l.asked[0].headers['Api-Key'], 'k'.repeat(32));
        assert.ok(/^Tessel v/.test(l.asked[0].headers['X-User-Agent']));
        assert.ok(l.opts.closed);
        done();
    });
});

/* The films are what OpenSubtitles.com really answered for these names. */
function film(title, year, more) { var f = { feature_type: 'Movie', title: title, year: year }; for (var k in more) f[k] = more[k]; return { feature_details: f }; }
function find(name, routes, langs) {
    return new Promise(function (ok) { var l = load({ routes: routes }); l.subs.search({ name: name, folder: '' }, langs || ['pl'], function (e, r) { ok({ err: e, rows: plain(r), asked: l.asked }); }); });
}

test('another film with the same words in its title is left out when this one is there', async function () {
    var r = await find('IN THE GREY.mkv', [[/subtitles/, function () { return { json: { data: [
        sub(1, 'pl', 'The.Grey.2012.480p.BRRip', film('The Grey', 2011)), sub(2, 'pl', 'rx-grey', film('In the Grey', 2026)),
        sub(3, 'pl', 'x', film('They Live in the Grey', 2022))] } }; }]]);
    assert.deepStrictEqual(r.rows.map(function (x) { return x.id; }), [2]);
    assert.strictEqual(r.asked.length, 1);
});

test('a wrong year in the file\'s name is got over by asking without it', async function () {
    var r = await find('(2017) Moonrise kingdom.avi', [
        [/kingdom\+2017/, function () { return { json: { data: [sub(1, 'pl', 'Kingdom.Of.Us', film('Kingdom of Us', 2017))] } }; }],
        [/kingdom$/, function () { return { json: { data: [sub(2, 'pl', 'Moonrise.Kingdom.2012', film('Moonrise Kingdom', 2012)), sub(3, 'pl', 'Moonrise', film('Moonrise', 1948))] } }; }]]);
    assert.deepStrictEqual(r.rows.map(function (x) { return x.id + ':' + x.fit; }), ['2:1']);
    assert.strictEqual(r.rows[0].film, 'Moonrise Kingdom (2012)');
});

test('a translated title: what the service found is shown, and says which film', async function () {
    var r = await find('Kiedy Harry Poznał Sally.mkv', [[/subtitles/, function () { return { json: { data: [sub(1, 'pl', 'WHMS', film('When Harry Met Sally... &amp; Co', 1989))] } }; }]]);
    assert.deepStrictEqual(r.rows.map(function (x) { return x.film; }), ['When Harry Met Sally... & Co (1989)']);
});

test('titles are the same whatever their accents, dots and ampersands; an episode goes by its show', async function () {
    var one = function (f) { return [[/subtitles/, function () { return { json: { data: [sub(1, 'pl', 'x', f)] } }; }]]; };
    assert.strictEqual((await find('Amelie.2001.mkv', one(film('Amélie', 2001)))).rows[0].fit, 2);
    assert.strictEqual((await find('Fast.and.Furious.2009.mkv', one(film('Fast &amp; Furious', 2009)))).rows[0].fit, 2);
    assert.strictEqual((await find('The.X-Files.S05E09.mkv', one(film('Schizogeny', 1998, { parent_title: 'The X-Files' })))).rows[0].fit, 2);
    assert.strictEqual((await find('Heat.1995.mkv', one(film('Heat', 1986)))).rows[0].fit, 1);
});

test('each language is asked for by itself, and the lists stay in the order wanted', async function () {
    var r = await find('Heat.1995.mkv', [[/languages=en/, function () { return { json: { data: [sub(1, 'en', 'a', film('Heat', 1995))] } }; }],
                                         [/languages=pl/, function () { return { json: { data: [sub(2, 'pl', 'b', film('Heat', 1995))] } }; }]], ['pl', 'en']);
    assert.deepStrictEqual(r.rows.map(function (x) { return x.lang; }), ['pl', 'en']);
    assert.strictEqual(r.asked.length, 2);
});

test('one language failing leaves the other\'s list; all failing says so', async function () {
    var pl = [/languages=pl/, function () { return { json: { data: [sub(2, 'pl', 'b', film('Heat', 1995))] } }; }], down = [/languages=/, function () { return { status: 503 }; }];
    var one = await find('Heat.1995.mkv', [pl, down], ['en', 'pl']);
    assert.ok(!one.err && one.rows.length === 1);
    assert.strictEqual((await find('Heat.1995.mkv', [down], ['en', 'pl'])).err.kind, 'net');
});

function later() { return new Promise(function (ok) { setTimeout(ok, 20); }); }
test('a cancelled search ends its requests, asks for nothing more and says nothing', async function () {
    var l = load({ hangs: /subtitles/ }), said = 0;
    var s = l.subs.search({ name: 'Heat.1995.mkv' }, ['pl', 'en'], function () { said++; });
    await later();
    assert.strictEqual(l.asked.length, 2);
    s.cancel(); s.cancel();
    await later();
    assert.strictEqual(l.aborted.length, 2);
    assert.strictEqual(l.asked.length, 2);
    assert.strictEqual(said, 0);
});

test('cancelled while the fingerprint is read, it never asks; cancelled between two tries, it stops there', async function () {
    var a = load({ file: Buffer.alloc(200000, 1), slowFile: true }), said = 0;
    a.subs.search({ name: 'Heat.1995.mkv', source: 'http://x/f' }, ['pl'], function () { said++; }).cancel();
    await later();
    assert.strictEqual(a.asked.length, 0);
    var b = load({ hangs: /query=heat$/, routes: [[/heat\+1995$/, function () { return { json: { data: [] } }; }]] });
    var s = b.subs.search({ name: 'Heat.1995.1080p.mkv' }, ['pl'], function () { said++; });
    await later();
    assert.strictEqual(b.asked.length, 2);
    s.cancel();
    await later();
    assert.strictEqual(b.aborted.length, 1);
    assert.strictEqual(b.asked.length, 2);
    assert.strictEqual(said, 0);
});

test('a subtitle of more than 1 MB is not taken', async function () {
    function dl(n) { return new Promise(function (ok) { load({ routes: [[/download$/, function () { return { json: { link: 'https://dl.example/x' } }; }],
        [/dl\.example/, function () { return { bytes: '00:00:01,000 --> 00:00:02,000\n' + 'a'.repeat(n) }; }]] }).subs.download(1, function (e, g) { ok(!e && !!g); }); }); }
    assert.strictEqual(await dl(500 * 1024), true);
    assert.strictEqual(await dl(1024 * 1024), false);
});

test('a file that can\'t be read in pieces is still searched by name', function (t, done) {
    var l = load({ routes: [[/subtitles/, function () { return { json: { data: [sub(1, 'en', 'Heat')] } }; }]] });
    l.subs.search({ name: 'Heat.1995.mkv', source: 'http://x/f' }, ['en'], function (err, rows) {
        assert.strictEqual(rows.length, 1);
        assert.ok(!/moviehash/.test(l.asked[0].line));
        done();
    });
});

test('a download asks for SRT and decodes what comes', function (t, done) {
    var cp1250 = Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nZa'), Buffer.from([0xbf, 0xf3, 0xb3, 0xe6]), Buffer.from('\n')]);
    var l = load({ routes: [
        [/POST .*\/download$/, function () { return { json: { link: 'https://dl.example/x', remaining: 4 } }; }],
        [/GET https:\/\/dl\.example/, function () { return { bytes: cp1250 }; }]] });
    l.subs.download(42, function (err, got) {
        assert.ifError(err);
        assert.deepStrictEqual(l.asked[0].body, { file_id: 42, sub_format: 'srt' });
        assert.strictEqual(got.remaining, 4);
        assert.ok(/-->/.test(got.text));
        assert.ok(!l.asked[1].headers['Api-Key'], 'the key goes to the API only');
        done();
    });
});

test('what went wrong is told apart', async function () {
    function dl(answer, second) {
        return new Promise(function (ok) {
            load({ routes: [[/download$/, function () { return answer; }], [/dl\.example/, function () { return second; }]] })
                .subs.download(1, function (err) { ok(err); });
        });
    }
    assert.strictEqual((await dl({ status: 403, json: { message: 'You cannot consume this service' } })).kind, 'key');
    assert.strictEqual((await dl({ status: 401, json: { message: 'no token' } })).kind, 'login');
    assert.strictEqual((await dl({ status: 429, json: { message: 'API rate limit exceeded' } })).kind, 'busy');
    assert.strictEqual((await dl({ status: 406, json: { message: 'Invalid file_id' } })).kind, 'net');
    var q = await dl({ status: 406, json: { remaining: -1, message: 'You have downloaded your allowed 5', reset_time_utc: '2026-12-23T23:59:59.000Z' } });
    assert.strictEqual(q.kind, 'quota');
    assert.strictEqual(q.reset, '2026-12-23T23:59:59.000Z');
    // A page instead of a subtitle, and a link that isn't https, are no subtitle.
    assert.ok(await dl({ json: { link: 'https://dl.example/x' } }, { bytes: '<html>sorry</html>' }));
    assert.ok(await dl({ json: { link: 'http://dl.example/x' } }));
});

test('without a key, or with the network blocked, there is nothing to offer', function () {
    assert.strictEqual(load().subs.enabled(), true);
    assert.strictEqual(load({ settings: { openSubtitlesKey: ' ' } }).subs.enabled(), false);
    assert.strictEqual(load({ offline: true }).subs.enabled(), false);
});

test('a saved subtitle is found again as the video\'s own, with its language', function () {
    var name = load().subs.fileName, video = 'Heat.1995.mkv';
    assert.strictEqual(name(video, 'pl', 1), 'Heat.1995.OpenSubtitles.pl.srt');
    assert.strictEqual(name(video, 'pl', 2), 'Heat.1995.OpenSubtitles-2.pl.srt');
    var got = SubMatch.pair([video, 'Other.mkv'], [{ name: name(video, 'pl', 2) }])[video];
    assert.ok(got && got.length === 1 && !got[0].loose);
});

test('the page loads it after tmdb.js, whose reading of names it uses, and the key is explained', function () {
    var html = read('index.html');
    assert.ok(html.indexOf('js/online-subs.js') > html.indexOf('js/tmdb.js'));
    assert.ok(html.indexOf('js/online-subs.js') < html.indexOf('js/app.js'));
    assert.ok(/fingerprint/.test(JSON.parse(read('i18n/en.json'))['settings.desc.osubKey']), 'what is sent is said');
});
