/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* ============================================================================
 * DLNA media servers (issue #131), web side.
 * ----------------------------------------------------------------------------
 * The background service finds the servers (SSDP needs UDP, which the page
 * can't send) and reads their folders; see the DLNA block in service.js.
 * Nothing is configured: the Servers list (js/servers.js) searches the LAN,
 * a single server opens straight away, and more are offered as a list.
 * The servers found stay listed there until the app closes.
 *
 * → on a server or a folder pins it to Favorites (issue #219).  A pinned
 * one opens from the address it was found at, without a search; when that
 * no longer answers the LAN is searched once for the same server.
 *
 * What a server lists plays from the http URL it gives, straight into
 * AVPlay — so a file opened here flows through the app's normal play path
 * and gets next/prev, auto-play, recents and resume like any other.
 * A DLNA title often has no extension, so an entry's kind comes from the
 * server's own class for it (video / audio / image), not from its name.
 * ==========================================================================*/

var DLNA = (function () {

    var BASE = 'http://127.0.0.1:8127';
    function base() { return (typeof SMB !== 'undefined' && SMB.getBase) ? SMB.getBase() : BASE; }

    function dbg(msg) { if (typeof Debug !== 'undefined' && Debug.send) Debug.send('DLNA', msg); }

    function request(method, url, body, timeout, cb) {
        var x = new XMLHttpRequest();
        x.open(method, url, true);
        if (body) x.setRequestHeader('Content-Type', 'application/json');
        x.timeout = timeout;
        x.onload = function () {
            try { cb(null, JSON.parse(x.responseText)); }
            catch (e) { cb(new Error('bad response')); }
        };
        x.onerror = function () { cb(new Error('service unreachable')); };
        x.ontimeout = function () { cb(new Error('timeout')); };
        x.send(body ? JSON.stringify(body) : null);
    }

    /* An entry's kind: the server's class, else the URL's extension. */
    function kindOf(e) {
        if (e.isDir) return 'dir';
        if (e.kind && e.kind !== 'other') return e.kind;
        return FileTypes.kind(String(e.url || '').split('?')[0].split('#')[0]);
    }
    function isPlayable(k) { return k === 'video' || k === 'audio'; }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function humanSize(n) {
        if (!n) return '';
        var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
        while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
        return (i ? n.toFixed(1) : n) + ' ' + u[i];
    }
    function clock(sec) {
        sec = Math.round(sec);
        var h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
        return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
    }

    /* The folders' entries as the app's lists want them: the playlist for
     * the player, the pictures for the viewer. */
    function playlistOf(entries) {
        return entries.filter(function (e) { return isPlayable(kindOf(e)); }).map(function (e) {
            var audio = kindOf(e) === 'audio';
            // from: where Recently Played got it, so a film deleted on the
            // server can be told from a web stream that is merely offline.
            var item = { uri: e.url, title: e.title, art: e.art || null, tagSrc: audio ? e.url : null,
                         subtitles: audio ? [] : subtitlesOf(e), from: 'dlna' };
            // The picture's size as the server gave it: the player's 4K /
            // 1080p badge on a TV whose AVPlay does not say (issue #226).
            if (!audio && e.width > 0 && e.height > 0) { item.width = e.width; item.height = e.height; }
            return item;
        });
    }
    /* Some servers (Serviio) title a file by its name, "Film (2016).mp4".
     * The ending says nothing here: the kind comes from the server. */
    function titleOf(e) {
        var t = String(e.title || '');
        if (e.isDir || !/[^.]\.[A-Za-z0-9]{2,5}$/.test(t)) return t;
        var k = FileTypes.kind(t);
        return k === 'video' || k === 'audio' || k === 'image' ? t.replace(/\.[A-Za-z0-9]{2,5}$/, '') : t;
    }
    /* A video with subtitle files beside it: the captions drawing
     * (js/icons.js), and how many when there are more than one. */
    function subsBadge(n) {
        return n ? '<span class="meta subs"><span class="glyph" data-icon="captions"></span>' + (n > 1 ? n : '') + '</span>' : '';
    }

    /* The subtitle files a server offers with a video (the service reads
     * them out of the Browse reply), as the player's sidecar entries.  A
     * caption URL is rarely a readable name, so they are named after the
     * video. */
    function subtitlesOf(e) {
        var subs = e.subs || [];
        return subs.map(function (s, i) {
            return { name: e.title + (subs.length > 1 ? ' ' + (i + 1) : '') + '.' + s.ext,
                     lang: s.lang || '', ext: s.ext, uri: s.url };
        });
    }
    function picturesOf(entries) {
        return entries.filter(function (e) { return kindOf(e) === 'image'; })
                      .map(function (e) { return { uri: e.url, title: e.title, size: e.size }; });
    }

    /* ── state ─────────────────────────────────────────────────────────── */
    var found = [];          // the servers the last search found
    var server = null;       // the one being browsed
    var stack = [];          // folders above this one: [{ id, title }]
    var folder = null;       // this folder: { id, title }
    var backHandler = null;
    var exitTo = null;       // where Back from the top goes: the Servers list, else Home
    var picked = false;      // opened from the Servers list: no list of our own above it
    var opened = null;       // the folders above the one openFolder was given, for its "search again"
    var searchRun = 0;       // counts searches started and screens left: an answer for an older count is dropped

    function list() { return document.getElementById('browse-list'); }
    function head(title, path) {
        UI.showView('view-browse');
        document.getElementById('browse-title').textContent = title;
        document.getElementById('browse-path').textContent = path;
    }
    /* meta: text on the right; extras: markup that goes before it.
     * fav: what → on this row pins (see favOf); the ♥ shows it is pinned.
     * seen: the file's WatchHistory state, for the check and the bar a USB
     * or SMB folder shows too. */
    function row(icon, name, meta, fav, seen, extras) {
        var li = document.createElement('li');
        var watched = !!(seen && seen.watched);
        if (watched) li.classList.add('watched-item');
        li.innerHTML = (watched ? '<span class="icon" title="' + esc(I18n.t('browse.watched')) + '">✓</span>'
                                : '<span class="icon">' + icon + '</span>') +
                       '<span class="name">' + esc(name) +
                           (seen && seen.progress !== null
                               ? '<span class="progress"><i style="width:' + Math.round(seen.progress * 100) + '%"></i></span>' : '') +
                       '</span>' +
                       (fav ? '<span class="fav-mark">♥</span>' : '') +
                       (extras || '') +
                       (meta ? '<span class="meta">' + esc(meta) + '</span>' : '');
        if (fav) {
            li.dataset.fav = JSON.stringify(fav);
            if (typeof Favorites !== 'undefined' && Favorites.find(fav)) li.classList.add('is-fav');
        }
        return li;
    }
    /* What pinning a server (no id) or one of its folders stores. */
    /* up: the ids of the folders above it, the topmost first (walkIds). */
    function favOf(s, id, title, up) {
        var fav = { kind: 'dlna', srv: String(s.id || s.control), srvName: s.name, control: s.control,
                    path: id || '0', name: id && id !== '0' ? title : s.name };
        // None above it is worth saying too: it lies at the top.
        if (up && fav.path !== '0') fav.up = up.slice();
        return fav;
    }
    /* The ids of the folders down to the one that is shown, the topmost
     * first.  A pinned folder brings the ones above it along (fav.up), so
     * a folder has the same ids above it whichever way it was reached
     * (issue #293). */
    var topUp = [];          // the ids above the pinned folder that was opened
    var topKnown = false;    // …and whether that folder knew them
    function walkIds() {
        var out = topUp.slice();
        stack.concat(folder ? [folder] : []).forEach(function (f) {
            if (f && f.id && f.id !== '0' && out.indexOf(f.id) < 0) out.push(f.id);
        });
        return out;
    }
    /* Whether the walk starts at the top of the server, so that walkIds is
     * everything above the folder. */
    function walkedFromTop() {
        var first = stack.concat(folder ? [folder] : [])[0];
        return topKnown || !!(first && first.id === '0');
    }
    /* A folder of this server as Settings → Look up at TMDB knows it. */
    function idPlace(id) {
        return Tmdb.where('dlna', String(server.id || server.control || ''), '#' + encodeURIComponent(id));
    }
    function message(icon, text) {
        list().innerHTML = '';
        list().appendChild(row(icon, text));
        UI.focusInList(list());
    }

    /* ── searching ─────────────────────────────────────────────────────── */
    /* Search the LAN; Back from what it finds goes to `back` when given. */
    function openBrowser(back) {
        exitTo = back || null;
        picked = false;
        setupBack();
        search();
    }
    /* A server from an earlier search, picked off the Servers list: Back
     * from its top folder goes to `back`, not to a list of our own. */
    function openFound(s, back) {
        exitTo = back || null;
        picked = true;
        setupBack();
        openServer(s);
    }
    /* A pinned server or folder (favOf), opened without a search.  It is
     * the top of what is shown: Back there goes to `back`.  With `above`,
     * the folders it was walked to through ([{ id, title }], the server's
     * root first), Back goes up those first: the folder the app was closed
     * in, opened again (js/session.js). */
    function openFolder(fav, back, above) {
        exitTo = back || null;
        picked = true;
        setupBack();
        server = { id: fav.srv, name: fav.srvName || fav.name, control: fav.control };
        topKnown = Array.isArray(fav.up);
        topUp = (topKnown ? fav.up : []).filter(function (i) { return typeof i === 'string' && i && i !== '0'; });
        opened = above;
        stack = (Array.isArray(above) ? above : []).filter(function (f) { return f && typeof f.id === 'string' && f.id; })
                    .map(function (f) { return { id: f.id, title: String(f.title || '') }; });
        var top = { id: fav.path, title: fav.path === '0' ? server.name : fav.name };
        folder = top;
        head(top.title, pathText());
        message('…', I18n.t('common.loading'));
        var run = ++searchRun;
        SMB.ensureService(function (err) {
            if (run !== searchRun) return;   // left meanwhile
            if (err) { dbg('service did not start: ' + err.message); unreachable(fav, err.message); return; }
            render(top, null, function (why) { if (run === searchRun) relocate(fav, top, why); });
        });
    }
    /* The address a pinned server was found at no longer answers: it may
     * have another IP now.  Search once, and go on at its new address. */
    function relocate(fav, top, why) {
        var run = ++searchRun, was = server;
        message('…', I18n.t('dlna.searching'));
        request('GET', base() + '/dlna/discover', null, 20000, function (err, res) {
            if (!err && res && res.ok) found = res.servers || [];
            if (run !== searchRun) return;   // left meanwhile
            var hit = err || !res || !res.ok ? null : sameServer(found, fav);
            if (!hit || hit.control === was.control) {
                dbg('pinned server ' + JSON.stringify(fav.srvName) + ' not found again: ' + why);
                unreachable(fav, why);
                return;
            }
            dbg('pinned server ' + JSON.stringify(fav.srvName) + ' is at ' + hit.control + ' now');
            if (typeof Favorites !== 'undefined' && Favorites.relocate) Favorites.relocate(fav.srv, hit.control);
            server = { id: fav.srv, name: hit.name || was.name, control: hit.control };
            render(top);
        });
    }
    /* The server a pinned entry is on, among those a search found: the one
     * with its id, else the only one with its name. */
    function sameServer(servers, fav) {
        var named = [];
        for (var i = 0; i < servers.length; i++) {
            if (String(servers[i].id || '') === String(fav.srv || '')) return servers[i];
            if (fav.srvName && servers[i].name === fav.srvName) named.push(servers[i]);
        }
        return named.length === 1 ? named[0] : null;
    }
    function unreachable(fav, why) {
        var ul = list();
        ul.innerHTML = '';
        ul.appendChild(row('!', why));
        var again = row('↻', I18n.t('dlna.searchAgain'));
        again.addEventListener('click', function () { openFolder(fav, exitTo, opened); });
        ul.appendChild(again);
        UI.focusInList(ul, again);
    }
    /* Servers the user hid from the lists (issue #226: four servers on the
     * network, one wanted).  Kept by the server's id, so a server that comes
     * back on another address stays hidden.  A pinned server stays pinned. */
    var HIDDEN_KEY = 'tessel_dlna_hidden_v1';
    var showingHidden = false;     // "Show hidden servers" pressed on this list
    function serverKey(s) { return String((s && (s.id || s.control)) || ''); }
    function hiddenKeys() {
        try { var l = JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]'); return Array.isArray(l) ? l : []; }
        catch (e) { return []; }
    }
    function isHidden(s) { return hiddenKeys().indexOf(serverKey(s)) >= 0; }
    function setHidden(key, hide) {
        var l = hiddenKeys().filter(function (k) { return k !== key; });
        if (hide) l.push(key);
        try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(l)); } catch (e) {}
        dbg((hide ? 'hid' : 'showing again') + ' server ' + key);
    }
    /* A server row ← can hide (or show again). */
    function markServerRow(li, s) {
        li.dataset.dlnaServer = serverKey(s);
        li.dataset.dlnaName = s.name;
        // OK held on a server chooses all of it for TMDB (issue #293).
        if (typeof Tmdb !== 'undefined' && Tmdb.where) {
            li.dataset.lookup = Tmdb.where('dlna', String(s.id || s.control || ''), '');
            li.dataset.lookupName = s.name || 'DLNA';
        }
        if (isHidden(s)) li.dataset.dlnaHidden = '1';
    }
    function foundServers() { return found.filter(function (s) { return !isHidden(s); }); }

    /* Whether `url` is served by a DLNA server this TV knows: one the last
     * search found or one that is pinned.  A dropped stream from one is
     * opened again where it was, as a share file is (issue #226). */
    function hostOf(u) {
        var m = /^https?:\/\/([^\/?#]+)/i.exec(String(u || ''));
        return m ? m[1].toLowerCase() : '';
    }
    /* The key of the known server that serves `url` (what Tmdb.where takes
     * for it), or ''.  A Continue watching card from before 1.69.0 was
     * kept with the folders above its film but not with its server
     * (issue #293). */
    function serverKeyOf(url) {
        var h = hostOf(url), key = '';
        if (!h) return '';
        found.forEach(function (s) { if (!key && hostOf(s.control) === h) key = serverKey(s); });
        if (!key && typeof Favorites !== 'undefined' && Favorites.list)
            Favorites.list().forEach(function (f) { if (!key && f.kind === 'dlna' && hostOf(f.control) === h) key = String(f.srv || ''); });
        return key;
    }
    function isServerUrl(url) {
        var h = hostOf(url);
        if (!h) return false;
        var controls = found.map(function (s) { return s.control; });
        if (typeof Favorites !== 'undefined' && Favorites.list)
            Favorites.list().forEach(function (f) { if (f.kind === 'dlna') controls.push(f.control); });
        return controls.some(function (c) { return hostOf(c) === h; });
    }
    /* Whether the server says the file behind `url` is no longer there:
     * cb(true) for a plain 404 or 410, cb(false) for anything else, a server
     * that is asleep or does not answer included (issue #226: a film deleted
     * on the server stayed in Continue watching).  One byte is asked for and
     * the answer is dropped as soon as its status is in. */
    var GONE_MS = 5000;
    function gone(url, cb) {
        var done = false;
        function finish(is) { if (done) return; done = true; cb(is); }
        try {
            var x = new XMLHttpRequest();
            x.open('GET', url, true);
            x.timeout = GONE_MS;
            try { x.setRequestHeader('Range', 'bytes=0-0'); } catch (e) {}
            x.onreadystatechange = function () {
                if (x.readyState < 2 || done) return;
                var status = x.status;
                finish(status === 404 || status === 410);
                try { x.abort(); } catch (e) {}
            };
            x.onerror = x.ontimeout = function () { finish(false); };
            x.send(null);
        } catch (e) { finish(false); }
    }
    function search() {
        server = null; folder = null; stack = [];
        head(I18n.t('dlna.title'), I18n.t('dlna.searching'));
        message('…', I18n.t('dlna.searching'));
        /* The search takes up to 20 seconds.  Someone who pressed Back in the
         * meantime is on another screen, without our Back handler: the answer
         * must not pull them back here (the next Back would close the app). */
        var run = ++searchRun;
        SMB.ensureService(function (err) {
            if (err) {
                dbg('service did not start: ' + err.message);
                if (run === searchRun) message('!', err.message);
                return;
            }
            request('GET', base() + '/dlna/discover', null, 20000, function (err2, res) {
                if (err2 || !res || !res.ok) {
                    var why = err2 ? err2.message : (res && res.error) || 'search failed';
                    dbg('search failed: ' + why);
                    if (SMB.dumpServiceLogs) SMB.dumpServiceLogs('dlna search');
                    if (run !== searchRun) return;   // left meanwhile
                    found = [];
                    showServers(why);
                    return;
                }
                found = res.servers || [];
                dbg('found ' + found.length + ' server(s): ' + found.map(function (s) { return s.name; }).join(', '));
                /* Pull the service's DLNA_ lines here too, not only on failure.
                 * A search that "succeeds" with the wrong servers is exactly the
                 * case where those lines are needed, and they are otherwise
                 * unreachable from off the TV. */
                if (SMB.dumpServiceLogs) SMB.dumpServiceLogs('dlna search');
                // Left meanwhile: the Servers list still gets what was found.
                if (run !== searchRun) return;
                showingHidden = false;
                var shown = foundServers();
                if (shown.length === 1 && found.length === 1) openServer(shown[0]);
                else showServers();
            });
        });
    }
    /* The servers found, or why there are none, with a way to look again. */
    function showServers(error) {
        server = null; folder = null; stack = [];
        if (typeof Session !== 'undefined') Session.at({ kind: 'servers' });
        head(I18n.t('dlna.title'), I18n.t('dlna.pickServer'));
        var ul = list();
        ul.innerHTML = '';
        var focus = null;
        var hiddenN = found.length - foundServers().length;
        found.forEach(function (s) {
            var hidden = isHidden(s);
            if (hidden && !showingHidden) return;
            var li = row('📁', s.name, hidden ? I18n.t('dlna.hiddenMeta') : '', favOf(s));
            li.dataset.dir = '1';
            markServerRow(li, s);
            li.addEventListener('click', function () { openServer(s); });
            ul.appendChild(li);
        });
        if (!found.length) {
            var none = row('i', error ? I18n.t('dlna.searchFailed', error) : I18n.t('dlna.none'));
            ul.appendChild(none);
        }
        if (hiddenN && !showingHidden) {
            var reveal = row('👁', I18n.t('dlna.showHidden', hiddenN));
            reveal.addEventListener('click', function () { showingHidden = true; showServers(error); });
            ul.appendChild(reveal);
        }
        var again = row('↻', I18n.t('dlna.searchAgain'));
        again.addEventListener('click', search);
        ul.appendChild(again);
        if (!found.length || hiddenN === found.length && !showingHidden) focus = again;
        UI.focusInList(ul, focus);
    }

    /* ── browsing ──────────────────────────────────────────────────────── */
    function openServer(s) {
        server = s;
        topUp = []; topKnown = false;
        stack = [];
        render({ id: '0', title: s.name });
    }
    /* The server, then the folders down to this one.  The top of the stack
     * is the server's root, or the pinned folder that was opened. */
    function pathText() {
        return [server.name].concat(stack.concat([folder]).filter(function (f) { return f.id !== '0'; })
                                         .map(function (f) { return f.title; })).join(' / ');
    }

    /* onFail(why): called instead of showing why the folder can't be read. */
    function render(f, focusTitle, onFail, again) {
        folder = f;
        if (typeof Session !== 'undefined') {
            // The ids above it go along only when they are all of them.
            var place = favOf(server, f.id, f.title, walkedFromTop() ? walkIds().filter(function (i) { return i !== f.id; }) : null);
            place.above = stack.slice();
            Session.at(place);
        }
        head(f.title, pathText());
        message('…', I18n.t('common.loading'));
        var srv = server, here = f, above = stack.slice();
        request('POST', base() + '/dlna/browse', { control: srv.control, id: f.id }, 30000, function (err, res) {
            if (server !== srv || folder !== here) return;   // left meanwhile
            /* No answer from the service itself (not: the service could not
             * reach the server).  The TV may have stopped it while the app
             * was off screen (issue #219): start it and ask once more. */
            if (err && !again) {
                dbg('browse got no answer from the service (' + err.message + '), starting it again');
                SMB.ensureService(function (down) {
                    if (server !== srv || folder !== here) return;   // left meanwhile
                    if (down) { dbg('service did not start: ' + down.message); if (onFail) onFail(err.message); else message('!', err.message); return; }
                    stack = above.slice();
                    render(here, focusTitle, onFail, true);
                });
                return;
            }
            if (err || !res || !res.ok) {
                var why = err ? err.message : (res && res.error) || 'browse failed';
                dbg('browse ' + JSON.stringify(here.id) + ' on ' + srv.name + ' failed: ' + why);
                if (SMB.dumpServiceLogs) SMB.dumpServiceLogs('dlna browse');
                if (onFail) onFail(why); else message('!', why);
                return;
            }
            var filter = Settings.get('browseFilter');
            var entries = (res.entries || []).filter(function (e) { return FileTypes.shown(filter, kindOf(e)); });
            entries.forEach(function (e) { e.title = titleOf(e); });
            // How many came with a picture size says at a glance whether the
            // badges can show (issue #226: an old service sent none).
            var sized = entries.filter(function (e) { return e.height; }).length;
            dbg('browse ' + JSON.stringify(here.id) + ': ' + entries.length + ' shown of ' + (res.entries || []).length +
                ', ' + sized + ' with resolution');
            draw(entries, focusTitle, function backHere(title) {
                return function (last) {
                    server = srv; stack = above.slice();
                    setupBack();
                    render(here, (last && last.title) || title);
                };
            });
        });
    }

    function draw(entries, focusTitle, backHere) {
        var ul = list();
        ul.innerHTML = '';
        var playlist = playlistOf(entries), pictures = picturesOf(entries), focus = null;
        // History is kept under the URL the server gives a file, the one
        // the player saves it under.
        var hist = typeof WatchHistory !== 'undefined' ? WatchHistory.snapshot() : null;
        // A video is looked up at TMDB by its title, as one in a USB or share
        // folder is by its file name (issue #226).  The folders above it
        // name the series of an episode titled only "S01E03".
        var lookUp = typeof MediaMeta !== 'undefined' && MediaMeta.forTitle ? MediaMeta.forTitle : null;
        // The server's picture of a film is a URL already.
        function artAt(url) { return { uri: url }; }
        var above = stack.concat([folder]).filter(function (f) { return f && f.id !== '0'; })
                         .map(function (f) { return f.title; }).join('/');
        // Kept with a film that is played, so its Continue watching card
        // can be looked up the way its row was.
        if (above) playlist.forEach(function (item) { if (!item.tagSrc) item.above = above; });
        // Where this folder is, for Settings → Look up at TMDB: its id on
        // the server and the id of every folder above it, one to a line,
        // so the same film under "All videos" lies elsewhere and a folder
        // opened through a favourite is the folder it is from the top
        // (issue #293).  The titles as they were walked from the top come
        // last: 1.69.0 chose by those.  It goes with a film that is played
        // too.
        var srvKey = String(server.id || server.control || '');
        var ids = walkIds(), fromTop = walkedFromTop();
        var walk = stack.concat([folder]);
        var byTitle = walk[0] && walk[0].id === '0';       // the titles are the whole way down
        var place = typeof Tmdb !== 'undefined' && Tmdb.where
            ? ids.map(idPlace).concat(byTitle ? [Tmdb.where('dlna', srvKey, above)] : []).join('\n') : '';
        if (place) playlist.forEach(function (item) { if (!item.tagSrc) item.lookup = place; });

        // No ".." row: RETURN goes up, as in every other list, and the
        // cursor starts on the first entry (issue #226).
        entries.forEach(function (e) {
            var k = kindOf(e), meta, extras = '';
            if (e.isDir) {
                // How many entries, when the server counted them.
                meta = e.count === 1 ? I18n.t('browse.oneItem') : e.count > 1 ? I18n.t('browse.items', e.count) : '';
            } else {
                meta = e.duration ? clock(e.duration) : humanSize(e.size);
                if (k === 'video') {
                    // 4K / 1080p, from the size the server lists with the file.
                    var res = typeof OsdFormat !== 'undefined' ? OsdFormat.resolution(e.width, e.height) : '';
                    if (res) extras += '<span class="meta badge">' + res + '</span>';
                    extras += subsBadge(e.subs ? e.subs.length : 0);
                }
            }
            var seen = hist && isPlayable(k) ? hist.state(e.url) : null;
            var li = row(FileTypes.icon(k), e.title, meta, e.isDir ? favOf(server, e.id, e.title, fromTop ? ids : null) : null, seen, extras);
            // A folder pinned before 1.69.1 does not know what lies above
            // it: it does now, seen in a walk from the top.
            if (e.isDir && fromTop && typeof Favorites !== 'undefined' && Favorites.ancestry) Favorites.ancestry(srvKey, e.id, ids);
            li.dataset.dir = e.isDir ? '1' : '0';
            // ← forgets what was watched; app.js reads what to forget off
            // the row.
            if (seen && seen.lastTs) { li.dataset.seen = '1'; li.dataset.history = 'dlna'; li.dataset.name = e.title; }
            // → marks a file that isn't finished as watched.
            if (seen && !seen.finished) { li.dataset.unfinished = 'dlna'; li.dataset.name = e.title; }
            if (k === 'other') li.classList.add('unopenable');
            if (isPlayable(k)) li.dataset.uri = e.url;
            if (lookUp && k === 'video') MediaMeta.tag(li, lookUp(e.title, above, e.art, place), e.title, artAt, e.title);
            // OK held on a folder chooses it for TMDB.
            if (e.isDir && place) {
                // Its own id first: that is what is chosen.
                li.dataset.lookup = idPlace(e.id) + '\n' + place;
                li.dataset.lookupName = (server.name || 'DLNA') + '/' + (above ? above + '/' : '') + e.title;
            }
            if (focusTitle && e.title === focusTitle) focus = li;
            li.addEventListener('click', function () {
                if (e.isDir) { stack.push(folder); render({ id: e.id, title: e.title }); return; }
                if (k === 'image') {
                    teardownBack();
                    var pi = 0;
                    for (var j = 0; j < pictures.length; j++) if (pictures[j].uri === e.url) { pi = j; break; }
                    Viewer.openImage(pictures, pi, backHere(e.title));
                    return;
                }
                if (!isPlayable(k)) { UI.toast(I18n.t('browse.cantOpen')); return; }
                var idx = 0;
                for (var i = 0; i < playlist.length; i++) if (playlist[i].uri === e.url) { idx = i; break; }
                teardownBack();
                if (window.VlcApp && window.VlcApp.play) window.VlcApp.play('dlna', playlist, idx, null, backHere(e.title));
            });
            ul.appendChild(li);
        });
        if (!entries.length) ul.appendChild(row('i', I18n.t('browse.empty')));

        if (window.VlcApp && window.VlcApp.markNowPlaying) window.VlcApp.markNowPlaying();
        UI.focusInList(ul, focus);
    }

    function goUp() {
        if (!server) { exit(); return; }
        if (stack.length) { var child = folder; render(stack.pop(), child.title); return; }
        if (!picked && found.length > 1) { showServers(); return; }
        exit();
    }
    function exit() {
        teardownBack();
        var back = exitTo;
        exitTo = null;
        if (back) { back(); return; }
        if (window.VlcApp && window.VlcApp.home) window.VlcApp.home();
        else UI.showView('view-home');
    }
    function setupBack() {
        if (backHandler) return;
        backHandler = Remote.push(function (code) {
            if (code === Remote.KEY.BACK) { if (UI.pickerOpen && UI.pickerOpen()) return false; goUp(); return true; }
            return false;
        });
    }
    function teardownBack() {
        searchRun++;
        if (backHandler) { Remote.pop(backHandler); backHandler = null; }
    }

    return {
        openBrowser: openBrowser,
        openFound:   openFound,
        openFolder:  openFolder,    // a pinned server or folder, from Favorites
        favOf:       favOf,         // the Servers list pins servers too
        found:       foundServers,  // the Servers list shows them too, the hidden ones left out
        markServerRow: markServerRow,
        isServerUrl: isServerUrl,
        serverKeyOf: serverKeyOf,
        gone:        gone,          // a file the server no longer has
        setHidden:   setHidden,
        detach:      teardownBack,
        redraw:      function (focusTitle) { if (server && folder) render(folder, focusTitle); },
        kindOf:      kindOf,        // exposed for the Node tests
        playlistOf:  playlistOf,    // exposed for the Node tests
        titleOf:     titleOf        // exposed for the Node tests
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = DLNA;
