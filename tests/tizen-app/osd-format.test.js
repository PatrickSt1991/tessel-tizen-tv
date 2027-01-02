/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: what the player's bars say about the file. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
var OsdFormat = require(path.join(APP, 'js/osd-format.js'));
var Icons     = require(path.join(APP, 'js/icons.js'));
var HTML      = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

test('the size of the picture as a badge', function () {
    assert.strictEqual(OsdFormat.resolution(3840, 2160), '4K');
    assert.strictEqual(OsdFormat.resolution(3840, 1600), '4K', 'a wide film');
    assert.strictEqual(OsdFormat.resolution(1920, 1080), '1080p');
    assert.strictEqual(OsdFormat.resolution(1920, 800), '1080p', 'a wide film');
    assert.strictEqual(OsdFormat.resolution(1440, 1080), '1080p', '4:3');
    assert.strictEqual(OsdFormat.resolution(1280, 720), '720p');
    assert.strictEqual(OsdFormat.resolution(720, 576), '');
    assert.strictEqual(OsdFormat.resolution(0, 0), '');
    assert.strictEqual(OsdFormat.resolution(undefined, null), '');
});

test('what is left follows the playback speed', function () {
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 1), 120000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 2), 60000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 0.5), 240000);
    assert.strictEqual(OsdFormat.remaining(60000, 180000, 0), 120000, 'no speed: as at 1×');
    assert.strictEqual(OsdFormat.remaining(200000, 180000, 1), 0, 'past the end');
    assert.strictEqual(OsdFormat.remaining(60000, 0, 1), 0, 'a live stream');
});

test('the playhead in per cent, inside the bar', function () {
    assert.strictEqual(OsdFormat.percent(45000, 180000), 25);
    assert.strictEqual(OsdFormat.percent(999999, 180000), 100);
    assert.strictEqual(OsdFormat.percent(-5, 180000), 0);
    assert.strictEqual(OsdFormat.percent(1000, 0), 0);
    assert.strictEqual(OsdFormat.percent(undefined, undefined), 0);
});

/* Issue #226, SteffenM-DE on 1.64.0: thirteen buttons of much the same
 * weight in three groups became one row, playback on the left and the
 * options on the right, with no Stop and with repeat, shuffle and the file
 * info behind More. */
test('the controls sit in one row: playback on the left, the options on the right, each with its action and a drawing', function () {
    var bar = HTML.slice(HTML.indexOf('class="controls"'), HTML.indexOf('id="more-menu"'));
    function actions(group) {
        var from = bar.indexOf('ctrl-group ' + group), to = bar.indexOf('ctrl-group', from + 1);
        var part = bar.slice(from, to < 0 ? bar.length : to), out = [], re = /data-action="([^"]+)"/g, m;
        while ((m = re.exec(part))) out.push(m[1]);
        return out;
    }
    assert.deepStrictEqual(actions('play'),    ['play-pause', 'rewind', 'forward', 'prev', 'next']);
    assert.deepStrictEqual(actions('options'), ['open-track-menu', 'open-speed-picker', 'open-aspect-picker', 'open-more-menu']);
    assert.strictEqual((bar.match(/ctrl-group /g) || []).length, 2);
    assert.ok(bar.indexOf('class="ctrl-sep"') > bar.indexOf('data-action="forward"') &&
              bar.indexOf('class="ctrl-sep"') < bar.indexOf('data-action="prev"'), 'a divider before previous and next');
    var icons = [], re = /data-icon="([^"]+)"/g, m;
    while ((m = re.exec(bar))) icons.push(m[1]);
    icons.forEach(function (name) { assert.ok(Icons.has(name), name); });
    assert.ok(!/[⏮⏪▶⏩⏭⏹↻🔀⏸]/.test(bar), 'no media glyphs or emoji left');
});

