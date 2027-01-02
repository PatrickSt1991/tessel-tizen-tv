/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Film and episode details from the files a library manager leaves next to
 * a video (issue #203): a picture in the row, and a panel beside the list
 * with title, year, plot, genre, cast, director, runtime and rating of the
 * row the cursor is on.  Behind Settings → Film and episode info in
 * folders, off by default.
 *
 * Two families of files are read:
 *   JRiver Media Center   Film.mkv → Film_mkv_JRSidecar.xml and Film.jpg
 *   Kodi, Jellyfin, Emby, tinyMediaManager
 *                         Film.mkv → Film.nfo and Film-poster.jpg or
 *                         Film-thumb.jpg; movie.nfo, poster.jpg or
 *                         folder.jpg when the film has a folder to itself
 *
 * Nothing is indexed or kept: a folder's files are matched by name when it
 * is listed, and a details file is read when the cursor rests on its row.
 *
 * A video with no details file, or with a .nfo that is only a release
 * group's text, can be looked up at The Movie Database instead, when the
 * viewer entered a TMDB API key (tmdb.js, issue #237).
 *
 * A folder of a USB drive or an SMB share that holds a film or a series shows
 * TMDB's poster and details as well (tagFolder).
 *
 * The first half (pair, parse) is plain data in, data out; the second half
 * draws into #view-browse, for the USB, SMB and WebDAV browsers alike. */

var MediaMeta = (function () {
    var IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp'];
    // Which picture stands for a video, best first: <video's name> + one of
    // these + an image extension.  '' is JRiver's Film.jpg.
    var ART_SUFFIXES = ['-poster', '-thumb', '', '-landscape', '-fanart'];
    // …and for a video that is the only one in its folder.
    // cover.jpg is left to the music it usually belongs to.
    var FOLDER_ART = ['poster', 'folder', 'movie', 'landscape', 'fanart'];

    function stem(name) {
        var dot = name.lastIndexOf('.');
        return dot < 0 ? name : name.slice(0, dot);
    }
    function ext(name) {
        var dot = name.lastIndexOf('.');
        return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    }

    /* Match the videos among a folder's file names with their details file
     * and picture.  Names are compared without regard to case.  Returns
     * { "Film.mkv": { info: "Film.nfo" | null, kind: 'nfo' | 'jriver' | null,
     *                 art: "Film-poster.jpg" | null } }, with an entry only
     * for a video that has at least one of the two. */
    function pair(names) {
        var byLower = {}, videos = [];
        (names || []).forEach(function (n) {
            if (!n) return;
            n = String(n);
            byLower[n.toLowerCase()] = n;
            if (FileTypes.kind(n) === 'video') videos.push(n);
        });
        function image(base) {
            for (var i = 0; i < IMAGE_EXTS.length; i++) {
                var hit = byLower[(base + '.' + IMAGE_EXTS[i]).toLowerCase()];
                if (hit) return hit;
            }
            return null;
        }
        var alone = videos.length === 1, out = {};
        videos.forEach(function (v) {
            var s = stem(v), info = byLower[(s + '_' + ext(v) + '_JRSidecar.xml').toLowerCase()] || null;
            var kind = info ? 'jriver' : null;
            if (!info) {
                info = byLower[(s + '.nfo').toLowerCase()] || (alone && byLower['movie.nfo']) || null;
                if (info) kind = 'nfo';
            }
            var art = null, i;
            for (i = 0; i < ART_SUFFIXES.length && !art; i++) art = image(s + ART_SUFFIXES[i]);
            for (i = 0; alone && i < FOLDER_ART.length && !art; i++) art = image(FOLDER_ART[i]);
            if (info || art) out[v] = { info: info, kind: kind, art: art };
        });
        return out;
    }

    /* ── Reading a details file ───────────────────────────────────────── */
    var ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
    function unescapeXml(s) {
        return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (all, e) {
            if (e.charAt(0) !== '#') return ENTITIES[e.toLowerCase()] || all;
            var hex = e.charAt(1) === 'x' || e.charAt(1) === 'X';
            var cp = parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10);
            if (!(cp > 0) || cp > 0x10FFFF) return all;
            if (cp < 0x10000) return String.fromCharCode(cp);
            cp -= 0x10000;
            return String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
        });
    }
    /* The text of an element's content: CDATA unwrapped, entities resolved,
     * runs of blanks within a line folded. */
    function textOf(raw) {
        var s = String(raw || '');
        var cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(s);
        s = cdata ? cdata[1] : unescapeXml(s);
        return s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
    }
    function split(s, by) {
        return String(s || '').split(by).map(function (p) { return p.trim(); })
                              .filter(function (p) { return !!p; });
    }
    function int(s) {
        var n = parseInt(s, 10);
        return n >= 0 ? n : null;
    }
    function plausibleYear(y) { return y >= 1880 && y <= 2100 ? y : null; }
    /* What a file had to say, or null when it said nothing worth a panel. */
    function useful(m) {
        return m.title || m.show || m.plot || m.cast.length || m.directors.length ? m : null;
    }

    /* JRiver's sidecar: one <Field Name="…"> per library field.  Lists are
     * separated by semicolons, Date counts days from 30 December 1899 and
     * Duration is in seconds. */
    function parseJRiver(text) {
        var item = /<Item>([\s\S]*?)<\/Item>/i.exec(String(text || ''));
        if (!item) return null;
        var f = {}, re = /<Field\s+Name="([^"]*)"\s*>([\s\S]*?)<\/Field>/gi, m;
        while ((m = re.exec(item[1]))) f[unescapeXml(m[1]).toLowerCase()] = textOf(m[2]);

        var year = plausibleYear(int(f['date (year)']) || 0);
        var days = parseFloat(f.date);
        if (!year && days > 0)
            year = plausibleYear(new Date(Date.UTC(1899, 11, 30) + Math.floor(days) * 86400000).getUTCFullYear());
        var seconds = parseFloat(f.duration);
        // "TMDB 0.0" is an episode nobody has rated yet.
        var rating = f['critic rating'] || '';
        if (!(parseFloat(rating.replace(/^\D+/, '')) > 0)) rating = '';
        return useful({
            title:     f.name || '',
            show:      f.series || '',
            season:    f.series ? int(f.season) : null,
            episode:   f.series ? int(f.episode) : null,
            year:      year,
            plot:      f.description || '',
            genres:    split(f.genre, ';'),
            cast:      split(f.actors, ';'),
            directors: split(f.director, ';'),
            runtime:   seconds >= 30 ? Math.round(seconds / 60) : null,
            rating:    rating,
            age:       f['access rating'] || f['mpaa rating'] || ''
        });
    }

    /* A Kodi-style .nfo: <movie>, <episodedetails> or <tvshow> with one
     * element per fact.  A .nfo can also be a release group's text file or
     * a bare link to a film site; those have no such element and give null.
     * Of a file describing several episodes, the first is read. */
    function parseNfo(text) {
        var src = String(text || '');
        var open = /<(movie|episodedetails|tvshow|musicvideo)(?:\s[^>]*)?>/i.exec(src);
        if (!open) return null;
        var from = open.index + open[0].length;
        var close = src.toLowerCase().indexOf('</' + open[1].toLowerCase(), from);
        var body = close < 0 ? src.slice(from) : src.slice(from, close);

        function blocks(s, tag) {
            var re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '\\s*>', 'gi'), out = [], m;
            while ((m = re.exec(s))) out.push(m[1]);
            return out;
        }
        function first(s, tag) { var b = blocks(s, tag); return b.length ? textOf(b[0]) : ''; }

        var cast = blocks(body, 'actor').map(function (a) { return first(a, 'name'); })
                                        .filter(function (n) { return !!n; });
        // <ratings><rating name="imdb" default="true"><value>7.9</value>…:
        // the default one, else the first; older files have a bare <rating>.
        var rating = '', ratings = blocks(body, 'ratings')[0];
        if (ratings) {
            var marked = /<rating\s[^>]*default="true"[^>]*>([\s\S]*?)<\/rating\s*>/i.exec(ratings);
            rating = first(marked ? marked[1] : ratings, 'value');
        }
        // Elements with elements of their own, whose <name>, <title>,
        // <rating> or <thumb> are not the film's.
        ['actor', 'ratings', 'set', 'fileinfo', 'resume', 'fanart', 'art', 'producer'].forEach(function (tag) {
            body = body.replace(new RegExp('<' + tag + '(?:\\s[^>]*)?>[\\s\\S]*?</' + tag + '\\s*>', 'gi'), '');
        });
        rating = parseFloat(rating || first(body, 'rating'));

        function list(tag) {
            var out = [];
            blocks(body, tag).forEach(function (b) { out = out.concat(split(textOf(b), /\s+\/\s+|\s*\|\s*/)); });
            return out;
        }
        var date = /\d{4}/.exec(first(body, 'year') || first(body, 'premiered') ||
                                first(body, 'aired') || first(body, 'releasedate'));
        var episode = /^episodedetails$/i.test(open[1]);
        return useful({
            title:     first(body, 'title'),
            show:      first(body, 'showtitle'),
            season:    episode ? int(first(body, 'season')) : null,
            episode:   episode ? int(first(body, 'episode')) : null,
            year:      date ? plausibleYear(parseInt(date[0], 10)) : null,
            plot:      first(body, 'plot') || first(body, 'outline'),
            genres:    list('genre'),
            cast:      cast,
            directors: list('director'),
            runtime:   int(first(body, 'runtime')) || null,
            rating:    rating > 0 ? (Math.round(rating * 10) / 10).toFixed(1) : '',
            age:       first(body, 'mpaa')
        });
    }

    function parse(text, kind) {
        return kind === 'jriver' ? parseJRiver(text) : parseNfo(text);
    }

    /* ── In the folder list ───────────────────────────────────────────── */
    var MAX_INFO_BYTES = 1024 * 1024;
    var SETTLE_MS = 250;            // the cursor rests this long before a file is read
    var PANEL_LINGER_MS = 600;
    var THUMBS_WITHOUT_OBSERVER = 12;
    var MAX_CAST = 8;
    var NONE = { of: function () { return null; }, hides: function () { return false; } };

    function enabled() { return typeof Settings !== 'undefined' && !!Settings.get('showMeta'); }
    /* Is TMDB asked about the videos listed at `where` (Tmdb.where)?  With
     * Settings → Look up at TMDB on "Only chosen folders" only in those
     * (issue #293); the files next to a video and a server's own pictures
     * show everywhere. */
    function asked(where) {
        return typeof Tmdb !== 'undefined' && Tmdb.enabled() && (!Tmdb.allows || Tmdb.allows(where));
    }

    /* What a browser needs to know about the folder it is about to list,
     * from all of its file names: of(name) gives a video its files (see
     * pair), hides(name) is true for those files themselves, which the
     * listing then leaves out: they show as the video's picture and
     * details.  With the setting off nothing is matched or hidden. */
    function forFolder(names, folder, where) {
        if (!enabled()) return NONE;
        var online = asked(where);
        var pairs = pair(names), hidden = {};
        Object.keys(pairs).forEach(function (v) {
            if (pairs[v].info) hidden[pairs[v].info] = true;
            if (pairs[v].art)  hidden[pairs[v].art]  = true;
        });
        return {
            of:    function (name) {
                var p = pairs[name] || null;
                // Its own details file wins; TMDB is for a video without one, or
                // whose .nfo turns out to be a release group's text file.
                if (!online || !name || FileTypes.kind(name) !== 'video') return p;
                var g = Tmdb.guess(name, folder);
                return g ? { info: p ? p.info : null, kind: p ? p.kind : null, art: p ? p.art : null, tmdb: g } : p;
            },
            hides: function (name) { return hidden[name] === true; }
        };
    }

    /* The same for a video a media server lists by its title alone, with
     * no files beside it to go by (a DLNA folder, issue #226): what TMDB is
     * asked, or null when nothing is.  folder is the titles of the folders
     * above it, joined by "/"; art the URL of the picture the server lists
     * with it (albumArtURI), if it does; where the place it is listed at
     * (Tmdb.where). */
    function forTitle(title, folder, art, where) {
        if (!enabled()) return null;
        var online = asked(where);
        // A title has no ending to take off: "Heat.1995.1080p" is all name.
        var g = online ? Tmdb.guess(String(title || '') + '.mkv', folder) : null;
        // The server's own picture of the film comes first and needs no
        // TMDB key; TMDB then only fills in the details (issue #226).
        art = typeof art === 'string' && art ? art : null;
        if (!g && !art) return null;
        var found = { info: null, kind: null, art: art, tmdb: g };
        // Unless the viewer would rather have TMDB's poster: a server
        // that makes its pictures from a frame of the film often shows a
        // black screen or the opening titles.  The server's picture is
        // then the spare one, for a film TMDB has no poster of.
        if (g && art && tmdbFirst()) found.tmdbFirst = true;
        return found;
    }
    /* Settings → Pictures for films on a media server. */
    function tmdbFirst() { return typeof Settings !== 'undefined' && Settings.get('serverPictures') === 'tmdb'; }

    /* cb(url | ''): TMDB's picture for the Continue watching card of a
     * film from a media server, when TMDB's pictures are the ones wanted
     * and TMDB knows the film; '' leaves the card with the server's. */
    function serverFilmArt(title, folder, cb, where) {
        if (!enabled() || !tmdbFirst() || !asked(where) || !Tmdb.wide) { cb(''); return; }
        var g = Tmdb.guess(String(title || '') + '.mkv', folder || '');
        if (!g) { cb(''); return; }
        Tmdb.wide(g, cb);
    }

    /* Mark a video's row with what was found for it.  locate(fileName)
     * says where a file of the folder is: { uri: for an <img>, src: what
     * Browser.readHead reads (a Tizen File or an http URL) }.  title, when
     * given, is shown as it is; otherwise the name without its ending. */
    function tag(li, found, name, locate, title) {
        if (!found) return;
        var art = found.art && locate(found.art);
        var info = found.info && locate(found.info);
        var uri = (art && art.uri) || '';
        // TMDB's poster first: the picture that is there is kept as the
        // spare one (showThumb and the panel fall back on it).
        var spare = found.tmdbFirst && found.tmdb ? uri : '';
        if (spare) uri = '';
        if (uri) li.dataset.art = uri;
        else if (found.tmdb) li.dataset.tmdb = '1';     // its picture is asked for when the row comes near
        li.dataset.meta = '1';
        li.metaFiles = {
            title: title || stem(name),
            art:   uri,
            info:  info ? { src: info.src || info.uri, key: info.uri || found.info, kind: found.kind } : null,
            tmdb:  found.tmdb || null
        };
        if (spare) li.metaFiles.spare = spare;
    }

    /* ── Folders ──────────────────────────────────────────────────────
     *
     * A folder that holds a film or a series shows its poster too.  Whether
     * it does is read from what lies in it, not from words in its name: a
     * game's folder has no video.  A folder is listed when its row comes
     * near the screen, and once: what it held, or that it held nothing, is
     * kept until the app starts anew.
     *
     * A film is asked for by title and year, never by a title alone: for
     * that TMDB gives its first hit, and "Kids" with a birthday clip in it
     * is no film.  A series has its episodes' names to go by. */
    var SEASON_DIR = /^(season|series|staffel|seizoen|saison|temporada|stagione|s)[ ._-]*\d{1,2}$/i;
    // A release's sample clip: "sample.mkv", "Heat.1995.sample.mkv".  The
    // word at either end of the name, not inside it: "The.Sample.2020.mkv"
    // is a film.
    var SAMPLE = /^sample([ ._-]|$)|[ ._-]sample$/i;
    var LISTINGS_AT_ONCE = 2;
    // A drive the TV hangs on never answers at all (browser.js listDir):
    // its place in the queue is given up after this long.
    var LISTING_WAIT_MS = 20000;
    var folderKnown = {}, folderEmpty = {}, folderQueue = [], folderRunning = 0;

    /* What to ask TMDB for a folder, or null.  entries: [{ name, isDir }]. */
    function guessFolder(name, path, entries) {
        function whole(g) {         // the series, not one episode of it
            return g && { kind: g.kind, title: g.title, year: g.year, season: null, episode: null };
        }
        var videos = [], seasons = false;
        (entries || []).forEach(function (e) {
            if (e.isDir) seasons = seasons || SEASON_DIR.test(e.name);
            else if (FileTypes.kind(e.name) === 'video' && !SAMPLE.test(stem(e.name))) videos.push(e.name);
        });
        if (!videos.length) return seasons ? whole(Tmdb.guess('S01E01.mkv', path)) : null;
        var films = [], titles = {}, i;
        for (i = 0; i < videos.length; i++) {
            var g = Tmdb.guess(videos[i], path);
            if (g && g.kind === 'tv') return whole(g);
            if (g) { films.push(g); titles[g.title.toLowerCase()] = true; }
        }
        var own = Tmdb.guess(name + '.mkv', '');
        // Several films in one folder: it is none of them.
        if (Object.keys(titles).length > 1) return own && own.year ? whole(own) : null;
        var dated = films.filter(function (f) { return f.year; })[0];
        return whole(dated || (own && own.year ? own : null));
    }

    /* A folder's row.  key names the folder among all drives and shares;
     * list(cb) lists it: cb(err, [{ name, isDir }]); where is its place
     * (Tmdb.where). */
    function tagFolder(li, name, path, key, list, where) {
        if (!enabled() || !asked(where)) return;
        if (folderKnown[key]) { markFolder(li, name, folderKnown[key]); return; }
        if (folderEmpty[key]) return;
        li.dataset.folder = '1';
        li.metaFolder = { name: name, path: path, key: key, list: list };
    }
    function markFolder(li, name, g) {
        li.dataset.tmdb = '1';
        li.dataset.meta = '1';
        li.metaFiles = { title: name, art: '', info: null, tmdb: g };
    }
    function lookInside(li) {
        var f = li.metaFolder;
        if (!f || li.folderAsked) return;
        li.folderAsked = true;
        folderQueue.push(function (release) {
            // Scrolled past or left meanwhile: not worth a listing.
            if (!li.parentNode || !li.thumbWanted) { li.folderAsked = false; release(); return; }
            var wait = setTimeout(release, LISTING_WAIT_MS);
            f.list(function (err, entries) {
                clearTimeout(wait);
                release();
                var g = err ? null : guessFolder(f.name, f.path, entries);
                // A listing that failed is tried again; one that held no film is not.
                if (!g) { if (!err) folderEmpty[f.key] = true; return; }
                folderKnown[f.key] = g;
                if (!li.parentNode) return;
                markFolder(li, f.name, g);
                li.parentNode.classList.add('with-thumbs');
                makeRoom();
                if (li.thumbWanted) showThumb(li);
                if (li.classList.contains('focused')) onFocus(li);
            });
        });
        nextFolder();
    }
    function once(fn) {
        var done = false;
        return function () { if (!done) { done = true; fn(); } };
    }
    function nextFolder() {
        while (folderRunning < LISTINGS_AT_ONCE && folderQueue.length) {
            folderRunning++;
            folderQueue.shift()(once(function () { folderRunning--; setTimeout(nextFolder, 0); }));
        }
    }

    /* The picture found for a video, as a URL an <img> takes, or null: what
     * a Continue watching card and Recently Played show for it (issue #226). */
    function artUri(found, locate) {
        var a = found && found.art && locate(found.art);
        return a && a.uri ? a.uri : null;
    }

    function $(id) { return document.getElementById(id); }

    /* Pictures of the rows near the screen, and only those: a season is
     * dozens of full-size stills.  One that scrolls away is let go again. */
    var thumbObserver = null;
    function loadThumbs(ul) {
        if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
        var rows = ul.querySelectorAll('li[data-art], li[data-tmdb], li[data-folder]');
        if (!rows.length) return;
        if (typeof IntersectionObserver === 'undefined') {
            for (var i = 0; i < rows.length && i < THUMBS_WITHOUT_OBSERVER; i++) showThumb(rows[i]);
            return;
        }
        thumbObserver = new IntersectionObserver(function (seen) {
            seen.forEach(function (s) {
                if (s.isIntersecting) showThumb(s.target); else dropThumb(s.target);
            });
        }, { root: ul, rootMargin: '600px 0px' });
        for (var j = 0; j < rows.length; j++) thumbObserver.observe(rows[j]);
    }
    function showThumb(li) {
        li.thumbWanted = true;
        if (li.metaFolder && !li.metaFiles) { lookInside(li); return; }
        if (!li.dataset.art) {
            // A poster from TMDB: asked for once, shown if the row is still near.
            if (li.tmdbAsked || !li.metaFiles || !li.metaFiles.tmdb || typeof Tmdb === 'undefined') return;
            li.tmdbAsked = true;
            Tmdb.thumb(li.metaFiles.tmdb, function (url) {
                // TMDB has no poster of it: the server's picture after all.
                if (!url && li.metaFiles.spare && !li.spareUsed) { li.spareUsed = true; url = li.metaFiles.spare; }
                if (!url || !li.parentNode) return;
                li.dataset.art = url;
                if (li.thumbWanted) showThumb(li);
            });
            return;
        }
        var slot = li.querySelector('.icon');
        if (!slot || slot.querySelector('img')) return;
        var img = document.createElement('img');
        img.alt = '';
        img.onload  = function () { slot.classList.add('has-thumb'); };
        img.onerror = function () {
            if (img.parentNode) img.parentNode.removeChild(img);
            // TMDB's poster did not load: the server's picture, once.
            if (li.metaFiles && li.metaFiles.spare && !li.spareUsed) {
                li.spareUsed = true;
                li.dataset.art = li.metaFiles.spare;
                if (li.thumbWanted) showThumb(li);
                return;
            }
            // A picture the media server listed and does not hand out:
            // TMDB's poster instead, where there is one to ask for.
            if (!li.metaFiles || !li.metaFiles.tmdb || li.tmdbAsked || li.metaFiles.art !== li.dataset.art) return;
            li.metaFiles.art = '';
            li.removeAttribute('data-art');
            li.dataset.tmdb = '1';
            if (li.thumbWanted) showThumb(li);
        };
        img.src = li.dataset.art;
        slot.appendChild(img);
    }
    function dropThumb(li) {
        li.thumbWanted = false;
        var slot = li.querySelector('.icon'), img = slot && slot.querySelector('img');
        if (!img) return;
        slot.classList.remove('has-thumb');
        img.onload = img.onerror = null;
        img.removeAttribute('src');
        slot.removeChild(img);
    }

    /* The details files read so far, by where they are.  Emptied when it
     * gets long rather than kept in order: it only saves re-reading while
     * the cursor goes up and down a folder. */
    var cache = {}, cached = 0, MAX_CACHED = 300;
    function readInfo(info, cb) {
        if (Object.prototype.hasOwnProperty.call(cache, info.key)) { cb(cache[info.key]); return; }
        Browser.readHead(info.src, MAX_INFO_BYTES, function (err, bytes) {
            var meta = null;
            if (!err && bytes) {
                var d = TextDecode.decode(bytes);
                if (!d.binary) meta = parse(d.text, info.kind);
            } else if (typeof Debug !== 'undefined') {
                Debug.browse('details file ' + info.key + ': ' + (err && err.message || err));
            }
            if (!err) {
                if (cached >= MAX_CACHED) { cache = {}; cached = 0; }
                cache[info.key] = meta; cached++;
            }
            cb(meta);
        });
    }

    function facts(m) {
        var out = [];
        if (m.season != null && m.episode != null) out.push(I18n.t('meta.episode', m.season, m.episode));
        if (m.year) out.push(String(m.year));
        if (m.runtime) out.push(I18n.t('meta.minutes', m.runtime));
        if (m.age) out.push(m.age);
        if (m.rating) out.push('★ ' + m.rating);
        if (m.source) out.push(m.source);       // where it was looked up: "TMDB"
        return out.join(' · ');
    }

    /* Fill the panel for one row; files null empties it. */
    function paint(files, m) {
        var art = $('meta-art');
        if (!art) return;
        m = m || {};
        var title = m.title || (files && files.title) || '';
        // The series' name on its own line, unless the title carries it.
        var show = m.show && title.toLowerCase().indexOf(m.show.toLowerCase()) < 0 ? m.show : '';
        var src = (files && files.art) || (files && m.art) || '';
        if (art.getAttribute('src') !== src) {
            if (src) art.setAttribute('src', src); else art.removeAttribute('src');
        }
        art.classList.toggle('hidden', !src);
        function text(id, value) {
            var el = $(id);
            if (!el) return;
            el.textContent = value || '';
            el.classList.toggle('hidden', !value);
        }
        text('meta-show', show);
        text('meta-title', title);
        text('meta-facts', files ? facts(m) : '');
        text('meta-note', files ? m.note : '');
        text('meta-genres', (m.genres || []).join(' · '));
        text('meta-plot', m.plot);
        var dl = $('meta-people');
        dl.innerHTML = '';
        function people(label, names) {
            if (!names || !names.length) return;
            var dt = document.createElement('dt'), dd = document.createElement('dd');
            dt.textContent = label;
            dd.textContent = names.slice(0, MAX_CAST).join(', ') + (names.length > MAX_CAST ? ' …' : '');
            dl.appendChild(dt); dl.appendChild(dd);
        }
        people(I18n.t('meta.director'), m.directors);
        people(I18n.t('meta.cast'), m.cast);
        scrollMore();
    }

    /* The plot and the names below it have the room the picture and the
     * title leave.  A long plot was cut off after eight lines, in the
     * middle of a sentence, and the names went with it (issue #226).  The
     * arrow keys all have their work in a list, so what does not fit
     * scrolls by itself: once the cursor has rested a few seconds it
     * moves up slowly, waits at the end, and starts again from the top. */
    var SCROLL = {
        wait: 4000,                 // ms at the top, and again at the end
        tick: 50,                   // ms between two steps
        step: 1                     // px: 20 a second, a line in a second and a half
    };
    var scrollWait = null, scrollTick = null;
    // A Node test is not kept waiting for a timer; a browser's is a number.
    function idle(timer) { if (timer && timer.unref) timer.unref(); return timer; }
    function scrollMore() {
        var box = $('meta-more');
        clearTimeout(scrollWait); clearInterval(scrollTick);
        scrollWait = scrollTick = null;
        if (!box) return;
        box.scrollTop = 0;
        function round() {
            scrollWait = idle(setTimeout(function () {
                var end = box.scrollHeight - box.clientHeight;
                if (!(end > 1)) return;             // it all fits, or the panel is away
                scrollTick = idle(setInterval(function () {
                    var at = box.scrollTop + SCROLL.step;
                    box.scrollTop = at;
                    // A box that no longer moves is at its end, whatever
                    // its height was when the round began.
                    if (at < end && box.scrollTop >= at - 0.5) return;
                    clearInterval(scrollTick); scrollTick = null;
                    scrollWait = idle(setTimeout(function () { box.scrollTop = 0; round(); }, SCROLL.wait));
                }, SCROLL.tick));
            }, SCROLL.wait));
        }
        round();
    }

    /* The cursor moved.  A row with details has them shown once the cursor
     * has rested on it for a moment, so holding Down doesn't read every
     * file it passes; any other row of the list empties the panel. */
    var settle = null, run = 0;
    function onFocus(el) {
        var ul = $('browse-list');
        if (!ul || !el || el.parentNode !== ul) return;
        clearTimeout(settle);
        var seq = ++run, files = el.metaFiles;
        if (!files) { paint(null); return; }
        settle = setTimeout(function () {
            function lookUp() {
                paint(files);
                if (!files.tmdb || typeof Tmdb === 'undefined') return;
                Tmdb.details(files.tmdb, function (meta) {
                    if (seq !== run) return;
                    if (!meta) {
                        // Nothing from TMDB: the server's picture after all,
                        // and a word when it is the key TMDB turned down.
                        // The panel just stayed empty (issue #226).
                        var bare = {};
                        if (files.spare) bare.art = files.spare;
                        if (Tmdb.keyRefused && Tmdb.keyRefused()) bare.note = I18n.t('tmdb.refusedPanel');
                        if (bare.art || bare.note) paint(files, bare);
                        return;
                    }
                    if (!meta.art && files.spare) meta.art = files.spare;
                    paint(files, meta);
                });
            }
            if (!files.info) { lookUp(); return; }
            readInfo(files.info, function (meta) {
                if (seq !== run) return;
                if (!meta) { lookUp(); return; }
                paint(files, meta);
                // The details are the file's own.  Only a picture it has
                // none of comes from TMDB, as it does in its row: without
                // this the row had a poster and the panel beside it none.
                if (files.art || meta.art || !files.tmdb || typeof Tmdb === 'undefined' || !Tmdb.poster) return;
                Tmdb.poster(files.tmdb, function (url) {
                    if (seq !== run || !url) return;
                    var withArt = {};
                    for (var k in meta) if (Object.prototype.hasOwnProperty.call(meta, k)) withArt[k] = meta[k];
                    withArt.art = url;
                    paint(files, withArt);
                });
            });
        }, SETTLE_MS);
    }

    /* Every browse list is drawn into the same <ul>.  Whenever its rows
     * change: make room for pictures and for the panel when there are rows
     * that have them, take both away when there are none (another folder,
     * Recently Played, a playlist).  A list that changes width may have
     * wrapped its names differently, so the cursor's row is then brought
     * back to where the list scrolling wants it. */
    var makeRoom = function () {};      // init: the panel's place, once a folder turns out to have one
    function init() {
        var ul = $('browse-list'), view = $('view-browse');
        if (!ul || !view) return;
        if (typeof UI !== 'undefined' && UI.onFocus) UI.onFocus(onFocus);
        if (typeof MutationObserver === 'undefined') return;
        var leaving = null;
        function update() {
            var has = !!ul.querySelector('li[data-meta]');
            clearTimeout(leaving);
            if (has === view.classList.contains('with-meta')) return;
            view.classList.toggle('with-meta', has);
            var at = ul.querySelector('li.focused');
            if (at) UI.focusOn(at);
        }
        makeRoom = update;
        new MutationObserver(function () {
            ul.classList.toggle('with-thumbs', !!ul.querySelector('li[data-art], li[data-tmdb]'));
            loadThumbs(ul);
            if (ul.querySelector('li[data-meta]')) { update(); return; }
            // Nothing to show: the panel is emptied now, but keeps its place
            // for a moment.  From one season to the next the list is briefly
            // just "Loading…", and would jump to full width and back.
            clearTimeout(settle); run++; paint(null);
            clearTimeout(leaving);
            leaving = setTimeout(update, PANEL_LINGER_MS);
        }).observe(ul, { childList: true });
    }

    return {
        pair:      pair,
        parse:     parse,
        forFolder: forFolder,
        forTitle:  forTitle,
        serverFilmArt: serverFilmArt,
        tag:       tag,
        tagFolder: tagFolder,
        guessFolder: guessFolder,
        artUri:    artUri,
        init:      init,
        // for the Node tests
        scroll:    SCROLL
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = MediaMeta;