test('there is no Stop button, and repeat, shuffle and the file info are rows of the More menu', function () {
    var osd = HTML.slice(HTML.indexOf('id="osd-bottom"'), HTML.indexOf('id="more-menu"'));
    ['stop', 'toggle-repeat', 'toggle-shuffle', 'open-file-info'].forEach(function (a) {
        assert.ok(osd.indexOf('data-action="' + a + '"') < 0, a + ' is not on the bar');
    });
    var menu = HTML.slice(HTML.indexOf('id="more-menu"'), HTML.indexOf('<!-- Track selection overlay -->'));
    var rows = [], re = /class="more-row" data-action="([^"]+)"/g, m;
    while ((m = re.exec(menu))) rows.push(m[1]);
    assert.deepStrictEqual(rows, ['toggle-repeat', 'toggle-shuffle', 'open-file-info']);
    assert.match(menu, /id="more-repeat-value"/);
    assert.match(menu, /id="more-shuffle-value"/);
    // The hard keys still stop: only the button went.
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.match(app, /\['stop',\s+ifPlaying\(function \(\) \{ exitPlayer\(\); \}\)\]/);
});

test('each option names itself and, where it has one, what it is set to', function () {
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    assert.strictEqual(en['player.audioSubs'], 'Audio & Subtitles');
    assert.match(HTML, /data-action="open-track-menu"><span data-icon="captions"><\/span><span class="ctrl-label" data-i18n="player.audioSubs">/);
    assert.match(HTML, /id="btn-speed"[^>]*><span data-icon="gauge"><\/span><span class="ctrl-label" data-i18n="player.speedShort">[^<]*<\/span><span class="ctrl-value">/);
    assert.match(HTML, /id="btn-aspect"[^>]*><span data-icon="aspect"><\/span><span class="ctrl-label" data-i18n="player.picture">[^<]*<\/span><span class="ctrl-value">/);
    assert.match(HTML, /id="btn-more"><span data-icon="more"><\/span><span class="ctrl-label" data-i18n="player.more">/);
});

test('the More menu is a panel of the player: the cursor stays in it, RETURN closes it, and the bar stays under it', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var ui = fs.readFileSync(path.join(APP, 'js/ui.js'), 'utf8');
    assert.match(ui, /moreMenu\s+&& !moreMenu\.classList\.contains\('hidden'\)\)\s+scope = moreMenu;/);
    assert.match(app, /case 'open-more-menu':\s+openMoreMenu\(\); break;/);
    var keys = app.slice(app.indexOf('var trackMenuOpen ='), app.indexOf('var pickerOpen'));
    assert.match(keys, /getElementById\('more-menu'\)/, 'Up, Down, OK and RETURN go to the panel');
    var close = app.slice(app.indexOf('function closeTrackMenu('), app.indexOf('function toggleFileInfo('));
    assert.match(close, /getElementById\('more-menu'\)\.classList\.add\('hidden'\)/);
    var hide = app.slice(app.indexOf('function scheduleOSDHide('), app.indexOf('function flashOSD('));
    assert.match(hide, /if \(isUp\('more-menu'\)\) \{ scheduleOSDHide\(\); return; \}/);
    // An error takes the panel away with the bar: only its own button is left.
    var err = app.slice(app.indexOf('function showError('), app.indexOf('clearInterval(openWatchdog)', app.indexOf('function showError(')));
    assert.match(err, /getElementById\('more-menu'\)\.classList\.add\('hidden'\)/);
    var open = app.slice(app.indexOf('function openMoreMenu('), app.indexOf('/* \u2500\u2500 Shuffle'));
    assert.ok(open.indexOf('rememberMenuOpener()') > 0, 'the cursor goes back to More afterwards');
});

function loadMarks(settings) {
    var vm = require('vm');
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var els = {};
    function el() {
        var c = {};
        return { textContent: '', innerHTML: '',
                 classList: { toggle: function (n, on) { c[n] = !!on; }, has: function (n) { return !!c[n]; } } };
    }
    ['osd-repeat', 'more-repeat-value', 'osd-shuffle', 'more-shuffle-value'].forEach(function (id) { els[id] = el(); });
    var sandbox = {
        document: { getElementById: function (id) { return els[id]; } },
        Settings: { get: function (k) { return settings[k]; } },
        I18n: { t: function (k) { return k; } },
        Icons: { svg: function (n) { return '<' + n + '>'; } },
        escapeHtml: function (s) { return s; }
    };
    function fn(name) {
        var at = app.indexOf('function ' + name + '(');
        return app.slice(at, app.indexOf('\n    }\n', at) + 6);
    }
    vm.runInNewContext(fn('repeatShort') + fn('updateRepeatButton') + fn('updateShuffleButton') +
                       'updateRepeatButton(); updateShuffleButton();', sandbox);
    return els;
}

test('nothing is lost: repeat and shuffle show as a mark under the title while they are on', function () {
    var on = loadMarks({ repeatMode: 'all', shuffle: true });
    assert.strictEqual(on['osd-repeat'].innerHTML, '<repeat>repeat.shortAll');
    assert.strictEqual(on['osd-repeat'].classList.has('hidden'), false);
    assert.strictEqual(on['more-repeat-value'].textContent, 'repeat.shortAll');
    assert.strictEqual(on['osd-shuffle'].innerHTML, '<shuffle>');
    assert.strictEqual(on['osd-shuffle'].classList.has('hidden'), false);
    assert.strictEqual(on['more-shuffle-value'].textContent, 'common.on');

    var one = loadMarks({ repeatMode: 'one', shuffle: false });
    assert.strictEqual(one['osd-repeat'].innerHTML, '<repeat>repeat.shortOne');
    assert.strictEqual(one['osd-shuffle'].classList.has('hidden'), true);

    var off = loadMarks({ repeatMode: 'off', shuffle: false });
    assert.strictEqual(off['osd-repeat'].classList.has('hidden'), true);
    assert.strictEqual(off['osd-repeat'].innerHTML, '');
    assert.strictEqual(off['more-repeat-value'].textContent, 'common.off');
    assert.strictEqual(off['more-shuffle-value'].textContent, 'common.off');
});

test('a film named "(Genre) Title (Year)" or "Title (Year)" shows its title, with genre and year beside it; any other name whole', function () {
    assert.deepStrictEqual(OsdFormat.nameParts('(Action) Heat (1995).mkv'), { genre: 'Action', title: 'Heat', year: '1995' });
    assert.deepStrictEqual(OsdFormat.nameParts('(Sci-Fi) Blade Runner 2049 (2017)'), { genre: 'Sci-Fi', title: 'Blade Runner 2049', year: '2017' });
    assert.deepStrictEqual(OsdFormat.nameParts(' ( Drama ) The Hours  (2002).m2ts '), { genre: 'Drama', title: 'The Hours', year: '2002' });
    // Without a genre the year still goes to the line under the title.
    assert.deepStrictEqual(OsdFormat.nameParts('Heat (1995).mkv'), { genre: '', title: 'Heat', year: '1995' });
    assert.deepStrictEqual(OsdFormat.nameParts('Blade Runner 2049 (2017)'), { genre: '', title: 'Blade Runner 2049', year: '2017' });
    assert.strictEqual(OsdFormat.nameParts('(2017) Film (2019)'), null);
    assert.strictEqual(OsdFormat.nameParts('Heat (Directors Cut) (1995).mkv'), null);
    assert.strictEqual(OsdFormat.nameParts('(1995)'), null);
    assert.strictEqual(OsdFormat.nameParts('Heat 1995.mkv'), null);
    assert.strictEqual(OsdFormat.nameParts('(Action) Heat.mkv'), null);
    assert.strictEqual(OsdFormat.nameParts('Heat.1995.1080p.BluRay.mkv'), null);
    assert.strictEqual(OsdFormat.nameParts('(Action) (1995)'), null);
    assert.strictEqual(OsdFormat.nameParts('(Action) Heat (3020).mkv'), null);
    assert.strictEqual(OsdFormat.nameParts(''), null);
    assert.strictEqual(OsdFormat.nameParts(undefined), null);
});

test('the line under the title: genre, year and the count as text, then the badges, then repeat and shuffle', function () {
    var top = HTML.slice(HTML.indexOf('id="osd-top"'), HTML.indexOf('id="skip-offer"'));
    var ids = [], re = /class="(osd-[a-z]+)[^"]*" id="(osd-[a-z]+)"/g, m;
    while ((m = re.exec(top))) ids.push(m[1] + ' ' + m[2]);
    assert.deepStrictEqual(ids, ['osd-count osd-facts', 'osd-count osd-count', 'osd-badge osd-res', 'osd-badge osd-hdr',
                                 'osd-badge osd-audio', 'osd-badge osd-sub', 'osd-mark osd-repeat', 'osd-mark osd-shuffle']);
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    assert.match(css, /\.osd-badge\.osd-hdr \{ border-color: var\(--warn\); color: var\(--warn\); \}/);
});

test('a video without subtitles says so in its badge; music has none', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var tracks = app.slice(app.indexOf('function updateOsdTracks('), app.indexOf('function updateNextPrevButtons('));
    assert.match(tracks, /var off = !sub && !clear && !state\.playingIsAudio && subsOffAt && Date\.now\(\) >= subsOffAt;/);
    assert.match(tracks, /if \(off\) sub = I18n\.t\('osd\.subsOff'\);/);
});

test('"Subs off" waits for the first seconds of a file and is in capitals (issue #226)', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    // A new file starts without it; it is armed once the file plays.
    assert.match(app, /osdInfoKnown = false;\n\s*subsOffAt = 0; clearTimeout\(subsOffTimer\);/);
    assert.match(app, /osdInfoKnown = true;\n\s*armSubsOff\(\);/);
    assert.match(app, /s\.classList\.toggle\('osd-caps', !!off\);/);
    assert.match(css, /\.osd-badge\.osd-caps \{ text-transform: uppercase; \}/);
});

test('the More panel has the title of a picker and leaves its button unlit (issue #226)', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    assert.strictEqual(app.indexOf('is-open'), -1);
    assert.strictEqual(css.indexOf('is-open'), -1);
    var h2 = /\n\.more-menu h2 \{[^}]*\}/.exec(css)[0];
    assert.ok(!/border-bottom|font-size|color/.test(h2), h2);
});

test('a drive is shown by its name, without /opt/media/ (issue #226)', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var src = /function shownDrivePath\(path\) \{[\s\S]*?\n    \}/.exec(app)[0];
    var shown = new Function(src + '; return shownDrivePath;')();
    assert.strictEqual(shown('/opt/media/USBDriveA1/'), 'USBDriveA1');
    assert.strictEqual(shown('/opt/media/USBDriveA1'), 'USBDriveA1');
    assert.strictEqual(shown('/opt/media/USBDriveA1/Series/Show'), 'USBDriveA1/Series/Show');
    assert.strictEqual(shown('/opt/usr/home/owner/content/Downloads'), '/opt/usr/home/owner/content/Downloads');
    assert.strictEqual(shown(''), '');
});

test('the sizes are the ones asked for, with margins and no gap, which Chromium 56 lacks on a flex row', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var bar = css.slice(css.indexOf('/* One row (issue #226)'), css.indexOf('/* \u2500\u2500 A picture that is not the default fit'));
    assert.match(bar, /\.ctrl \{[^}]*width: 76px; height: 76px;/);
    assert.match(bar, /\.ctrl\.ctrl-text \{[^}]*font-size: var\(--fs-body\);/);
    assert.ok(!/\bgap\s*:/.test(bar), 'no gap');
    assert.match(css, /#osd-title \{\s*font-size: 52px;/);
    assert.match(css, /--fs-body:\s*28px/);
    assert.match(css, /--fs-min:\s*24px/);
});

test('play / pause carries both drawings, and the end time has its string everywhere English is the fallback', function () {
    assert.match(HTML, /id="btn-playpause"[^>]*><span class="i-play" data-icon="play"><\/span><span class="i-pause" data-icon="pause"><\/span>/);
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    assert.strictEqual(en['player.ends'], 'Ends {0}');
});

test('a language has one code, whichever of its two the file uses', function () {
    assert.strictEqual(OsdFormat.langCode('ger'), 'DEU');
    assert.strictEqual(OsdFormat.langCode('deu'), 'DEU');
    assert.strictEqual(OsdFormat.langCode('FRE'), 'FRA');
    assert.strictEqual(OsdFormat.langCode('dut'), 'NLD');
    assert.strictEqual(OsdFormat.langCode('eng'), 'ENG');
    assert.strictEqual(OsdFormat.langCode('es-419'), 'ES-419');
    assert.strictEqual(OsdFormat.langCode(''), '');
    assert.strictEqual(OsdFormat.langCode(undefined), '');
    // Not a code: a name from Object.prototype stays what it is.
    assert.strictEqual(OsdFormat.langCode('constructor'), 'CONSTRUCTOR');
});

test('the subtitle badge is the language, or a short name where the track has none', function () {
    assert.strictEqual(OsdFormat.subtitle('es-419', '[ES-419] Latino Forced'), 'ES-419');
    assert.strictEqual(OsdFormat.subtitle('ger', '(embedded) [GER] Deutsch'), 'DEU');
    assert.strictEqual(OsdFormat.subtitle('', 'Subs/English.srt'), 'English');
    assert.strictEqual(OsdFormat.subtitle('und', 'Film.srt'), 'Film');
    var long = OsdFormat.subtitle('', 'A very long name for a subtitle track without a language');
    assert.strictEqual(long.length, 24);
    assert.strictEqual(long.charAt(23), '…');
    assert.strictEqual(OsdFormat.subtitle('', ''), '');
});

test('speed and aspect ratio have a drawing and a name before their value, which the app writes beside them', function () {
    assert.match(HTML, /id="btn-speed"[^>]*><span data-icon="gauge"><\/span><span class="ctrl-label"[^>]*>[^<]*<\/span><span class="ctrl-value">/);
    assert.match(HTML, /id="btn-aspect"[^>]*><span data-icon="aspect"><\/span><span class="ctrl-label"[^>]*>[^<]*<\/span><span class="ctrl-value">/);
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.ok(!/getElementById\('btn-(speed|aspect)'\)\.textContent\s*=/.test(app));
    assert.ok(!/\bbtn\.textContent\s*=/.test(app), 'writing the button itself would take the drawing out');
});

test('the badges are read again once a file plays, not only when its container was parsed', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var playing = app.slice(app.indexOf("if (s === 'playing') {"), app.indexOf("Player.setListener('onerror'"));
    assert.match(playing, /updateOsdHdr\(false\)/);
    var show = app.slice(app.indexOf('function showOSD('), app.indexOf('function scheduleOSDHide('));
    assert.match(show, /updateOsdHdr\(false\)/);
});

test('every settings group in the left pane has a line of help, in English and German', function () {
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    var en = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/en.json'), 'utf8'));
    var de = JSON.parse(fs.readFileSync(path.join(APP, 'i18n/de-DE.json'), 'utf8'));
    var help = app.slice(app.indexOf('var GROUP_HELP = {'), app.indexOf('};', app.indexOf('var GROUP_HELP = {')));
    var re = /<button class="settings-section-toggle" data-toggle="([^"]+)"/g, m, n = 0;
    while ((m = re.exec(HTML))) {
        n++;
        assert.ok(help.indexOf("'" + m[1] + "': 'settings.desc." + m[1] + "'") >= 0, m[1]);
        assert.ok(en['settings.desc.' + m[1]], 'en ' + m[1]);
        assert.ok(de['settings.desc.' + m[1]], 'de ' + m[1]);
    }
    assert.ok(n >= 12);
});

test('the Network stream screen has the title of the other screens and no emoji in its buttons', function () {
    var view = HTML.slice(HTML.indexOf('id="view-url"'), HTML.indexOf('id="view-browse"'));
    assert.match(view, /<header class="view-head">\s*<h1 data-i18n="home.url">/);
    assert.ok(view.indexOf('icon.png') < 0);
    assert.ok(!/[☆★]|\uD83D[\uDC00-\uDFFF]/.test(view));
    fs.readdirSync(path.join(APP, 'i18n')).forEach(function (f) {
        var t = JSON.parse(fs.readFileSync(path.join(APP, 'i18n', f), 'utf8'));
        ['saved.save', 'url.fromDevice'].forEach(function (k) {
            if (t[k] !== undefined) assert.ok(!/^[^\wÀ-￿]|[☆]|\uD83D/.test(t[k]), f + ' ' + k + ': ' + t[k]);
        });
    });
});

test('nothing that takes the focus fades into it', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var re = /([^{}]+)\{([^{}]*)\}/g, m;
    while ((m = re.exec(css))) {
        if (!/transition\s*:/.test(m[2]) || /transition\s*:\s*none/.test(m[2])) continue;
        var what = /transition\s*:\s*([^;]+)/.exec(m[2])[1];
        assert.ok(!/background|border-color|\bcolor\b/.test(what), m[1].trim() + ' { transition: ' + what + ' }');
    }
});

test('the page stays hidden until app.js is done, and is shown even when starting up throws', function () {
    var css = fs.readFileSync(path.join(APP, 'css/style.css'), 'utf8');
    var app = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.match(HTML, /<html[^>]*\sclass="[^"]*\bapp-pending\b/);
    assert.match(css, /html\.app-pending body\s*\{\s*visibility:\s*hidden;?\s*\}/);
    assert.match(app, /try \{ start\(\); \}\s*finally \{ document\.documentElement\.classList\.remove\('app-pending'\); \}/);
});

test('the video codec reads the same whether AVPlay gives a fourCC or a MIME type', function () {
    assert.strictEqual(OsdFormat.videoCodec('video/x-h265'), 'HEVC');
    assert.strictEqual(OsdFormat.videoCodec('HEVC'), 'HEVC');
    assert.strictEqual(OsdFormat.videoCodec('video/x-h264'), 'H.264');
    assert.strictEqual(OsdFormat.videoCodec('H264'), 'H.264');
    assert.strictEqual(OsdFormat.videoCodec('video/x-av1'), 'AV1');
    assert.strictEqual(OsdFormat.videoCodec('MPEG-2'), 'MPEG-2');
    // One the list does not know stays, less the "video/" in front.
    assert.strictEqual(OsdFormat.videoCodec('video/x-prores'), 'prores');
    assert.strictEqual(OsdFormat.videoCodec(''), '');
    assert.strictEqual(OsdFormat.videoCodec(undefined), '');
});

test('Left and Right go round the row of buttons', function () {
    assert.strictEqual(OsdFormat.wrap(1, 9), 1);
    assert.strictEqual(OsdFormat.wrap(9, 9), 0);
    assert.strictEqual(OsdFormat.wrap(-1, 9), 8);
    assert.strictEqual(OsdFormat.wrap(0, 0), -1);
});

test('the cursor starts on the progress bar, and the buttons are a row under it', function () {
    var bottom = HTML.slice(HTML.indexOf('id="osd-bottom"'), HTML.indexOf('id="more-menu"'));
    assert.match(bottom, /<div class="progress-bar" id="progress-bar" tabindex="0" data-focus>/);
    assert.strictEqual((bottom.match(/ data-focus/g) || []).length, 1, 'only the bar is where the cursor starts');
    var APP_JS = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    // Left / Right walk the row only while a button has the cursor.
    assert.match(APP_JS, /if \(osdVisible && osdFocusedButton\(\)\) \{ osdStepRow\(-1\); flashOSD\(\); \}\s+else scrubStep\(-1, 10000\);/);
    assert.match(APP_JS, /if \(osdVisible && osdFocusedButton\(\)\) \{ osdStepRow\(\+1\); flashOSD\(\); \}\s+else scrubStep\(\+1, 10000\);/);
});

test('the speed button shows the speed alone, and the sample streams are public ones', function () {
    var APP_JS = fs.readFileSync(path.join(APP, 'js/app.js'), 'utf8');
    assert.strictEqual(APP_JS.indexOf('\ud83d\udd07'), -1, 'no muted sign');
    assert.strictEqual(/wowza/i.test(HTML), false);
});
