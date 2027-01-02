/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Top-level app coordinator: state, view transitions, action dispatch.
 *
 * Views (mutually exclusive):
 *   home    — start screen with three tiles
 *   url     — keyboard-input URL entry
 *   browse  — file browser (USB / local roots), and a playlist's entries
 *   player  — fullscreen video with OSD
 *   viewer  — picture or text viewer (js/viewer.js) over a browser folder
 */

(function () {

    /* ── Recently-played (localStorage-backed, capped) ───────────────── */
    var RECENT_KEY = 'vlctv_recent_v1';
    function getRecent() {
        try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); }
        catch (e) { return []; }
    }
    function pushRecent(item) {
        if (!Settings.get('recentHistory')) return;   // switched off (issue #142)
        /* Subtitle entries carry a Tizen File object that won't survive
         * JSON.stringify (it serializes to {}).  Keep only the plain
         * fields needed to find the same sibling SRT on the next replay —
         * Browser.readSubtitleText will lazily re-resolve the File from
         * the path when it's actually needed.  Extracted-from-MP4 subs
         * are skipped: they live in wgt-private-tmp with random names and
         * get re-generated on next file open anyway. */
        var subs = (item.subtitles || [])
            .filter(function (s) { return s && !s._extracted; })
            .map(function (s) {
                var keep = {
                    name:     s.name,
                    lang:     s.lang || '',
                    ext:      s.ext  || '',
                    fullPath: s.fullPath || '',
                    uri:      s.uri || ''
                };
                if (s.loose) keep.loose = true;
                if (s.dir)   keep.dir = s.dir;
                return keep;
            });
        var entry = { uri: item.uri, title: item.title };
        if (subs.length) entry.subtitles = subs;
        // Where a share file's tags are read when it plays through the
        // transcode server (a URL; a USB File wouldn't survive JSON).
        if (typeof item.tagSrc === 'string') entry.tagSrc = item.tagSrc;
        if (typeof item.art === 'string') entry.art = item.art;
        if (item.from === 'dlna') entry.from = 'dlna';
        // The folders a media server's film lay in: what TMDB is asked
        // for its Continue watching card (MediaMeta.serverFilmArt).
        if (typeof item.above === 'string' && item.above) entry.above = item.above.slice(0, 300);
        // …and where that was, for Settings → Look up at TMDB (issue #293).
        if (typeof item.lookup === 'string' && item.lookup) entry.lookup = item.lookup.slice(0, 2000);
        if (item.width > 0 && item.height > 0) { entry.width = item.width; entry.height = item.height; }

        // The same USB file under the name the drive was mounted by last
        // time is the same entry (issue #181).
        var key = UsbPaths.key(entry.uri);
        var list = getRecent().filter(function (x) { return UsbPaths.key(x.uri) !== key; });
        list.unshift(entry);
        setRecent(list.slice(0, 20));
    }
    function setRecent(list) {
        try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (e) {}
    }
    /* Take one file off Recently Played, and so off Continue watching. */
    function removeRecent(uri) {
        var key = UsbPaths.key(uri);
        setRecent(getRecent().filter(function (x) { return UsbPaths.key(x.uri) !== key; }));
    }

    /* A share file stays in Recently Played under the URL it played from
     * then: straight off the share, or through the transcode server with
     * the server's address and token in it.  Opened from there later, that
     * may be the wrong way by now: an MKV with DTS sound that went straight
     * to the TV before a transcode server was paired cannot play that way,
     * while the same file from its folder goes through the server (issue
     * #226).  Each entry is brought to the URL the file gets today, its
     * watched mark and position along with it, and a file kept under two
     * URLs becomes one entry. */
    function shareRefOfOld(uri) {
        if (typeof SMB === 'undefined' || !SMB.historyRef) return null;
        var ref = SMB.historyRef(uri);
        if (ref) return ref;
        // A /play URL of a transcode server at another address than today's.
        var u = String(uri || '');
        if (!/^https?:\/\/[^\/?#]+\/play\?/.test(u) || /[?&](dav|src)=/.test(u)) return null;
        function q(n) {
            var m = new RegExp('[?&]' + n + '=([^&]*)').exec(u);
            try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
        }
        var path = q('path');
        if (!path) return null;
        var host = q('host'), share = q('share');
        var srv = host ? (SMB.findServer ? SMB.findServer(host, share) : null) : '';
        return srv === null ? null : { srv: srv, path: path };
    }
    /* A file or folder deleted from a share (Settings → Manage files on
     * shares): the file, or every file that was in the folder, comes off
     * Recently Played and so off Continue watching, and a pinned folder
     * that is gone comes off Favorites.  Neither has anything to open. */
    function dropDeletedFromShare(srv, path, isDir) {
        if (typeof SMB === 'undefined' || !SMB.refAt) return;
        var list = getRecent();
        var kept = list.filter(function (e) { return !SMB.refAt(shareRefOfOld(e.uri), srv, path, isDir); });
        if (kept.length !== list.length) setRecent(kept);
        if (!isDir || typeof Favorites === 'undefined') return;
        Favorites.list().forEach(function (f) {
            if (f.kind !== 'smb') return;
            var ref = { srv: String(f.srv || ''), path: String(f.path || '').replace(/\/+$/, '') };
            if (SMB.refAt(ref, srv, path, false) || SMB.refAt(ref, srv, path, true)) Favorites.remove(f.id);
        });
    }
    /* A file or folder renamed on a share, from path `from` to path `to`:
     * Recently Played, and so Continue watching, opens the file under its
     * new name, with its cover, its tags and the subtitle files of a
     * renamed folder; a pinned folder is found again.  A file listed by
     * its old name shows the new one. */
    function followRenameOnShare(srv, from, to, isDir) {
        if (typeof SMB === 'undefined' || !SMB.refAt) return;
        from = String(from || '').replace(/\/+$/, ''); to = String(to || '').replace(/\/+$/, '');
        if (!from || !to || from === to) return;
        function base(p) { return p.slice(p.lastIndexOf('/') + 1); }
        function under(path) { return to + path.slice(from.length); }
        // Where the file a URL names is now, or null when it didn't move.
        function movedPath(url) {
            if (typeof url !== 'string') return null;
            var ref = shareRefOfOld(url);
            return SMB.refAt(ref, srv, from, isDir) ? (isDir ? under(ref.path) : to) : null;
        }
        function movedStream(url) {
            var p = movedPath(url);
            return p ? SMB.streamUrl(p, srv) : null;
        }
        var list = getRecent(), changed = false;
        list.forEach(function (e) {
            var p = movedPath(e.uri);
            if (p) {
                e.uri = SMB.historyKey(srv, p);
                if (!isDir && e.title === base(from)) e.title = base(to);
                changed = true;
            }
            ['tagSrc', 'art'].forEach(function (k) {
                var u = movedStream(e[k]);
                if (u) { e[k] = u; changed = true; }
            });
            (e.subtitles || []).forEach(function (sub) {
                var u = sub ? movedStream(sub.uri) : null;
                if (!u) return;
                sub.uri = u;
                if (!isDir && sub.name === base(from)) sub.name = base(to);
                changed = true;
            });
        });
        if (changed) setRecent(list);
        if (!isDir || typeof Favorites === 'undefined' || !Favorites.repath) return;
        Favorites.list().forEach(function (f) {
            if (f.kind !== 'smb') return;
            var ref = { srv: String(f.srv || ''), path: String(f.path || '').replace(/\/+$/, '') };
            if (SMB.refAt(ref, srv, from, false)) Favorites.repath(f.id, to, f.name === base(from) ? base(to) : f.name);
            else if (SMB.refAt(ref, srv, from, true)) Favorites.repath(f.id, under(ref.path), f.name);
        });
    }
    /* The subtitle files that carry a renamed film's name (d.subs, from
     * the row) get its new name too, one after the other: Film.en.srt
     * becomes New.en.srt.  One that can't be renamed (a file of that name
     * is there already) is left as it was and the rest go on.
     * done(renamed, failed): [{ from, to }] and [{ name, error }]. */
    function renameSubsOnShare(d, newName, done) {
        var todo = [], renamed = [], failed = [];
        (d.subs || []).forEach(function (name) {
            var to = typeof SubMatch !== 'undefined' ? SubMatch.renamedSub(d.name, newName, name) : null;
            if (to) todo.push({ from: name, to: to });
        });
        var folder = String(d.dir || '').replace(/\/+$/, '');
        (function next() {
            var job = todo.shift();
            if (!job) return done(renamed, failed);
            SMB.renameEntry(folder + '/' + job.from, false, job.to, function (err, newPath) {
                if (err) failed.push({ name: job.from, error: err.message });
                else {
                    renamed.push(job);
                    followRenameOnShare(d.srv, folder + '/' + job.from, newPath || folder + '/' + job.to, false);
                }
                next();
            });
        })();
    }
    function refreshRecent() {
        if (typeof SMB === 'undefined' || !SMB.historyKey) return;
        var list = getRecent(), out = [], seen = {}, changed = false;
        list.forEach(function (e) {
            var ref = shareRefOfOld(e.uri);
            var now = ref ? SMB.historyKey(ref.srv, ref.path) : null;
            if (now && now !== e.uri) {
                WatchHistory.move(e.uri, now);
                if (typeof Debug !== 'undefined') Debug.browse('recent: ' + e.title + ' now plays from ' + now.split('?')[0]);
                e.uri = now;
                changed = true;
            }
            var k = UsbPaths.key(e.uri);
            if (seen[k]) { changed = true; return; }   // the newer one is kept
            seen[k] = true;
            out.push(e);
        });
        if (changed) setRecent(out);
    }

    /* Where a Recently Played entry is, for the line beside its name: the
     * share and folder, the drive and folder, or a stream's address, never
     * the URL with its token (issue #226). */
    function recentWhere(uri) {
        var u = String(uri || '');
        var ref = shareRefOfOld(u);
        if (ref) {
            var srv = SMB.serverById ? SMB.serverById(ref.srv) : null;
            var dir = ref.path.replace(/\/[^\/]*$/, '');
            return (srv && srv.host ? '\\\\' + srv.host + '\\' + srv.share : '') + dir.replace(/\//g, '\\');
        }
        // A file on a drive that is read through the background service:
        // the drive and folder, not the service's address (issue #261).
        var usb = UsbPaths.split(u) || UsbPaths.split(UsbPaths.servicePath(u));
        if (usb) return 'USB' + usb.rest.replace(/\/[^\/]*$/, '');
        var m = /^([a-z]+):\/\/([^\/?#]*)([^?#]*)/i.exec(u);
        if (m && /^file$/i.test(m[1])) return m[3].replace(/\/[^\/]*$/, '');
        if (m) return m[2] + m[3].replace(/\/[^\/]*$/, '');
        return u.replace(/\/[^\/]*$/, '');
    }

    function clearRecent() {
        try { localStorage.removeItem(RECENT_KEY); } catch (e) {}
    }
    /* The Home tiles that follow a setting: Recently Played (issue #142),
     * and Servers, which is only a refusal while network access is off.
     * The grid lays out whichever tiles are left, still centred; with
     * Recently Played hidden the cursor starts on Favorites. */
    function applyHomeTiles() {
        var recent  = document.querySelector('.tile[data-action="browse-recent"]');
        if (recent) recent.classList.toggle('hidden', !Settings.get('recentHistory'));
        var servers = document.querySelector('.tile[data-action="browse-servers"]');
        if (servers) servers.classList.toggle('hidden', NetworkAccess.level() === 'none');
        renderContinue();
    }

    /* The trail above a list follows the path and the title the list
     * modules write, whichever of them writes and in whatever order. */
    function watchBrowsePath() {
        var path = document.getElementById('browse-path');
        var title = document.getElementById('browse-title');
        var crumbs = document.getElementById('browse-crumbs');
        if (!path || !title || !crumbs) return;
        function draw() {
            var text = Breadcrumb.format(path.textContent, title.textContent);
            if (crumbs.textContent !== text) crumbs.textContent = text;
        }
        draw();
        if (typeof MutationObserver === 'undefined') return;
        var seen = new MutationObserver(draw), how = { childList: true, characterData: true, subtree: true };
        seen.observe(path, how);
        seen.observe(title, how);
    }

    /* What a list's rows say between them, drawn once the rows are in:
     * how many entries there are, beside the title, and on a started file
     * what is left of it in place of its length.  Every list module marks
     * a playable row with its address (data-uri), so the watch history
     * can be asked here, for all of them. */
    /* "12 min left", and "2:12 h left" from an hour on, like the length
     * it stands beside. */
    function leftText(ms) {
        var l = OsdFormat.left(ms);
        return l.hours ? I18n.t('home.hoursLeft', l.hours) : I18n.t('home.minLeft', l.minutes);
    }
    var COUNTED_ICONS = { 'folder': 1, 'film': 1, 'music': 1, 'image': 1, 'file-text': 1, 'list': 1,
                          'file': 1, 'hard-drive': 1, 'star': 1, 'check': 1 };
    function drawBrowseSummary() {
        var ul = document.getElementById('browse-list');
        var view = document.getElementById('view-browse');
        var count = document.getElementById('browse-count');
        if (!ul || !view || !count) return;
        var hist = null, n = 0, actions = false;
        for (var i = 0; i < ul.children.length; i++) {
            var li = ul.children[i];
            // Play all / Shuffle all: buttons beside the title, not entries.
            if (li.classList.contains('folder-play')) { actions = true; continue; }
            var drawn = li.querySelector('.icon > svg, .glyph > svg');
            var icon = drawn ? String(drawn.getAttribute('class')).replace(/^ic ic-/, '') : '';
            if (COUNTED_ICONS[icon] === 1) n++;
            var uri = li.dataset ? li.dataset.uri : '';
            var name = li.querySelector('.name');
            if (!uri || !name || li.querySelector('.left') || !li.querySelector('.progress')) continue;
            hist = hist || WatchHistory.snapshot();
            var seen = hist.state(uri);
            if (seen.left === null || seen.finished) continue;
            var left = document.createElement('span');
            left.className = 'meta left';
            left.textContent = leftText(seen.left);
            li.insertBefore(left, name.nextSibling);
            li.classList.add('has-left');
        }
        var text = n === 0 ? '' : n === 1 ? I18n.t('browse.oneItem') : I18n.t('browse.items', n);
        if (count.textContent !== text) count.textContent = text;
        view.classList.toggle('has-actions', actions);
    }
    function watchBrowseList() {
        var ul = document.getElementById('browse-list');
        if (!ul) return;
        drawBrowseSummary();
        if (typeof MutationObserver === 'undefined') return;
        new MutationObserver(drawBrowseSummary).observe(ul, { childList: true, subtree: true });
    }

    /* ── Home: Continue watching (issue #226) ────────────────────────
     * The newest few entries of Recently Played that were not played to
     * the end, as cards above the sources.  OK on one plays it the way
     * its row in Recently Played does, from here: leaving the player
     * comes back to the home screen. */
    var CONTINUE_MAX = 4;
    /* The file PLAY was pressed on, by its history key: that one opens
     * at its saved position with no Continue / Start over question. */
    var skipResumeAskFor = null;
    var continueShown = null;       // what the row was last drawn from

    function continueItems() {
        if (!Settings.get('recentHistory')) return [];
        refreshRecent();
        var hist = WatchHistory.snapshot(), list = getRecent(), out = [];
        for (var i = 0; i < list.length && out.length < CONTINUE_MAX; i++) {
            var seen = hist.state(list[i].uri);
            if (!seen.finished) out.push({ item: list[i], seen: seen });
        }
        return out;
    }

    /* The icon for a card without a picture: by what the file is, and a
     * globe for a stream, which has no extension to go by. */
    function continueIcon(item) {
        // By the name first: a share file's URL ends in /play or /smb/stream,
        // with the file in its query, and read as a stream (issue #226).
        var kind = FileTypes.kind(item.title || '');
        if (kind === 'other') kind = FileTypes.kind(String(item.uri || '').split(/[?#]/)[0]);
        if (kind === 'audio') return 'music';
        if (kind === 'image') return 'image';
        if (kind === 'other' && /^(https?|rtsp|rtmp|rtp|udp|mms):/i.test(item.uri || '')) return 'globe';
        return 'film';
    }

    /* A card's name without a media file's ending, as the DLNA list shows
     * one: "S28E01 - Pilot", not "S28E01 - Pilot.mkv". */
    function cardTitle(t) {
        t = String(t || '');
        if (!/[^.]\.[A-Za-z0-9]{2,5}$/.test(t)) return t;
        var k = FileTypes.kind(t);
        return k === 'video' || k === 'audio' ? t.replace(/\.[A-Za-z0-9]{2,5}$/, '') : t;
    }

    /* The second line of the source tiles is one line.  Where it does not
     * fit on one, in a longer language with all five tiles on screen, it
     * is left off every tile rather than cut short on some (issue #226). */
    function fitTileSubs() {
        var row = document.querySelector('.home-tiles');
        if (!row) return;
        row.classList.remove('no-subs');
        var subs = row.querySelectorAll('.tile-sub'), cut = false;
        for (var i = 0; i < subs.length && !cut; i++)
            if (subs[i].offsetParent !== null && subs[i].scrollWidth > subs[i].clientWidth + 1) cut = true;
        if (cut) row.classList.add('no-subs');
    }

    /* Recently Played as a list to play from. */
    function recentPlaylist() {
        return getRecent().map(function (item) {
            return { uri: item.uri, title: item.title, subtitles: item.subtitles, tagSrc: item.tagSrc, art: item.art,
                     width: item.width, height: item.height, from: item.from, above: item.above, lookup: item.lookup };
        });
    }

    /* Play a Continue watching card.  A USB file is looked up first: its
     * drive may be mounted under another name than when it was played
     * (issue #181), as openRecent() does for its rows. */
    var continueOpening = false;
    function playContinue(uri) {
        if (continueOpening) return;
        continueOpening = true;
        var want = UsbPaths.key(uri);
        UsbPaths.relocate(typeof tizen !== 'undefined' ? tizen.filesystem : null,
                          getRecent().map(function (p) { return p.uri; }), function (moves) {
            continueOpening = false;
            if (Object.keys(moves).length) {
                var stored = UsbPaths.relocateItems(getRecent(), moves);
                if (stored.changed) setRecent(stored.list);
            }
            // Left the home screen while the drives were asked.
            if (state.view !== 'home') { skipResumeAskFor = null; return; }
            var playlist = recentPlaylist();
            for (var i = 0; i < playlist.length; i++)
                if (UsbPaths.key(playlist[i].uri) === want) { playFromList('home', playlist, i, null); return; }
            skipResumeAskFor = null;
        });
    }

    /* OK held down on a Continue watching card (issue #226): Play, or take
     * it off the list.  A short press plays as before, on the key's release;
     * should the release never come, the menu opens all the same, with Play
     * on top. */
    var HOLD_MS = 700;
    var cardHold = null;            // { card, timer, menu }
    function focusedCard() {
        var el = state.view === 'home' ? document.querySelector('#home-continue .focused') : null;
        return el && el.classList.contains('continue-card') ? el : null;
    }
    function holdCard(card) {
        // A menu closed with Back leaves its hold behind.
        if (cardHold && cardHold.menu && document.getElementById('picker').classList.contains('hidden')) {
            Remote.pop(swallowHeldOk);
            cardHold = null;
        }
        if (cardHold) return;       // the TV repeats a held key
        cardHold = { card: card, menu: false };
        cardHold.timer = setTimeout(function () {
            if (!cardHold) return;
            cardHold.menu = true;
            cardMenu(card);
        }, HOLD_MS);
    }
    function releaseCard() {
        var h = cardHold;
        if (!h) return;
        clearTimeout(h.timer);
        if (h.menu) { h.released = true; Remote.pop(swallowHeldOk); return; }
        cardHold = null;
        h.card.click();
    }
    /* While the key that opened the menu is still down, the TV keeps
     * repeating it: those repeats must not pick Play in the menu. */
    function swallowHeldOk(code) {
        return code === Remote.KEY.ENTER && !!cardHold && cardHold.menu && !cardHold.released;
    }
    function cardMenu(card) {
        var uri = card.dataset.uri, title = card.dataset.title;
        openPicker(title, [
            { code: 'play',   name: I18n.t('continue.play') },
            { code: 'remove', name: I18n.t('continue.remove') }
        ], 'play', function (val) {
            Remote.pop(swallowHeldOk);
            cardHold = null;
            if (val === 'play') { card.click(); return; }
            if (val !== 'remove') return;
            removeRecent(uri);
            UI.toast(I18n.t('recent.removed', title));
            renderContinue();
            UI.refreshFocusables();
            var first = document.querySelector('#home-continue .continue-card') || document.querySelector('.home-tiles .tile');
            if (first) UI.focusOn(first);
        });
        Remote.push(swallowHeldOk);
    }
    /* OK held on a file or folder of a share, with Settings → Manage files
     * on shares on: Open, Rename, Delete.  Same pattern as the cards above:
     * a short press opens on release. */
    var rowHold = null;             // { row, timer, menu, released }
    function focusedSmbRow() {
        if (!browseShowing()) return null;
        var li = document.querySelector('#browse-list li.focused');
        if (!li) return null;
        // …or on a folder of any list, with Settings → Look up at TMDB on
        // "Only chosen folders": choose it, or take it off (issue #293).
        if (lookupChoice(li)) return li;
        return Settings.get('fileOps') && li.dataset.smbEntry ? li : null;
    }
    function holdRow(li) {
        if (rowHold && rowHold.menu && document.getElementById('picker').classList.contains('hidden')) {
            Remote.pop(swallowHeldRowOk);
            rowHold = null;
        }
        if (rowHold) return;
        rowHold = { row: li, menu: false };
        rowHold.timer = setTimeout(function () {
            if (!rowHold) return;
            rowHold.menu = true;
            rowMenu(li);
        }, HOLD_MS);
    }
    function releaseRow() {
        var h = rowHold;
        if (!h) return;
        clearTimeout(h.timer);
        if (h.menu) { h.released = true; return; }
        rowHold = null;
        h.row.click();
    }
    function swallowHeldRowOk(code) {
        return code === Remote.KEY.ENTER && !!rowHold && rowHold.menu && !rowHold.released;
    }
    function endRowHold() { Remote.pop(swallowHeldRowOk); rowHold = null; }
    function rowMenu(li) {
        var d = null, tmdb = lookupChoice(li);
        var files = Settings.get('fileOps') && !!li.dataset.smbEntry;
        if (files) { try { d = JSON.parse(li.dataset.smbEntry); } catch (e) { d = null; } }
        if (!d && !tmdb) { endRowHold(); return; }
        var options = [{ code: 'open', name: I18n.t(!d || d.isDir ? 'fileOps.openFolder' : 'fileOps.open') }];
        if (tmdb) options.push({ code: tmdb.code, name: tmdb.name });
        if (d) {
            options.push({ code: 'rename', name: I18n.t('fileOps.rename') });
            options.push({ code: 'delete', name: I18n.t('fileOps.delete') });
        }
        options.push({ code: 'cancel', name: I18n.t('common.cancel') });
        var nameEl = li.querySelector('.name');
        openPicker(d ? d.name : (nameEl && nameEl.firstChild ? nameEl.firstChild.textContent : tmdb.label), options, 'open', function (val) {
            endRowHold();
            if (val === 'open') { li.click(); return; }
            if (tmdb && val === tmdb.code) { takeLookupChoice(tmdb); return; }
            if (val === 'rename') { setTimeout(function () { askRowRename(d); }, 0); return; }
            if (val === 'delete') setTimeout(function () { confirmRowDelete(li, d); }, 0);
        });
        Remote.push(swallowHeldRowOk);
    }
    function askRowRename(d) {
        openTextPicker(I18n.t('fileOps.renameTitle', d.name), d.name, function (newName) {
            newName = newName.replace(/^\s+|\s+$/g, '');
            if (!newName || newName === d.name) return;
            if (/[\\\/:*?"<>|]/.test(newName)) { UI.toast(I18n.t('fileOps.badName')); return; }
            SMB.renameEntry(d.path, d.isDir, newName, function (err, newPath) {
                if (err) {
                    UI.toast(I18n.t('fileOps.renameFailed', d.name, err.message));
                    SMB.redrawIf(d.srv, d.dir, d.name);
                    return;
                }
                if (newPath) followRenameOnShare(d.srv, d.path, newPath, d.isDir);
                renameSubsOnShare(d, newName, function (renamed, failed) {
                    if (failed.length) UI.toast(I18n.t('fileOps.renamedSubFailed', d.name, newName, failed[0].name, failed[0].error));
                    else if (renamed.length) UI.toast(I18n.t('fileOps.renamedSubs', d.name, newName, renamed.length));
                    else UI.toast(I18n.t('fileOps.renamed', d.name, newName));
                    SMB.redrawIf(d.srv, d.dir, newName);
                });
            });
        });
    }
    function confirmRowDelete(li, d) {
        openPicker(I18n.t(d.isDir ? 'fileOps.confirmFolder' : 'fileOps.confirmFile', d.name), [
            { code: 'keep',   name: I18n.t('common.cancel') },
            { code: 'delete', name: I18n.t('fileOps.deleteForever') }
        ], 'keep', function (val) {
            if (val !== 'delete') return;
            var sib = li.nextElementSibling || li.previousElementSibling;
            var nextName = sib && sib.dataset.smbEntry ? JSON.parse(sib.dataset.smbEntry).name : null;
            UI.toast(I18n.t('fileOps.deleting', d.name));
            SMB.removeEntry(d.path, d.isDir, function (err, n) {
                if (err) UI.toast(I18n.t('fileOps.deleteFailed', d.name, err.message));
                else {
                    UI.toast(d.isDir ? I18n.t('fileOps.deletedFolder', d.name, n) : I18n.t('fileOps.deleted', d.name));
                    dropDeletedFromShare(d.srv, d.path, d.isDir);
                }
                SMB.redrawIf(d.srv, d.dir, err ? d.name : nextName);
            });
        });
    }
    window.addEventListener('keyup', function (ev) {
        if (ev.keyCode === Remote.KEY.ENTER && cardHold) releaseCard();
        if (ev.keyCode === Remote.KEY.ENTER && rowHold) releaseRow();
    });

    /* PLAY on a Continue watching card: true when the cursor was on one. */
    function resumeFocusedCard() {
        var card = document.querySelector('#home-continue .focused');
        if (!card || !card.resumeNow) return false;
        card.resumeNow();
        return true;
    }

    /* A film deleted on a DLNA server has nothing to open, and unlike a
     * file deleted from a share here, the app is not told (issue #226).  So
     * the server is asked about each card that came from one, at most once
     * in GONE_ASK_MS: a card whose file the server says it no longer has
     * comes off Recently Played and so off this row.  A server that is
     * asleep or away says nothing, and its cards stay. */
    var GONE_ASK_MS = 300000;
    var goneAsked = {};             // uri → when its server was last asked
    function dropGoneDlna(items) {
        if (typeof DLNA === 'undefined' || !DLNA.gone) return;
        items.forEach(function (c) {
            var uri = c.item.uri, now = Date.now();
            if (c.item.from !== 'dlna' && !(DLNA.isServerUrl && DLNA.isServerUrl(uri))) return;
            if (goneAsked[uri] && now - goneAsked[uri] < GONE_ASK_MS) return;
            goneAsked[uri] = now;
            DLNA.gone(uri, function (is) {
                if (!is) return;
                if (typeof Debug !== 'undefined') Debug.browse('no longer on its media server: ' + uri);
                var at = focusedCard(), was = at && at.dataset.uri;
                removeRecent(uri);
                if (state.view !== 'home') return;
                renderContinue();
                UI.refreshFocusables();
                // The cursor stays on its card; from the one that went, it
                // goes to the first that is left.
                if (!at) return;
                var cards = document.querySelectorAll('#home-continue .continue-card'), to = null;
                for (var i = 0; i < cards.length; i++) if (cards[i].dataset.uri === was) to = cards[i];
                to = to || cards[0] || document.querySelector('.home-tiles .tile');
                if (to) UI.focusOn(to);
            });
        });
    }

    /* Where the film of a card lay, for Settings → Look up at TMDB
     * (issue #293).  A card from before 1.69.0 was kept with the folders
     * above its film only: its server is told by the film's address. */
    function cardLookup(item) {
        if (item.lookup) return item.lookup;
        if (!item.above || typeof DLNA === 'undefined' || !DLNA.serverKeyOf || typeof Tmdb === 'undefined' || !Tmdb.where) return '';
        var key = DLNA.serverKeyOf(item.uri);
        return key ? Tmdb.where('dlna', key, item.above) : '';
    }
    function renderContinue() {
        var wrap = document.getElementById('home-continue-wrap');
        var row  = document.getElementById('home-continue');
        if (!wrap || !row) return;
        var items = continueItems();
        dropGoneDlna(items);
        // Drawn again only when something changed, so the cursor finds the
        // card it was on when the home screen comes back.
        var sig = JSON.stringify(items.map(function (c) {
            return [c.item.uri, c.item.title, c.item.art || '', c.seen.progress, c.seen.left];
        // …and whose pictures are wanted: the cards follow that setting.
        }).concat([[Settings.get('serverPictures'), typeof Tmdb !== 'undefined' && Tmdb.enabled(),
                    Settings.get('tmdbScope'), Settings.get('tmdbFolders')]]));
        if (sig === continueShown) return;
        continueShown = sig;
        row.innerHTML = '';
        wrap.classList.toggle('hidden', !items.length);
        var hint = document.getElementById('hint-resume');
        if (hint) hint.classList.toggle('hidden', !items.length);
        var hold = document.getElementById('hint-hold');
        if (hold) hold.classList.toggle('hidden', !items.length);
        items.forEach(function (c, i) {
            var card = document.createElement('div');
            card.className = 'tile continue-card';
            card.setAttribute('role', 'button');
            card.setAttribute('tabindex', '0');
            if (i === 0) card.setAttribute('data-focus', '');
            var left = c.seen.left !== null ? leftText(c.seen.left) : '';
            card.innerHTML =
                '<div class="continue-art"><span data-icon="' + continueIcon(c.item) + '"></span>' +
                    (c.seen.progress !== null ? progressBar(c.seen) : '') + '</div>' +
                '<div class="continue-name">' + escapeHtml(cardTitle(c.item.title)) + '</div>' +
                '<div class="continue-sub">' + escapeHtml(left) + '</div>';
            var own = typeof c.item.art === 'string' && c.item.art ? c.item.art : '';
            var frame = card.firstChild;
            /* The card's picture; spare is tried when it does not load. */
            function picture(src, spare) {
                if (!src) return;
                var img = document.createElement('img');
                img.alt = '';
                var tried = false;
                // No picture after all: the icon underneath stays.  One off a
                // share may only want the service started and the share
                // connected, which on the home screen nothing has done yet.
                img.onerror = function () {
                    var srv = !tried && typeof SMB !== 'undefined' && SMB.streamServerOf ? SMB.streamServerOf(img.src) : null;
                    if (srv !== null && SMB.ensureConnected) {
                        tried = true;
                        SMB.ensureConnected(srv, function (e) {
                            if (e) { if (img.parentNode) img.parentNode.removeChild(img); return; }
                            img.src = src + (src.indexOf('?') >= 0 ? '&' : '?') + 'again=1';
                        });
                        return;
                    }
                    if (img.parentNode) img.parentNode.removeChild(img);
                    picture(spare, '');
                };
                img.src = src;
                frame.appendChild(img);
            }
            // A film from a media server, with TMDB's pictures wanted: TMDB's
            // wide picture of it, and the server's where TMDB has none
            // (issue #226).  Every other card shows the picture it has.
            var fromServer = c.item.from === 'dlna' ||
                (typeof DLNA !== 'undefined' && DLNA.isServerUrl && DLNA.isServerUrl(c.item.uri));
            // Music keeps its cover: a song's title is no film to look up.
            // (A server's music carries tagSrc; its films often have no
            // ending to tell them by.)
            var icon = continueIcon(c.item);
            var film = fromServer && !c.item.tagSrc && icon !== 'music' && icon !== 'image';
            if (film && typeof MediaMeta !== 'undefined' && MediaMeta.serverFilmArt) {
                MediaMeta.serverFilmArt(c.item.title, c.item.above, function (url) {
                    picture(url || own, url ? own : '');
                }, cardLookup(c.item));
            } else picture(own, '');
            card.dataset.uri = c.item.uri;
            card.dataset.title = c.item.title || '';
            card.addEventListener('click', function () { playContinue(c.item.uri); });
            // PLAY: carry on where it stopped, without the question.
            card.resumeNow = function () {
                skipResumeAskFor = UsbPaths.key(c.item.uri);
                playContinue(c.item.uri);
            };
            row.appendChild(card);
        });
        Icons.decorate(row);
    }

    /* ── Watched marks and resume positions: js/watch-history.js ─────
     * A file is marked watched when playback finishes (oncomplete) or the
     * user leaves after ≥ 90 % of it; anything short of that keeps its
     * position so the file can pick up where it left off. */
    /* Aim the resume seek this far BEFORE the saved position.  AVPlay can
     * only land on keyframes and rounds the seek target forward to the
     * next one (~5-6 s GOPs are typical), so an exact-target seek ends up
     * PAST where the user left off.  Backing off 10 s makes the snap land
     * at or just before the exit point — replaying a few seconds of
     * context instead of silently skipping content. */
    var RESUME_BACKOFF_MS = 10000;
    /* Prev doubles as Restart: past this point in the file it seeks to 0,
     * and only a press within the first seconds jumps to the previous item
     * (the music-player convention).  Also the floor for dimming the OSD
     * button when there is neither a previous item nor anything to rewind. */
    var RESTART_THRESHOLD_MS = 3000;

    // Where the error hints send people for the transcode server.
    var RELEASES_URL = 'github.com/PatrickSt1991/tessel-tizen-tv/releases';

    /* ── State ────────────────────────────────────────────────────── */
    var state = {
        view:       'home',        // home | url | browse | player
        browseDir:  null,          // current Tizen File or null at root listing
        browseAtRoot: true,        // true when listing the virtual roots
        browseRoot: null,          // { name, fullPath } of the virtual root being browsed, if known
        browsePinned: null,        // { id, path } of the pinned folder opened from Favorites, if any
        browseTrail: [],           // the folders opened on the way down to browseDir, for Back
        playingUri: null,
        playingTitle: '',
        // Where the current playback was launched from, so exiting the
        // player returns to that menu instead of always jumping home.
        origin:     'home',        // 'browse' | 'recent' | 'url' | 'home'
        originDir:  null,          // Tizen File of the browse folder when origin==='browse'
        // Ordered playable siblings + position, powering auto-play / next-prev.
        playlist:   [],            // [{ uri, title, subtitles }]
        playlistIndex: -1,
        // Set while smart routing plays a share file directly instead of
        // through the transcode server: { uri, title, opts } to replay if the
        // direct open never starts.  See retryThroughServer().
        directFallback: null,
        // The URL AVPlay was given for the file that plays: the share proxy's
        // own address when smart routing plays a share file directly.
        openedUrl:  null,
        // Reopens after the share stream broke off mid-file: { uri, n }.
        // See recoverDroppedStream().
        dropRetries: null,
        // The file an error was shown for, so the end of what was buffered
        // does not count as the end of the film (issue #233).
        failedUri:  null,
        // Set while the browse view lists a playlist's entries: what BACK does
        // there instead of going up a folder.  See openPlaylist().
        listBack:   null,
        // The playlist being shown, so leaving the player can return to it:
        // { src, entries, group }.
        playlistView: null,
        // Where leaving the player goes when the list came from elsewhere
        // (the SMB browser hands this over): fn({ uri, title }).
        originBack: null,
        // Music playing on while the user browses, with the mini-player up
        // (issue #105).  See minimizePlayer().
        background: false,
        playingIsAudio: false,
        // Files that failed in a row in the background, so a folder of
        // broken files can't cycle forever under repeat-all.
        bgErrors:   0
    };
    // Latest progress sample, used to decide partial-watch → watched on exit.
    var lastProgress = { time: 0, duration: 0 };
    // Throttle for the periodic resume-position checkpoint.
    var lastResumeSaveAt = 0;
    // Set once the current file's duration has been passed to MediaInfo.
    var durationNoted = false;
    /* Store the duration AVPlay reports for the browser's length column.
     * Only USB files are stored, since only they carry a File object. */
    function noteDuration(ms) {
        var item = state.playlist[state.playlistIndex];
        if (!item || !item.file || item.uri !== state.playingUri) return;
        MediaInfo.put({ uri: item.uri, size: item.file.fileSize, mtime: item.file.modified }, { dur: ms });
    }
    // Whether the OSD Prev button is currently lit as "Restart".
    var prevRestartLit = false;

    /* When the TV goes to standby, Tizen suspends the WebView.  AVPlay does
     * NOT survive this cleanly: on wake the session comes back with A/V
     * desync (short standby) or in a broken state where every operation
     * returns a codec-shaped error (long standby — the "MKV couldn't be
     * played" false report in issue #42).  Instead of trusting whatever
     * AVPlay hands back, we snapshot the current file + position on hidden
     * and re-open it from scratch on visible.  See onVisibilityChange +
     * the pendingResume block in the onstatechange('playing') handler. */
    var standbySnapshot = null;
    var pendingResume   = null;

    /* ── Init ─────────────────────────────────────────────────────── */
    /* index.html starts out hidden (class app-pending on <html>) until the
     * home screen is complete.  The scripts load one after the other, and
     * a TV drew the page in between: the tiles without their icons and
     * without the Continue watching row, which then pushed them down
     * (issue #226).  Shown whatever happens in start(), an error included. */
    function init() {
        try { start(); }
        finally { document.documentElement.classList.remove('app-pending'); }
    }
    function start() {
        Remote.init();
        Clock.start();
        // The drawings for data-icon in the markup, and for the glyphs the
        // list modules put in their rows (js/icons.js).
        Icons.decorate(document.body);
        Icons.watch(document.getElementById('browse-list'));
        watchBrowsePath();
        watchBrowseList();
        // The home screen is shown from half a dozen places: its Continue
        // watching row follows whatever was played since.
        UI.onView(function (id) {
            if (id === 'view-home') { renderContinue(); fitTileSubs(); }
            // The server lists (SMB, WebDAV, DLNA) show this view themselves:
            // without this the app went on thinking it was on the home screen.
            if (id === 'view-browse') state.view = 'browse';
        });
        watchOsdForSubtitles();
        applyKeyHints();

        // Wire button data-action click → dispatch.  Buttons stay
        // keyboard-activatable too because UI.activateFocused() calls click().
        document.body.addEventListener('click', function (ev) {
            var t = ev.target.closest('[data-action]');
            if (t) handleAction(t.dataset.action, t);
        });

        // Collapsible Settings sections (issue #28): clicking a section
        // toggle expands or collapses the next-sibling .settings-group it
        // points at via data-toggle.  Because the collapsed state uses
        // display:none, the inputs inside fall out of the focusable list
        // and the D-pad can't accidentally land on them — which is what
        // was popping the on-screen keyboard repeatedly and lagging /
        // crashing the app on slower Tizen firmware.
        document.body.addEventListener('click', function (ev) {
            var t = ev.target.closest('.settings-section-toggle');
            if (!t) return;
            // A header in the left pane already shows its group: OK steps
            // into it (issue #226).  One inside a group opens and closes.
            if (isSettingsNav(t)) { enterSettingsGroup(t); return; }
            var grp = document.getElementById(t.getAttribute('data-toggle'));
            if (grp) setSettingsGroup(t, grp, grp.classList.contains('is-collapsed'));
        });
        // The right pane follows the cursor down the left one, and the
        // help line follows it everywhere in Settings.
        UI.onFocus(function (el) {
            if (!el.closest || !el.closest('#view-settings')) return;
            if (isSettingsNav(el)) selectSettingsGroup(el);
            showSettingsHelp(el);
        });

        UI.onFocus(updateOsdKeys);

        watchPlaylistList();
        MediaMeta.init();
        wireTmdbKey();
        wireOsubKey();
        wireKeysFromPhone();

        // Preset URL chips
        document.querySelectorAll('.preset').forEach(function (el) {
            el.addEventListener('click', function () {
                document.getElementById('url-input').value = el.dataset.url;
                openUrl(el.dataset.url);
            });
        });

        // Global remote handler — dispatched per current view
        Remote.push(globalKeyHandler);

        // Player events
        Player.setListener('onstatechange', function (s) {
            if (typeof Debug !== 'undefined') Debug.player('state → ' + s);
            updatePlayPauseButton(s);
            updateMiniPlayer();
            if (s === 'playing') {
                state.bgErrors = 0;
                /* Don't clear the watchdog here — it needs to keep running so
                 * it can detect the "PLAYING but stuck at time=0" case.  The
                 * watchdog disarms itself once it sees time advancing. */
                hideSpinner();
                showOSD(true);
                scheduleOSDHide();
                applyLanguagePreferences();
                updateSpeedButton();   // Player.open reset speed to 1×; reflect it on the OSD
                // The picture's size and the tracks are known from here on.
                // 'oninfoupdated' only comes for a file whose container the
                // app reads itself, which a DLNA MP4 is not (issue #226).
                osdInfoKnown = true;
                armSubsOff();
                updateOsdHdr(false);

                /* Post-standby resume (issue #42): apply the saved position
                 * + paused state once the freshly-reopened file is actually
                 * playing.  Left paused so pressing Play resumes on the
                 * user's terms rather than blasting audio on TV wake. */
                if (pendingResume) {
                    var pr = pendingResume; pendingResume = null;
                    if (typeof Debug !== 'undefined')
                        Debug.player('standby-resume: seekTo=' + pr.pos + ' paused=' + pr.paused);
                    try {
                        if (pr.pos > 1500) {
                            Player.seekTo(pr.pos);
                            if (pr.announce) UI.toast(I18n.t('player.resumedFrom', fmtTime(pr.pos)));
                        }
                        if (pr.paused) Player.pause();
                    } catch (e) {}
                }
            }
        });
        Player.setListener('onerror', function (msg) {
            var text = typeof msg === 'string' ? msg
                       : (msg && msg.message ? msg.message : JSON.stringify(msg));
            if (typeof Debug !== 'undefined') Debug.error('player onerror: ' + text);
            probeHlsAfterError();
            // A web HLS stream has more than one way to be played (issue #255).
            var hlsStep = hlsWayFailed(text);
            if (hlsStep === true) return;
            if (hlsStep) text = hlsStep;
            if (retryThroughServer('player error: ' + text)) return;
            // If the failing URL is an SMB or WebDAV proxy stream, drain the
            // service's ring-buffer log to the PC listener so we can diagnose
            // what the proxy was doing when AVPlay gave up.  The URL AVPlay
            // had, not the file's own: smart routing plays a share file the
            // server sent straight from the proxy (issue #233).
            if (isProxyStream(state.openedUrl) || isProxyStream(state.playingUri)) {
                try { SMB.dumpServiceLogs('player error'); } catch (e) {}
            }
            if (/connection|network|timeout/i.test(text) && recoverDroppedStream('player error: ' + text)) return;
            // A USB file that isn't there (the drive was unplugged, or the
            // file deleted) fails as PLAYER_ERROR_INVALID_URI, which on an
            // MKV read as a codec problem (issue #181).  Ask the drives
            // before blaming the file.
            var failed = state.playingUri;
            if (typeof tizen === 'undefined' || !tizen.filesystem || !UsbPaths.split(failed)) {
                // An HLS stream: what its segments are decides the message.
                whenHlsProbed(function () { if (state.playingUri === failed) showError(text); });
                return;
            }
            UsbPaths.exists(tizen.filesystem, failed, function (there) {
                if (state.playingUri !== failed) return;
                if (there === false) {
                    if (typeof Debug !== 'undefined') Debug.error('not on any USB drive: ' + failed);
                    showError(I18n.t('err.fileGone'), 'gone');
                } else {
                    showError(text);
                }
            });
        });
        Player.setListener('onbuffering', function (active) {
            if (active) showSpinner(I18n.t('player.buffering'));
            else hideSpinner();
        });
        Player.setListener('onprogress', function (p) {
            lastProgress = { time: (p && p.time) || 0, duration: (p && p.duration) || 0 };
            if (hlsChain && !hlsChain.noted && lastProgress.time > 0 && hlsChain.uri === state.playingUri)
                HlsWays.played(hlsChain);   // this way works: start there next time
            if (lastProgress.duration && !durationNoted) {
                durationNoted = true;
                noteDuration(lastProgress.duration);
            }
            // A committed scrub seek stays "waiting" until the playhead
            // lands near its target (async AVPlay seeks report the pre-seek
            // position for a while), with a timeout for failed seeks.
            if (scrub.waiting && !scrub.active &&
                (Math.abs(lastProgress.time - scrub.pos) <= SCRUB_SETTLE_TOL_MS ||
                 Date.now() - scrub.commitAt > SCRUB_SETTLE_MAX_MS))
                scrub.waiting = false;
            // While scrubbing or settling, the bar shows the preview
            // position, not the real playhead.
            if (!scrub.active && !scrub.waiting)
                updateProgress(p && p.time, p && p.duration);
            updateSkipOffer();
            if (state.background) updateMiniProgress();
            // Prev lights up as Restart once past the first seconds.
            var canRestart = lastProgress.time > RESTART_THRESHOLD_MS;
            if (canRestart !== prevRestartLit) { prevRestartLit = canRestart; updateNextPrevButtons(); }
            // Checkpoint the position every 5 s so it survives a power-off
            // or app kill where exitPlayer never gets a chance to run.
            if (state.playingUri && lastProgress.time >= WatchHistory.RESUME_MIN_MS &&
                Date.now() - lastResumeSaveAt > 5000) {
                lastResumeSaveAt = Date.now();
                WatchHistory.saveResumePos(state.playingUri, lastProgress.time, lastProgress.duration);
                WatchSync.progress(state.playingUri);
            }
        });
        Player.setListener('oncomplete', function () {
            // The player plays out what it had buffered after the stream
            // broke off, then calls that the end.  Not the end of the film:
            // nothing is marked watched and nothing plays next (issue #233).
            if (state.failedUri && state.failedUri === state.playingUri) {
                if (typeof Debug !== 'undefined') Debug.player('oncomplete after an error: not the end of the file, ignored');
                return;
            }
            if (lastProgress.duration && lastProgress.time < lastProgress.duration - EARLY_END_MS &&
                (isProxyStream(state.openedUrl) || isDlnaStream(state.playingUri))) {
                if (typeof Debug !== 'undefined')
                    Debug.player('oncomplete at ' + lastProgress.time + ' of ' + lastProgress.duration + ' ms: the stream ended early');
                if (recoverDroppedStream('stream ended early')) return;
                showError(I18n.t('player.connectionLost'));
                return;
            }
            if (Settings.get('repeatMode') === 'one' && state.playingUri) {
                if (typeof Debug !== 'undefined') Debug.player('oncomplete: repeating');
                Player.seekTo(0);
                Player.play();
                return;
            }
            // A file that played to the end counts as watched.
            WatchHistory.markWatched(state.playingUri);
            WatchSync.push(state.playingUri);
            // Auto-play the next sibling if enabled and one exists; repeat-all
            // goes on by definition, wrapping round at the end.
            if ((Settings.get('autoPlay') || Settings.get('repeatMode') === 'all') && playNext(true)) return;
            UI.toast(I18n.t('player.finished'));
            if (state.background) stopBackground();
            else exitPlayer();
        });
        // A track being read out of the container, or one that turned out
        // unreadable — the only place the user hears about either.
        Player.setListener('onsubnotice', function (msg) {
            if (msg) UI.toast(msg);
        });
        Player.setListener('oninfoupdated', function () { updateOsdHdr(false); loadSkipSegments(); });
        Player.setListener('onsubsupdated', function () {
            // Tracks the container declared but AVPlay never listed land
            // here — give an unmatched language preference another go.
            retrySubtitlePreference();
            // MP4 embedded-sub extraction completed.  If the CC menu is
            // currently open, re-render it so the new entries appear.
            var menu = document.getElementById('track-menu');
            if (menu && !menu.classList.contains('hidden')) {
                openTrackMenu();
            }
        });

        // Reflow display rect on size changes
        window.addEventListener('resize', Player.setDisplayRect);

        // Standby-safe playback restore (issue #42).
        document.addEventListener('visibilitychange', onVisibilityChange);

        // Second path for dedicated remote media keys (issue #42): on some
        // Samsung Smart Monitors the remote's Play / Pause / FF / RW keys
        // never arrive as `keydown` events at all — they're routed through
        // Chromium's MediaSession API instead.  Register handlers so those
        // remotes control playback too.  Only meaningful for the HTML5
        // backend (MP4/HLS); the AVPlay backend doesn't own a media element
        // and never becomes the browser's "active" media session, so this
        // is best-effort — the tvinputdevice path in remote.js remains the
        // primary route for AVPlay files.
        installMediaSessionHandlers();

        applyHomeTiles();            // Recently Played / Servers tiles on or off
        UI.showView('view-home');
        updateRepeatButton();        // reflect saved repeat preference on OSD
        updateShuffleButton();       // reflect saved shuffle preference on OSD
        /* A mode saved by an older build that no longer exists — the zoom
           and crop modes AVPlay turned out to be incapable of — would show
           as Fit on the OSD while the stored value said otherwise. */
        if (!AspectRatio.isKnown(Settings.get('aspectMode'))) Settings.set('aspectMode', 'fit');
        updateAspectButton();        // reflect the saved aspect mode on the OSD
        SubtitleStyle.apply();       // push saved subtitle appearance onto the overlay
        // Back where the app was when the TV closed it off screen (issue
        // #219), else straight on to the chosen screen (issue #149).
        var left = Session.take(Date.now());
        if (!left || !reopenPlace(left)) openStartScreen();
    }

    /* The TV closed the app while it was off screen and it has just been
     * started again (js/session.js): open the screen or folder it was on.
     * A folder opens with the folders above it in reach of Back, as when it
     * was walked to.  false when there is nothing to open there any more,
     * and the start screen is to come up instead. */
    function reopenPlace(p) {
        if (typeof Debug !== 'undefined') Debug.view('back where the app was: ' + p.kind + (p.path ? ' ' + p.path : ''));
        var onNetwork = p.kind === 'servers' || p.kind === 'smb' || p.kind === 'webdav' || p.kind === 'dlna';
        if (onNetwork && NetworkAccess.level() === 'none') return false;
        switch (p.kind) {
            case 'home':      Session.at(p); return true;
            case 'favorites': return openFavorites() !== false;
            case 'recent':
                if (!Settings.get('recentHistory') || !getRecent().length) return false;
                openRecent();
                return true;
            case 'settings':  openSettings(); return true;
            case 'url':       openUrlView(); return true;
            case 'usb-roots': openBrowserAtRoot(); return true;
            case 'servers':   Servers.openBrowser(); return true;
            case 'usb':       openUsbFolder(p, true, true); return true;
            case 'smb':       return SMB.openFolder(p.srv, p.path, backToHome);
            case 'webdav':    return WebDAV.openFolder(p.srv, p.path, backToHome);
            case 'dlna':      DLNA.openFolder(p, backToHome, p.above); return true;
        }
        return false;
    }

    /* Open the screen Settings → Start screen names, as if its Home tile
     * had been pressed: Home stays underneath, so Back from that screen
     * lands there the same way it does after pressing the tile.  Recently
     * Played switched off, or a list that turns out empty (its tile only
     * toasts), leaves the app on Home. */
    function openStartScreen() {
        var code = Settings.get('startScreen');
        // A pinned folder or server (issue #219): Back from it is Home.
        var fav = StartScreen.favoriteOf(code);
        if (fav) {
            if (fav.kind !== 'usb' && NetworkAccess.level() === 'none') return;
            if (typeof Debug !== 'undefined') Debug.view('start screen: favorite ' + fav.kind + ' ' + fav.name);
            openFavorite(fav, true);
            return;
        }
        var action = StartScreen.actionFor(code);
        if (!action) return;
        if (code === 'recent' && !Settings.get('recentHistory')) return;
        if (code === 'servers' && NetworkAccess.level() === 'none') return;
        if (typeof Debug !== 'undefined') Debug.view('start screen: ' + code);
        handleAction(action);
    }

    /* ── Action dispatcher ────────────────────────────────────────── */
    function handleAction(action, el) {
        if (typeof Debug !== 'undefined') Debug.action(action);
        switch (action) {
            case 'open-url':           openUrlView(); break;
            case 'browse-usb':         openBrowserAtRoot(); break;
            case 'browse-servers':     if (NetworkAccess.checkFeature(I18n.t('home.servers'), Servers.openBrowser)) Servers.openBrowser(); break;
            // No longer tiles — the Servers tile covers all three — but a
            // start screen chosen before 1.31.0 still names one of them.
            case 'browse-smb':         if (NetworkAccess.checkFeature(I18n.t('home.smb'), SMB.openBrowser)) SMB.openBrowser(); break;
            case 'browse-dlna':        if (NetworkAccess.checkFeature(I18n.t('home.dlna'), DLNA.openBrowser)) DLNA.openBrowser(); break;
            case 'browse-webdav':      if (NetworkAccess.checkFeature(I18n.t('home.webdav'), WebDAV.openBrowser)) WebDAV.openBrowser(); break;
            case 'browse-recent':      openRecent(); break;
            case 'browse-favorites':   openFavorites(); break;
            case 'open-settings':      openSettings(); break;
            case 'open-current-url': {
                var v = document.getElementById('url-input').value.trim();
                if (v) openUrl(v);
                else UI.toast(I18n.t('url.enterFirst'));
                break;
            }
            case 'fetch-remote-url':   fetchRemoteUrl(); break;
            case 'save-current-url':   saveCurrentUrl(); break;
            case 'play-saved':         playSaved(el.dataset.id); break;
            case 'saved-menu':         openSavedMenu(el.dataset.id); break;
            case 'saved-edit-done':    finishSavedEdit(); break;
            case 'saved-edit-cancel':  closeSavedEdit(); break;
            case 'back-home':          backToHome(); break;
            case 'play-pause':         Player.togglePause(); scheduleOSDHide(); break;
            case 'stop':               exitPlayer(); break;
            case 'prev':               handlePrev(); break;
            case 'next':               if (!playNext(false)) UI.toast(I18n.t('player.noNext'));     break;
            case 'rewind':             Player.seekRel(-10000); flashOSD(); break;
            case 'forward':            Player.seekRel( 10000); flashOSD(); break;
            case 'seek-backward':      Player.seekRel(-60000); flashOSD(); break;
            case 'seek-forward':       Player.seekRel( 60000); flashOSD(); break;
            case 'toggle-repeat':      toggleRepeat(); break;
            case 'toggle-shuffle':     toggleShuffle(); break;
            case 'open-speed-picker':  openSpeedPicker(); break;
            case 'open-aspect-picker': openAspectPicker(); break;
            case 'open-track-menu':    openTrackMenu(); break;
            case 'close-track-menu':   closeTrackMenu(); break;
            case 'open-file-info':     toggleFileInfo(); break;
            case 'open-more-menu':     openMoreMenu(); break;
            case 'close-file-info':    closeTrackMenu(); break;
            case 'setting-ui-lang':       openUiLangPicker(); break;
            case 'setting-start-screen':  openStartScreenPicker(); break;
            case 'setting-audio-lang':    openLangPicker('audioLang',    I18n.t('settings.audioLang'), LanguageList.forAudio());    break;
            case 'setting-audio-lang2':   openLangPicker('audioLang2',   I18n.t('settings.audioLang2'), LanguageList.forSubtitle2()); break;
            case 'setting-subtitle-lang': openLangPicker('subtitleLang', I18n.t('settings.subtitleLang'), LanguageList.forSubtitle()); break;
            case 'setting-subtitle-lang2': openLangPicker('subtitleLang2', I18n.t('settings.subtitleLang2'), LanguageList.forSubtitle2()); break;
            case 'setting-subtitle-files': openSubtitleFilesPicker(); break;
            case 'setting-save-subs':     openSaveSubsPicker(); break;
            case 'setting-repeat-mode':   openRepeatPicker(); break;
            case 'setting-auto-play':     openAutoPlayPicker(); break;
            case 'setting-resume-mode':   openResumeModePicker(); break;
            case 'setting-shared-history': openSharedHistoryPicker(); break;
            case 'setting-recent':        openRecentPicker(); break;
            case 'setting-network':       openNetworkPicker(); break;
            case 'setting-recent-clear':  confirmRecentClear(); break;
            case 'setting-shuffle':       openShufflePicker(); break;
            case 'setting-aspect-mode':   openAspectPicker(); break;
            case 'setting-browse-filter': openBrowseFilterPicker(); break;
            case 'setting-show-hidden':   openShowHiddenPicker(); break;
            case 'setting-file-ops':      openFileOpsPicker(); break;
            case 'setting-folder-play':   openFolderPlayPicker(); break;
            case 'setting-key-hints':     openKeyHintsPicker(); break;
            case 'setting-skip-chapters': openSkipChaptersPicker(); break;
            case 'setting-subtitle-ass-hold': openSubAssHoldPicker(); break;
            case 'setting-show-meta':     openShowMetaPicker(); break;
            case 'setting-server-pictures': openServerPicturesPicker(); break;
            case 'setting-tmdb-scope':    openTmdbScopePicker(); break;
            case 'setting-tmdb-folders':  openTmdbFoldersPicker(); break;
            case 'setting-list-scroll':   openListScrollPicker(); break;
            case 'setting-time-format':   openTimeFormatPicker(); break;
            case 'setting-show-support':  openShowSupportPicker(); break;
            case 'setting-slideshow-interval': openSlideshowPicker(); break;
            case 'setting-network-buffer': openNetworkBufferPicker(); break;
            case 'setting-subtitle-size':     openSubtitlePicker('subtitleSize',     I18n.t('settings.subSize'),     SubtitleStyle.forSize());     break;
            case 'setting-subtitle-font':     openSubtitlePicker('subtitleFont',     I18n.t('settings.subFont'),     SubtitleStyle.forFont());     break;
            case 'setting-subtitle-color':    openSubtitlePicker('subtitleColor',    I18n.t('settings.subColor'),    SubtitleStyle.forColor());    break;
            case 'setting-subtitle-weight':   openSubtitlePicker('subtitleWeight',   I18n.t('settings.subWeight'),   SubtitleStyle.forWeight());   break;
            case 'setting-subtitle-position': openSubtitlePicker('subtitlePosition', I18n.t('settings.subPosition'), SubtitleStyle.forPosition()); break;
            case 'setting-subtitle-bg':       openSubtitlePicker('subtitleBg',       I18n.t('settings.subBg'),       SubtitleStyle.forBg());       break;
            case 'setting-subtitle-ass':      openSubtitlePicker('subtitleAss',      I18n.t('settings.subAss'),      SubtitleStyle.forAss());      break;
            case 'close-picker':       closePicker(); break;
        }
    }

    /* ── URL playback ─────────────────────────────────────────────── */
    function openUrlView() {
        closeSavedEdit(true);
        renderSavedStreams();
        UI.showView('view-url'); state.view = 'url';
        Session.at({ kind: 'url' });
    }
    function openUrl(url, title) {
        if (!NetworkAccess.check(url, null, function () { openUrl(url, title); })) return;
        title = title || urlBaseName(url);
        // A channel or song list can't go to AVPlay as it is (issue #110):
        // read it first.  An HLS manifest turns out to be one when read, and
        // is then played exactly as before — so is anything that can't be
        // read here, which leaves AVPlay to try it.
        if (Playlist.isPlaylistUrl(url)) {
            openPlaylist({
                title:   title,
                url:     url,
                read:    function (cb) { fetchBytes(url, cb); },
                resolve: function (ref) { return Playlist.resolveUrl(ref, url); },
                playAsStream: function () { playStreamUrl(url, title); },
                // Drawn again: a channel may have been saved in the list.
                back:    function () { renderSavedStreams(); UI.showView('view-url'); state.view = 'url'; }
            });
            return;
        }
        playStreamUrl(url, title);
    }
    function playStreamUrl(url, title) {
        state.origin    = 'url';
        state.originDir = null;
        state.playlist  = [{ uri: url, title: title }];
        state.playlistIndex = 0;
        playUri(url, title, { askResume: true });
    }

    /* ── Saved streams (issue #119) ───────────────────────────────────
     * The user's own named list on the URL screen: OK on a chip plays it,
     * the ⋯ chip beside it edits, moves or removes it.  Saving and editing
     * share one name + URL form that takes the screen while it's open. */
    var savedEditing = null;           // id being edited, '' for a new one, null when closed
    var savedMenuFor = null;           // whose ⋯ menu was opened last, to come back to

    function renderSavedStreams() {
        var box  = document.getElementById('saved-streams');
        var list = document.getElementById('saved-streams-list');
        if (!box || !list) return;
        var items = SavedStreams.list();
        list.innerHTML = '';
        items.forEach(function (s) {
            var row = document.createElement('div');
            row.className = 'saved-item';
            var play = document.createElement('button');
            play.className = 'preset saved-stream';
            play.dataset.action = 'play-saved';
            play.dataset.id = s.id;
            play.textContent = s.name;
            play.title = s.url;
            var more = document.createElement('button');
            more.className = 'preset saved-more';
            more.dataset.action = 'saved-menu';
            more.dataset.id = s.id;
            more.textContent = '⋯';
            more.setAttribute('aria-label', I18n.t('saved.options', s.name));
            row.appendChild(play);
            row.appendChild(more);
            list.appendChild(row);
        });
        box.classList.toggle('hidden', !items.length);
        if (state.view === 'url') UI.refreshFocusables();
    }

    /* Focus a saved stream's chip once the list has been drawn again;
     * Play when the list has nothing left to land on. */
    function focusSaved(id, which) {
        setTimeout(function () {
            var el = id && document.querySelector('#saved-streams-list [data-action="' +
                         (which || 'play-saved') + '"][data-id="' + id + '"]');
            UI.focusOn(el || document.querySelector('#view-url [data-action="open-current-url"]'));
        }, 0);
    }

    function playSaved(id) {
        var s = SavedStreams.get(id);
        if (!s) return;
        document.getElementById('url-input').value = s.url;
        openUrl(s.url, s.name);
    }

    function saveCurrentUrl() {
        var url = document.getElementById('url-input').value.trim();
        if (!url) { UI.toast(I18n.t('url.enterFirst')); return; }
        var dup = SavedStreams.findByUrl(url);
        if (dup) { UI.toast(I18n.t('saved.already', dup.name)); focusSaved(dup.id); return; }
        openSavedEdit('', urlBaseName(url), url);
    }

    function openSavedEdit(id, name, url) {
        savedEditing = id;
        document.getElementById('saved-name').value = name;
        document.getElementById('saved-url').value  = url;
        document.getElementById('view-url').classList.add('editing');
        UI.refreshFocusables();
        UI.focusOn(document.getElementById('saved-name'));
    }
    /* quiet: closing on the way into the screen, nothing to put focus back on. */
    function closeSavedEdit(quiet) {
        var id = savedEditing;
        savedEditing = null;
        var view = document.getElementById('view-url');
        if (!view.classList.contains('editing')) return;
        view.classList.remove('editing');
        UI.refreshFocusables();
        if (!quiet) focusSaved(id, id ? 'saved-menu' : null);
    }
    function finishSavedEdit() {
        var name = document.getElementById('saved-name').value;
        var url  = document.getElementById('saved-url').value.trim();
        if (!url) { UI.toast(I18n.t('url.enterFirst')); return; }
        var s = savedEditing ? SavedStreams.update(savedEditing, name, url)
                             : SavedStreams.add(name, url);
        if (!s) return;
        savedEditing = null;
        document.getElementById('view-url').classList.remove('editing');
        renderSavedStreams();
        UI.toast(I18n.t('saved.saved', s.name));
        focusSaved(s.id);
    }

    function openSavedMenu(id) {
        var items = SavedStreams.list();
        var at = -1;
        for (var i = 0; i < items.length; i++) if (items[i].id === id) at = i;
        if (at < 0) return;
        var s = items[at];
        savedMenuFor = id;
        var opts = [{ code: 'edit', name: I18n.t('saved.edit') }];
        if (at > 0)                opts.push({ code: 'up',   name: I18n.t('saved.moveUp') });
        if (at < items.length - 1) opts.push({ code: 'down', name: I18n.t('saved.moveDown') });
        opts.push({ code: 'remove', name: I18n.t('saved.remove') });
        openPicker(s.name, opts, null, function (code) {
            if (code === 'edit') {
                setTimeout(function () { openSavedEdit(s.id, s.name, s.url); }, 0);
                return;
            }
            if (code === 'remove') { confirmSavedRemove(s); return; }
            SavedStreams.move(s.id, code === 'up' ? -1 : 1);
            renderSavedStreams();
            focusSaved(s.id, 'saved-menu');
        });
    }
    function confirmSavedRemove(s) {
        // The picker that asked closes once this returns; open the next one after.
        setTimeout(function () {
            openPicker(I18n.t('saved.removeConfirm', s.name), [
                { code: 'remove', name: I18n.t('saved.remove') },
                { code: 'keep',   name: I18n.t('common.cancel') }
            ], 'keep', function (code) {
                if (code === 'remove') {
                    var items = SavedStreams.list(), next = null;
                    for (var i = 0; i < items.length; i++)
                        if (items[i].id === s.id) next = items[i + 1] || items[i - 1] || null;
                    SavedStreams.remove(s.id);
                    renderSavedStreams();
                    UI.toast(I18n.t('saved.removed', s.name));
                    focusSaved(next && next.id, 'saved-menu');
                } else {
                    focusSaved(s.id, 'saved-menu');
                }
            });
        }, 0);
    }

    /* ── URL drop (paste from any device) ─────────────────────────────
     * Pull the most recent URL the user pasted from their phone/tablet/laptop
     * and play it. The field is filled first so the URL is visible if
     * playback fails. Pairing (code + QR) lives in Settings. */
    function fetchRemoteUrl() {
        if (typeof UrlDrop === 'undefined') { UI.toast(I18n.t('url.dropUnavailable')); return; }
        if (!NetworkAccess.check(UrlDrop.service(), I18n.t('cast.section'), fetchRemoteUrl)) return;
        UI.toast(I18n.t('url.checking'));
        UrlDrop.fetchLatest(function (err, url) {
            if (err) {
                if (typeof Debug !== 'undefined') Debug.error('url-drop: ' + err);
                UI.toast(I18n.t('url.serviceDown'));
                return;
            }
            if (!url) {
                UI.toast(I18n.t('url.nothingWaiting'));
                return;
            }
            var input = document.getElementById('url-input');
            if (input) input.value = url;
            UI.toast(I18n.t('url.gotIt'));
            openUrl(url);
        });
    }

    /* Pairing block in Settings: code + bare page URL + a locally-generated
     * QR (encodes the page URL with the code in the hash, so scanning opens
     * the device page already paired). QR is rendered offline — the code
     * never leaves the TV via a third-party QR service. */
    function renderPairingBlock() {
        if (typeof UrlDrop === 'undefined') return;
        var urlEl  = document.getElementById('pair-url');
        var codeEl = document.getElementById('pair-code');
        if (urlEl)  urlEl.textContent  = UrlDrop.pageUrl();
        if (codeEl) codeEl.textContent = UrlDrop.code();

        var qrEl = document.getElementById('pair-qr');
        if (!qrEl) return;
        if (typeof qrcode === 'undefined') { qrEl.textContent = ''; return; }
        try {
            var qr = qrcode(0, 'M');
            qr.addData(UrlDrop.deviceUrl());
            qr.make();
            qrEl.innerHTML = '<img alt="' + escapeHtml(I18n.t('cast.qrAlt')) + '" ' +
                'style="width:100%;height:100%;image-rendering:pixelated" src="' +
                qr.createDataURL(8, 8) + '">';
        } catch (e) {
            if (typeof Debug !== 'undefined') Debug.error('pair-qr: ' + e);
            qrEl.textContent = '';
        }
    }
    function urlBaseName(url) {
        try {
            var p = url.split('?')[0].split('#')[0];
            var seg = p.split('/').filter(Boolean);
            return decodeURIComponent(seg[seg.length - 1] || url);
        } catch (e) { return url; }
    }

    /* ── File browser ─────────────────────────────────────────────── */
    function openBrowserAtRoot(focusPath) {
        state.browseAtRoot = true;
        state.browseDir   = null;
        state.browsePinned = null;
        state.listBack    = null;
        // Emptied before the view comes up.  Listing the drives takes a
        // moment, and until it was done the view showed the rows of
        // whatever was listed last — Recently Played, Favorites, the drives
        // themselves — with the cursor on the first of them (issue #181).
        document.getElementById('browse-list').innerHTML = '';
        UI.showView('view-browse'); state.view = 'browse';
        Session.at({ kind: 'usb-roots' });
        document.getElementById('browse-title').textContent = I18n.t('browse.storage');
        document.getElementById('browse-path').textContent = '/';

        Browser.listRoots(function (err, roots) {
            var ul = document.getElementById('browse-list');
            ul.innerHTML = '';
            if (err) {
                ul.innerHTML = '<li><span class="icon">!</span><span class="name">' +
                               err.message + '</span></li>';
                return;
            }
            if (!roots.length) {
                ul.innerHTML = '<li><span class="icon">i</span>'
                             + '<span class="name">' + escapeHtml(I18n.t('browse.noStorage')) + '</span></li>';
                return;
            }
            // With a USB drive there, the background service is started now:
            // it may have to read the drive, and can't be started any more
            // once the TV hangs on it (issue #237).
            if (typeof DriveService !== 'undefined' &&
                roots.some(function (r) { return DriveService.handles(r.fullPath); })) DriveService.prepare();
            var focus = null;
            roots.forEach(function (r, i) {
                var li = document.createElement('li');
                li.dataset.tag = 'root-' + i;
                li.dataset.idx = i;
                var pretty = prettifyRootName(r.name);
                var isUsb  = /removable|usb/i.test(r.name);
                li.innerHTML  =
                    '<span class="icon">' + (isUsb ? '💾' : '📁') + '</span>' +
                    '<span class="name">' + escapeHtml(pretty) + '</span>' +
                    '<span class="meta">' + escapeHtml(shownDrivePath(r.fullPath)) + '</span>';
                // OK held on a drive chooses all of it for TMDB (issue #293).
                // It is known by the name it is mounted under.
                li.dataset.lookup = usbLookupAt(r.fullPath);
                li.dataset.lookupName = pretty;
                li.addEventListener('click', function () {
                    state.browseAtRoot = false;
                    state.browseRoot   = { name: r.name, fullPath: r.fullPath };
                    state.browseTrail  = [];
                    listInto(r.dir);
                });
                ul.appendChild(li);
                if (focusPath && String(r.fullPath).replace(/\/+$/, '') === focusPath.replace(/\/+$/, '')) focus = li;
            });
            UI.focusInList(ul, focus);
        });
    }

    /* List dir, with the cursor on focusUri.  stay keeps it there even if
     * that file is finished: → has just marked it watched. */
    function listInto(dir, focusUri, stay) {
        if (!dir) return;
        state.browseDir = dir;
        state.listBack  = null;
        Session.at({ kind: 'usb', path: dir.fullPath, root: state.browseRoot && state.browseRoot.name,
                     rootPath: state.browseRoot && state.browseRoot.fullPath });
        document.getElementById('browse-title').textContent = dir.name || I18n.t('browse.folder');
        document.getElementById('browse-path').textContent = shownDrivePath(dir.fullPath);

        // The rows of the folder (or the drives) this came from go at once:
        // a listing that took long, or never came (issue #237), left them
        // standing as if OK hadn't been pressed.
        var waiting = document.getElementById('browse-list');
        waiting.innerHTML = '<li><span class="icon">…</span><span class="name">'
                          + escapeHtml(I18n.t('common.loading')) + '</span></li>';
        UI.focusInList(waiting, waiting.firstElementChild);
        function unreadable(detail) {
            var ul = document.getElementById('browse-list');
            ul.innerHTML = '<li><span class="icon">!</span><span class="name">'
                         + escapeHtml(I18n.t('browse.unreadable')) + '</span>'
                         + (detail ? '<span class="meta">' + escapeHtml(detail) + '</span>' : '')
                         + '</li>';
            UI.focusInList(ul, ul.firstElementChild);
        }

        Browser.listDir(dir, function (err, entries) {
            if (state.browseDir !== dir) return;     // left this folder meanwhile
            var ul = document.getElementById('browse-list');
            ul.innerHTML = '';
            if (err) { unreadable(err.message || String(err)); return; }
            // The folder's cover picture, for music without art of its own —
            // looked up before the filter, which may hide pictures.
            var artName = FileTypes.folderArt(entries.map(function (e) { return e.isDir ? '' : e.name; }));
            var art = null;
            entries.forEach(function (e) { if (!e.isDir && e.name === artName) art = e.uri; });
            // A video's picture and details file (issue #203) show with the
            // video, not as rows of their own.
            var meta = MediaMeta.forFolder(entries.map(function (e) { return e.isDir ? '' : e.name; }), dir.fullPath, usbLookupAt(dir.fullPath));
            var byName = {};
            entries.forEach(function (e) { if (!e.isDir) byName[e.name] = e; });
            function locate(name) { var f = byName[name]; return f ? { uri: f.uri, src: f.file } : null; }
            var filter = Settings.get('browseFilter'), showHidden = Settings.get('showHidden');
            entries = entries.filter(function (e) {
                return (showHidden || !FileTypes.isHidden(e.name)) && FileTypes.shown(filter, e.kind) &&
                       (e.isDir || !meta.hides(e.name));
            });
            // Ordered list of playable media in this folder — the playlist
            // that auto-play and next/prev walk through.
            var playlist = entries
                .filter(function (e) { return e.playable; })
                .map(function (e) {
                    return { uri: e.uri, title: e.name, subtitles: e.subtitles, file: e.file,
                             art: e.kind === 'audio' ? art : MediaMeta.artUri(meta.of(e.name), locate) };
                });
            // …and the pictures, which the viewer steps through the same way.
            var pictures = entries
                .filter(function (e) { return e.kind === 'image'; })
                .map(function (e) { return { uri: e.uri, title: e.name, size: e.size }; });
            function backHere(uri) {
                return function (last) {
                    UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = false;
                    listInto(dir, (last && last.uri) || uri);
                };
            }

            // On return from the player or viewer, focus the entry just
            // shown unless it is finished; otherwise focus the file to
            // continue with.
            var hist = WatchHistory.snapshot();
            if (!focusUri || (!stay && hist.state(focusUri).finished))
                focusUri = hist.continueAt(playlist.map(function (p) { return p.uri; })) || focusUri;

            var focus = null, rows = [];   // rows whose duration is still unknown
            entries.forEach(function (e) {
                var li = document.createElement('li');
                li.dataset.uri = e.uri || '';
                li.dataset.dir = e.isDir ? '1' : '0';
                var seen = e.playable ? hist.state(e.uri) : null;
                var watched = !!(seen && seen.watched);
                if (watched) li.classList.add('watched-item');
                if (seen && seen.lastTs) li.dataset.seen = '1';   // enables the ← hint
                if (e.isDir || e.playable) { li.dataset.history = '1'; li.dataset.name = e.name; }   // marks rows ← can forget
                if (e.playable && !seen.finished) li.dataset.unfinished = '1';   // and rows → can mark watched
                if (e.kind === 'other') li.classList.add('unopenable');
                var progress = progressBar(seen);
                var subBadge = (e.subtitles && e.subtitles.length)
                    ? '<span class="meta subs"><span class="glyph" data-icon="captions"></span>' + (e.subtitles.length > 1 ? e.subtitles.length : '') + '</span>'
                    : '';
                // Show the cached duration, if any; fillLengths() probes the others.
                var media = e.playable ? MediaInfo.get(e) : null;
                var length = media ? media.dur : null;
                li.innerHTML =
                    watchedIcon(watched, e.kind) +
                    '<span class="name">' + escapeHtml(e.name) + progress + '</span>' +
                    subBadge +
                    (e.isDir ? '<span class="fav-mark">♥</span>' :
                        (e.playable ? '<span class="meta length">' + (length ? fmtLength(length) : '') + '</span>' : '') +
                        '<span class="meta">' + Browser.humanSize(e.size) + '</span>');
                if (e.isDir) markFavoriteRow(li, usbFavorite(e.file, e.name));
                else if (e.playable && !media) rows.push({ entry: e, li: li });
                if (!e.isDir) MediaMeta.tag(li, meta.of(e.name), e.name, locate);
                else MediaMeta.tagFolder(li, e.name, e.file.fullPath, 'usb:' + e.file.fullPath, function (cb) { Browser.listDir(e.file, cb); },
                                         usbLookupAt(e.file.fullPath));
                // OK held on a folder chooses it for TMDB (issue #293).
                if (e.isDir) li.dataset.lookup = usbLookupAt(e.file.fullPath);
                li.addEventListener('click', function () {
                    switch (e.kind) {
                        case 'dir':
                            state.browseTrail.push(dir);
                            listInto(e.file); return;
                        case 'video': case 'audio':
                            var idx = playlist.findIndex(function (p) { return p.uri === e.uri; });
                            playFromList('browse', playlist, idx >= 0 ? idx : 0, dir);
                            return;
                        case 'image':
                            state.view = 'viewer';
                            Viewer.openImage(pictures,
                                pictures.findIndex(function (p) { return p.uri === e.uri; }), backHere(e.uri));
                            return;
                        case 'text':
                            state.view = 'viewer';
                            Viewer.openText({ title: e.name, src: e.file, size: e.size }, backHere(e.uri));
                            return;
                        case 'playlist':
                            openPlaylist({
                                title:   e.name,
                                read:    function (cb) { Browser.readHead(e.file, MAX_PLAYLIST_BYTES, cb); },
                                resolve: function (ref) { return Playlist.resolveUrl(ref, e.uri); },
                                // A local HLS manifest: what the browser always did with it.
                                playAsStream: function () {
                                    playFromList('browse', [{ uri: e.uri, title: e.name, file: e.file }], 0, dir);
                                },
                                back:    backHere(e.uri)
                            });
                            return;
                    }
                    UI.toast(I18n.t('browse.cantOpen'));
                });
                ul.appendChild(li);
                if (focusUri && e.uri === focusUri) focus = li;
            });
            if (!ul.children.length)
                ul.innerHTML = '<li><span class="icon">i</span><span class="name">' + escapeHtml(I18n.t('browse.empty')) + '</span></li>';
            // Play all / Shuffle all on top when there are subfolders to
            // take along (issue #159); focus stays on the first entry.
            if (entries.some(function (e) { return e.isDir; })) {
                focus = focus || ul.firstElementChild;
                FolderPlay.addRows(ul, ul.firstElementChild, dir, usbMusic, function (tracks) {
                    playFromList('browse', tracks, 0, dir);
                });
            }
            markNowPlaying();
            UI.focusInList(ul, focus);
            fillLengths(rows);
        }, {
            waitMs: 20000,
            onSilent: function () { if (state.browseDir === dir) unreadable(''); }
        });
    }

    /* One USB folder for FolderPlay: its subfolders and its music, each
     * track with the folder's cover picture. */
    function usbMusic(dir, cb) {
        Browser.listDir(dir, function (err, entries) {
            if (err) return cb(err);
            var artName = FileTypes.folderArt(entries.map(function (e) { return e.isDir ? '' : e.name; }));
            var art = null;
            entries.forEach(function (e) { if (!e.isDir && e.name === artName) art = e.uri; });
            var s = FolderPlay.split(entries);
            cb(null, {
                dirs:   s.dirs.map(function (e) { return e.file; }),
                tracks: s.audio.map(function (e) { return { uri: e.uri, title: e.name, file: e.file, art: art }; })
            });
        });
    }

    /* Read the durations a folder listing didn't have cached, two files at
     * a time, and write them into the rows.  Opening another listing
     * cancels the previous queue. */
    var lengthsRun = 0;
    function fillLengths(rows) {
        var run = ++lengthsRun, queue = rows.slice(), busy = 0, draining = false;
        function one(row) {
            busy++;
            MediaInfo.lookup(row.entry, function (err, media) {
                busy--;
                if (run !== lengthsRun) return;
                if (err && typeof Debug !== 'undefined') Debug.browse('header of ' + row.entry.name + ': ' + (err.message || err));
                if (media && media.dur) row.li.querySelector('.length').textContent = fmtLength(media.dur);
                next();
            });
        }
        // Loop rather than recurse: lookup() may call back synchronously
        // (unparsed containers).
        function next() {
            if (draining) return;
            draining = true;
            while (busy < 2 && queue.length && run === lengthsRun) one(queue.shift());
            draining = false;
        }
        next();
    }

    /* ── Favorites (issue #140) ───────────────────────────────────── */
    /* What pinning this local folder stores.  The virtual root it is on is
     * kept when known, because `removable_…/Shows` resolves on every
     * firmware where a bare /opt/media/… path may not. */
    /* Where a folder of a drive is, for Settings → Look up at TMDB (issue #293). */
    function usbLookupAt(fullPath) {
        return typeof Tmdb !== 'undefined' && Tmdb.where ? Tmdb.where('usb', '', fullPath) : '';
    }
    function usbFavorite(file, name) {
        var fav = { kind: 'usb', path: (file && file.fullPath) || '', name: name || (file && file.name) || '' };
        var root = state.browseRoot;
        if (root && fav.path.indexOf(root.fullPath + '/') === 0) {
            fav.root = root.name; fav.rootPath = root.fullPath;
        }
        return fav;
    }
    /* A folder row that → can pin or unpin: what to pin rides on the row,
     * the ♥ shows it is pinned. */
    function markFavoriteRow(li, fav) {
        if (!fav || !fav.path) return;
        li.dataset.fav = JSON.stringify(fav);
        li.classList.toggle('is-fav', !!Favorites.find(fav));
    }
    function favoriteWhere(f) {
        if (f.kind === 'smb') {
            var srv = SMB.serverById(f.srv);
            return (srv && srv.host ? SMB.serverLabel(srv) : '\\\\?') + f.path.replace(/\//g, '\\');
        }
        if (f.kind === 'webdav') {
            var dav = WebDAV.serverById(f.srv);
            return (dav ? WebDAV.serverLabel(dav) : '?') + f.path;
        }
        // A DLNA folder's path is an id that says nothing: name its server.
        if (f.kind === 'dlna') return f.path === '0' ? 'DLNA' : (f.srvName || 'DLNA');
        // A drive as in Recently Played: "USB/Series/Show", not the name
        // the TV mounted it under (/opt/media/USBDriveA1/..., issue #226).
        var usb = UsbPaths.split(f.path);
        return usb ? 'USB' + usb.rest : f.path;
    }
    /* focusId: the entry to put the cursor on, when coming back out of a
     * pinned folder.  false when there is nothing to list. */
    function openFavorites(focusId) {
        var list = Favorites.list();
        if (!list.length) { UI.toast(I18n.t('favorites.none')); return false; }
        if (typeof Debug !== 'undefined') Debug.view('favorites');
        Session.at({ kind: 'favorites' });
        UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = true;
        state.browseDir = null;
        state.browsePinned = null;
        state.listBack = null;
        document.getElementById('browse-title').textContent = I18n.t('home.favorites');
        document.getElementById('browse-path').textContent = '';
        var ul = document.getElementById('browse-list'); ul.innerHTML = '';
        var focus = null;
        list.forEach(function (f) {
            var li = document.createElement('li');
            li.dataset.dir = '1';
            li.dataset.favId = f.id;
            if (focusId && f.id === focusId) focus = li;
            // A folder wherever it is: the drive icon is for drives (issue #183).
            li.innerHTML = '<span class="icon">📁</span>' +
                           '<span class="name">' + escapeHtml(f.name) + '</span>' +
                           '<span class="fav-mark">♥</span>' +
                           '<span class="meta">' + escapeHtml(favoriteWhere(f)) + '</span>';
            markFavoriteRow(li, f);
            li.addEventListener('click', function () { openFavorite(f); });
            ul.appendChild(li);
        });
        UI.focusInList(ul, focus);
        return true;
    }
    /* Back out of a pinned folder: the Favorites list again, with the
     * cursor on that folder (issue #183); Home when it was unpinned
     * meanwhile and none are left. */
    function backToFavorites(id) {
        if (!openFavorites(id)) backToHome();
    }
    /* toHome: opened as the start screen, so Back from the folder goes
     * Home instead of to the Favorites list (issue #219). */
    function openFavorite(f, toHome) {
        if (typeof Debug !== 'undefined') Debug.action('favorite ' + f.kind + ' ' + f.path);
        if (f.kind !== 'usb' && !NetworkAccess.checkFeature(f.name, function () { openFavorite(f, toHome); })) return;
        function back() { if (toHome) backToHome(); else backToFavorites(f.id); }
        if (f.kind === 'smb') {
            // The SMB browser takes over the view and BACK.  The pinned
            // folder is the top of what it shows: Back there comes out to
            // Favorites, not to the folder it sits in (issue #183).
            if (!SMB.openFolder(f.srv, f.path, back, true)) UI.toast(I18n.t('favorites.serverGone'));
            return;
        }
        if (f.kind === 'webdav') {
            if (!WebDAV.openFolder(f.srv, f.path, back, true)) UI.toast(I18n.t('dav.serverGone'));
            return;
        }
        if (f.kind === 'dlna') {
            DLNA.openFolder(f, back);
            return;
        }
        openUsbFolder(f, toHome);
    }
    /* A pinned local folder: resolved through its virtual root first, by
     * full path when the root is unknown or has gone.  When it is at
     * neither, the drive may be mounted under another name than when the
     * folder was pinned (USBDriveB1 then, USBDriveA1 now): the folder is
     * looked for on the drives plugged in, and the entry updated to where
     * it turned up (issue #181). */
    function openUsbFolder(f, toHome, walked) {
        if (typeof tizen === 'undefined' || !tizen.filesystem) { UI.toast(I18n.t('favorites.folderGone')); return; }
        var tries = [];
        if (f.root && f.rootPath && f.path.indexOf(f.rootPath + '/') === 0)
            tries.push(f.root + f.path.slice(f.rootPath.length));
        tries.push(f.path);
        function show(dir, root) {
            state.browseAtRoot = false;
            state.browseRoot   = root;
            // Back from this folder goes to Favorites, or Home when it
            // is the start screen (browseUp).
            // `walked`: not a pinned folder but one the app was closed in
            // (reopenPlace); Back goes up the drive from it as usual.
            state.browsePinned = walked ? null : { id: f.id, path: dir.fullPath, home: !!toHome };
            state.browseTrail  = [];
            UI.showView('view-browse'); state.view = 'browse';
            listInto(dir);
        }
        function elsewhere() {
            UsbPaths.drives(tizen.filesystem, function (drives) {
                UsbPaths.locate(tizen.filesystem, drives, f.path, true, function (hit) {
                    if (!hit) { UI.toast(I18n.t('favorites.folderGone')); return; }
                    var root = { name: hit.drive.label, fullPath: hit.drive.fullPath };
                    var path = hit.file.fullPath || '';
                    var onRoot = !!root.fullPath && path.indexOf(root.fullPath + '/') === 0;
                    if (typeof Debug !== 'undefined') Debug.browse('favorite ' + f.path + ' found at ' + path);
                    if (path && f.id) Favorites.move(f.id, onRoot ? { path: path, root: root.name, rootPath: root.fullPath }
                                                          : { path: path });
                    show(hit.file, onRoot ? root : null);
                });
            });
        }
        (function next(i) {
            if (i >= tries.length) { elsewhere(); return; }
            try {
                tizen.filesystem.resolve(tries[i], function (dir) {
                    if (!dir || !dir.isDirectory) { next(i + 1); return; }
                    show(dir, f.root && f.rootPath ? { name: f.root, fullPath: f.rootPath } : null);
                }, function () { next(i + 1); }, 'r');
            } catch (e) { next(i + 1); }
        })(0);
    }
    /* Handle ← in a USB, SMB or DLNA folder listing.  On a file, forget its
     * watched mark and resume position.  On a folder, ask for confirmation,
     * then forget the history of every file below it; not on a DLNA server,
     * where a file's URL does not say which folder it is in.  Return false
     * unless the focused row comes from listInto, smb.js or dlna.js
     * (data-history).  What is forgotten on a share is forgotten on the
     * other TVs too when watched status is shared (js/watch-sync.js). */
    /* ← on a DLNA server row: hide it from the server lists, or, on a
     * hidden one shown with "Show hidden servers", show it again (issue #226:
     * four servers on the network, one wanted).  The row goes, or loses its
     * mark, in place. */
    function hideServerRow() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.dataset.dlnaServer || typeof DLNA === 'undefined') return false;
        var key = li.dataset.dlnaServer, name = li.dataset.dlnaName || '', hidden = li.dataset.dlnaHidden === '1';
        openPicker(I18n.t(hidden ? 'dlna.unhideConfirm' : 'dlna.hideConfirm', name), [
            { code: 'yes',  name: I18n.t(hidden ? 'dlna.unhide' : 'dlna.hide') },
            { code: 'keep', name: I18n.t('watched.keep') }
        ], 'keep', function (val) {
            if (val !== 'yes') return;
            DLNA.setHidden(key, !hidden);
            if (hidden) {
                delete li.dataset.dlnaHidden;
                var meta = li.querySelector('.meta');
                if (meta && meta.textContent === I18n.t('dlna.hiddenMeta')) meta.parentNode.removeChild(meta);
                UI.focusInList(li.parentNode, li);
            } else {
                var ul = li.parentNode, next = li.nextElementSibling || li.previousElementSibling;
                ul.removeChild(li);
                UI.toast(I18n.t('dlna.hidden', name));
                UI.focusInList(ul, next);
            }
        });
        return true;
    }

    function forgetWatchedRow() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.dataset.history) return false;
        var onShare = li.dataset.history === 'smb', onDlna = li.dataset.history === 'dlna';
        if (onDlna && li.dataset.dir !== '0') return false;
        if (!onShare && !onDlna && (!li.dataset.uri || state.view !== 'browse' || !state.browseDir)) return false;
        var dir = state.browseDir, uri = li.dataset.uri, name = li.dataset.name;
        function redraw() {
            if (onShare) SMB.redraw(name);
            else if (onDlna) DLNA.redraw(name);
            else listInto(dir, uri);
        }
        if (li.dataset.dir === '0') {
            if (!WatchHistory.forget([uri])) { UI.toast(I18n.t('watched.fileNothing')); return true; }
            UI.toast(I18n.t('watched.fileForgotten', name));
            WatchSync.push(uri);
            redraw();
            return true;
        }
        var below = onShare ? SMB.historyUnder(li.dataset.path)
                            : WatchHistory.urisUnder(uri.replace(/\/+$/, '') + '/');
        if (!below.length) { UI.toast(I18n.t('watched.nothing')); return true; }
        openPicker(I18n.t('watched.forgetConfirm', name, below.length), [
            { code: 'keep',   name: I18n.t('watched.keep') },
            { code: 'forget', name: I18n.t('watched.forget') }
        ], 'keep', function (val) {
            if (val !== 'forget') return;
            WatchHistory.forget(below);
            UI.toast(I18n.t('watched.forgotten', name));
            WatchSync.push(below[0]);
            redraw();
        });
        return true;
    }
    /* → on a file in a USB, SMB or DLNA folder listing that isn't finished
     * (unwatched, or started): mark it watched, as playing it to the end
     * does, the mirror of ← above.  Return false unless the focused row
     * comes from listInto, smb.js or dlna.js (data-unfinished). */
    function markWatchedRow() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.dataset.unfinished || !li.dataset.uri) return false;
        var onShare = li.dataset.unfinished === 'smb', onDlna = li.dataset.unfinished === 'dlna';
        if (!onShare && !onDlna && (state.view !== 'browse' || !state.browseDir)) return false;
        var dir = state.browseDir, uri = li.dataset.uri, name = li.dataset.name;
        WatchHistory.markWatched(uri);
        UI.toast(I18n.t('watched.fileMarked', name));
        WatchSync.push(uri);
        if (onShare) SMB.redraw(name);
        else if (onDlna) DLNA.redraw(name);
        else listInto(dir, uri, true);
        return true;
    }
    /* → on a row of Recently Played takes it off the list (issue #226). */
    function removeRecentRow() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.dataset.recent) return false;
        var rows = Array.prototype.slice.call(li.parentNode.children);
        var at = rows.indexOf(li);
        var name = li.querySelector('.name') ? li.querySelector('.name').firstChild.textContent : '';
        removeRecent(li.dataset.uri);
        UI.toast(I18n.t('recent.removed', name));
        if (!getRecent().length) { backToHome(); return true; }
        openRecent(at);
        return true;
    }
    /* → on a folder row pins it to Favorites, or takes it off again; on the
     * Favorites list itself → takes the row away. */
    function toggleFavoriteRow() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.dataset.fav) return false;
        var fav = null;
        try { fav = JSON.parse(li.dataset.fav); } catch (e) { return false; }
        var have = Favorites.find(fav);
        if (have) {
            Favorites.remove(have.id);
            UI.toast(I18n.t('favorites.removed', have.name));
            if (li.dataset.favId) {
                var sibling = li.nextElementSibling || li.previousElementSibling;
                li.parentNode.removeChild(li);
                UI.refreshFocusables();
                if (sibling) UI.focusOn(sibling); else backToHome();
                return true;
            }
        } else {
            have = Favorites.add(fav);
            if (have) UI.toast(I18n.t('favorites.added', have.name));
        }
        li.classList.toggle('is-fav', !!Favorites.find(fav));
        return true;
    }
    /* The rows Play acts on: files, channels and the Play all / Shuffle all
     * rows.  Folders are left to OK, as in the TV's own file browser. */
    var PLAY_ROWS = 'li[data-dir="0"]:not(.unopenable), li[data-channel], li.folder-play';
    /* Play on a file row of the browse list does what OK does (issue #185).
     * Return false when the focused row is not one Play acts on. */
    function playFocusedRow() {
        if (!browseShowing()) return false;
        var li = document.querySelector('#browse-list li.focused');
        if (!li || !li.matches(PLAY_ROWS)) return false;
        li.click();
        return true;
    }
    /* The browse list is on screen — also under the SMB browser, which
     * draws into the same view without touching state.view. */
    function browseShowing() {
        var v = document.getElementById('view-browse');
        return !!v && !v.classList.contains('hidden');
    }

    /* Go up a level, with the cursor on the folder that was listed.  From
     * a pinned folder that is the Favorites list, from the top of a drive
     * the list of drives (issue #183).  The folder above is the one the
     * user came down through when that is known, else File.parent, else
     * looked up by its path: File.parent is null two steps up on some
     * firmware, which sent Back to the list of drives early (issue #200). */
    function browseUp() {
        if (state.browseAtRoot) { backToHome(); return; }
        var here = state.browseDir && state.browseDir.fullPath;
        var to = Browser.upTarget(here, state.browseRoot && state.browseRoot.fullPath,
                                  state.browsePinned && state.browsePinned.path);
        if (to === 'favorites') {
            if (state.browsePinned.home) backToHome(); else backToFavorites(state.browsePinned.id);
            return;
        }
        if (to === 'roots') { openBrowserAtRoot(state.browseRoot.fullPath); return; }
        var from = state.browseDir;
        var p = Browser.upTrail(state.browseTrail, here) || Browser.parentOf(from);
        if (p) { listInto(p, Browser.avplayURI(from)); return; }
        var up = Browser.parentPath(here), root = state.browseRoot, tries = [];
        var rootPath = root ? String(root.fullPath || '').replace(/\/+$/, '') : '';
        // Through the virtual root first, as for a pinned folder.
        if (up && root && root.name && rootPath && (up + '/').indexOf(rootPath + '/') === 0)
            tries.push(root.name + up.slice(rootPath.length));
        if (up) tries.push(up);
        (function next(i) {
            if (i >= tries.length || typeof tizen === 'undefined' || !tizen.filesystem) { openBrowserAtRoot(here); return; }
            try {
                tizen.filesystem.resolve(tries[i], function (dir) {
                    if (state.browseDir !== from || state.view !== 'browse') return;   // left meanwhile
                    if (!dir || !dir.isDirectory) { next(i + 1); return; }
                    listInto(dir, Browser.avplayURI(from));
                }, function () { next(i + 1); }, 'r');
            } catch (e) { next(i + 1); }
        })(0);
    }

    function openRecent(focusAt) {
        refreshRecent();
        var list = getRecent();
        if (!list.length) { UI.toast(I18n.t('recent.none')); return; }
        Session.at({ kind: 'recent' });
        UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = true;
        state.browsePinned = null;
        state.listBack = null;
        document.getElementById('browse-title').textContent = I18n.t('home.recent');
        document.getElementById('browse-path').textContent = '';
        var ul = document.getElementById('browse-list'); ul.innerHTML = '';
        var playlist = recentPlaylist();
        // Until the USB files have been looked up (below), OK on a row
        // waits for that rather than opening a path that may have moved.
        var located = false, waiting = null, rows = [];
        function play(entry) {
            if (!located) { waiting = entry; return; }
            var i = playlist.indexOf(entry);
            if (i >= 0) playFromList('recent', playlist, i, null);
        }
        var hist = WatchHistory.snapshot();
        playlist.forEach(function (entry) {
            var li = document.createElement('li');
            li.dataset.uri = entry.uri;
            li.dataset.dir = '0';
            li.dataset.recent = '1';       // → takes it off the list
            // The same marks as in a folder: a check when watched, a bar
            // when there is a position to continue from (issue #196).
            var seen = hist.state(entry.uri);
            if (seen.watched) li.classList.add('watched-item');
            li.innerHTML = watchedIcon(seen.watched, 'recent') +
                           '<span class="name">' + escapeHtml(entry.title) + progressBar(seen) + '</span>' +
                           '<span class="meta">' + escapeHtml(recentWhere(entry.uri)) + '</span>';
            li.addEventListener('click', function () { play(entry); });
            ul.appendChild(li);
            rows.push({ li: li, entry: entry });
        });
        markNowPlaying();
        UI.focusInList(ul, focusAt > 0 ? ul.children[Math.min(focusAt, ul.children.length - 1)] : null);

        /* A USB drive doesn't get the same mount every time it is plugged
         * in (USBDriveA1, then USBDriveB1), and an entry keeps the path
         * its file had when it was played.  Find each file on the drives
         * that are there now; the stored list and these rows follow
         * (issue #181).  A list without USB files is done at once. */
        UsbPaths.relocate(typeof tizen !== 'undefined' ? tizen.filesystem : null,
                          playlist.map(function (p) { return p.uri; }), function (moves) {
            var n = Object.keys(moves).length;
            if (n) {
                if (typeof Debug !== 'undefined') Debug.browse('recent: ' + n + ' file(s) found under another USB mount');
                // Read again: something may have played, and been added,
                // while the drives were asked.
                var stored = UsbPaths.relocateItems(getRecent(), moves);
                if (stored.changed) setRecent(stored.list);
            }
            located = true;
            // Another list has replaced this one in the meantime.
            if (state.view !== 'browse' || !rows.length || rows[0].li.parentNode !== ul) return;
            if (n) {
                var seen = {}, focusLost = false;
                rows.forEach(function (row) {
                    var now = UsbPaths.relocateItems([row.entry], moves).list[0];
                    for (var k in now) row.entry[k] = now[k];
                    if (seen[row.entry.uri]) {
                        // The same file as a row above, now that both are found.
                        if (row.li.classList.contains('focused')) focusLost = true;
                        if (waiting === row.entry) waiting = seen[row.entry.uri];
                        playlist.splice(playlist.indexOf(row.entry), 1);
                        ul.removeChild(row.li);
                        return;
                    }
                    seen[row.entry.uri] = row.entry;
                    row.li.dataset.uri = row.entry.uri;
                    row.li.lastElementChild.textContent = recentWhere(row.entry.uri);
                });
                markNowPlaying();
                if (focusLost) UI.focusInList(ul); else UI.refreshFocusables();
            }
            if (waiting) play(waiting);
        });
    }

    /* ── Playlists (issue #110) ───────────────────────────────────────
     * src: {
     *   title,
     *   read(cb)      — cb(err, Uint8Array) with the list's bytes,
     *   resolve(ref)  — an entry's reference → the URI to play, or null,
     *   playAsStream()— play the list itself (it's an HLS manifest),
     *   back()        — where BACK goes from the list
     * }
     * Entries show in the browse view, grouped by group-title when the list
     * has more than one group — a big IPTV list is thousands of channels,
     * which is too many to scroll through, and too many for the TV to lay
     * out in one go. */
    var MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

    /* An HLS manifest read from a web address, on its way to the player
     * (issue #255): what it lists goes to the debug log, and the player is
     * told how high it goes, which decides whether the UHD decoder is asked
     * for.  When the TV then refuses the stream, probeHlsAfterError reads
     * the playlists behind the first quality and the first audio rendition
     * and logs what their segments are.  Only then: a stream that plays
     * gets no extra requests.  What they turn out to be also picks the
     * message: HEVC in fragmented MP4 is a kind of stream the TV's player
     * refuses, and the viewer is told so in place of the error's code. */
    var hlsSeen = null;             // { url, info, probed, media, waiting }
    var HLS_PROBE_WAIT_MS = 4000;   // the error message waits this long for the answer, no longer
    function noteHlsManifest(url, text) {
        hlsSeen = null;
        Player.hintStream(null);
        if (!url || !text) return;
        var info = Playlist.hlsInfo(text);
        hlsSeen = { url: url, info: info, probed: false };
        Player.hintStream(url, { maxHeight: info.maxHeight });
        if (typeof Debug !== 'undefined') Playlist.hlsSummary(info).forEach(function (l) { Debug.player(l); });
    }
    function probeHlsAfterError() {
        var seen = hlsSeen;
        if (!seen || seen.probed || (seen.url !== state.playingUri && seen.url !== state.openedUrl)) return;
        seen.probed = true;
        seen.media = [];
        seen.waiting = [];
        function settle() {
            var w = seen.waiting;
            seen.waiting = null;
            if (w) w.forEach(function (fn) { fn(); });
        }
        var lowest = seen.info.variants.slice().sort(function (a, b) { return a.bandwidth - b.bandwidth; })[0];
        var probes = [];
        if (lowest) probes.push({ what: 'lowest variant (' + Math.round(lowest.bandwidth / 1000) + ' kbit/s)', ref: lowest.uri });
        if (seen.info.audio[0]) probes.push({ what: 'first audio rendition', ref: seen.info.audio[0].uri });
        probes = probes.filter(function (p) { return !!(p.at = Playlist.resolveUrl(p.ref, seen.url)); });
        var left = probes.length;
        if (!left) { settle(); return; }
        var cap = setTimeout(settle, HLS_PROBE_WAIT_MS);
        function note(s) { if (typeof Debug !== 'undefined') Debug.player(s); }
        probes.forEach(function (p) {
            fetchBytes(p.at, function (err, bytes) {
                if (err) note('HLS ' + p.what + ': could not be read (' + (err.message || err) + ')');
                else {
                    var t = TextDecode.decode(bytes);
                    if (t.binary) note('HLS ' + p.what + ': not a playlist');
                    else {
                        var media = Playlist.hlsInfo(t.text);
                        seen.media.push(media);
                        Playlist.hlsSummary(media).forEach(function (l) { note('HLS ' + p.what + ': ' + l); });
                    }
                }
                if (--left === 0) { clearTimeout(cap); settle(); }
            });
        });
    }
    /* Runs fn once the playlists behind a refused HLS stream have been read
     * (or could not be, or took too long); at once for anything else. */
    function whenHlsProbed(fn) {
        var seen = hlsSeen;
        if (seen && seen.probed && seen.waiting) seen.waiting.push(fn);
        else fn();
    }
    function hlsRefusedAsHevcFmp4() {
        var seen = hlsSeen;
        return !!seen && (seen.url === state.playingUri || seen.url === state.openedUrl) &&
               Playlist.hlsHevcFmp4(seen.info, seen.media);
    }

    function openPlaylist(src) {
        state.listBack = null;
        UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = false;
        document.getElementById('browse-title').textContent = src.title;
        document.getElementById('browse-path').textContent = '';
        var ul = document.getElementById('browse-list');
        ul.innerHTML = '<li><span class="icon">…</span><span class="name">' +
                       escapeHtml(I18n.t('playlist.reading')) + '</span></li>';
        // BACK works while it loads too.
        state.listBack = src.back;
        var seq = ++playlistSeq;

        src.read(function (err, bytes) {
            // Left meanwhile: BACK clears listBack, other lists replace it.
            if (seq !== playlistSeq || state.view !== 'browse' || state.listBack !== src.back) return;
            var parsed = null, d = null;
            if (!err) {
                d = TextDecode.decode(bytes);
                if (!d.binary) parsed = Playlist.parse(d.text);
            }
            if (!parsed || parsed.hls) {
                if (typeof Debug !== 'undefined')
                    Debug.player('playlist ' + src.title + ': ' + (parsed ? 'HLS manifest' :
                                 'unreadable (' + (err && err.message || 'binary') + ')') + ' → playing as a stream');
                state.listBack = null;
                noteHlsManifest(parsed && src.url, d && d.text);
                src.playAsStream();
                return;
            }
            var entries = [];
            parsed.entries.forEach(function (e) {
                var uri = src.resolve(e.ref);
                if (uri) entries.push({ uri: uri, title: e.title, group: e.group, art: logoUrl(e.logo, src) });
            });
            if (typeof Debug !== 'undefined')
                Debug.player('playlist ' + src.title + ': ' + entries.length + ' of ' +
                             parsed.entries.length + ' entries playable');
            if (!entries.length) {
                ul.innerHTML = '<li><span class="icon">i</span><span class="name">' +
                               escapeHtml(I18n.t('playlist.empty')) + '</span></li>';
                return;
            }
            state.playlistView = { src: src, entries: entries, group: null, filter: '' };
            document.getElementById('playlist-filter').value = '';
            renderPlaylist();
        });
    }
    var playlistSeq = 0;

    /* The groups, or one group's entries (all entries when there's only one
     * group), or — while the filter has text — the matching entries of every
     * group.  focusUri puts the cursor back on the entry just played;
     * keepFocus leaves it in the filter field while the user types. */
    function renderPlaylist(focusUri, keepFocus) {
        var pv = state.playlistView;
        if (!pv) return;
        var groups = Playlist.groups(pv.entries);
        var grouped = groups.length > 1;
        var query = foldText(pv.filter || '');
        if (!keepFocus) { UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = false; }
        document.getElementById('browse-title').textContent = pv.src.title;
        document.getElementById('browse-path').textContent = query ? '' :
            grouped && pv.group !== null ? groupName(pv.group) : '';
        var ul = document.getElementById('browse-list');
        ul.innerHTML = '';
        var focus = null;
        if (logoObserver) { logoObserver.disconnect(); logoObserver = null; }

        if (grouped && pv.group === null && !query) {
            state.listBack = pv.src.back;
            groups.forEach(function (g) {
                var li = document.createElement('li');
                li.dataset.dir = '1';
                li.dataset.playlist = '1';
                li.innerHTML = '<span class="icon">📁</span>' +
                               '<span class="name">' + escapeHtml(groupName(g.name)) + '</span>' +
                               '<span class="meta">' + g.count + '</span>';
                li.addEventListener('click', function () { pv.group = g.name; renderPlaylist(); });
                ul.appendChild(li);
                if (focusUri === 'group:' + g.name) focus = li;
            });
        } else {
            // Back clears the filter before it leaves the group or the list.
            state.listBack = query ? clearPlaylistFilter
                : grouped
                ? function () { var was = pv.group; pv.group = null; renderPlaylist('group:' + was); }
                : pv.src.back;
            var items = pv.entries.filter(function (e) {
                if (query) return foldText(e.title).indexOf(query) >= 0 ||
                                  (grouped && foldText(groupName(e.group)).indexOf(query) >= 0);
                return !grouped || (e.group || '') === pv.group;
            });
            // What the keyboard really typed, for a layout that doesn't find
            // what it should (Cyrillic was reported, issue #126).
            if (query && typeof Debug !== 'undefined')
                Debug.info('playlist filter ' + describeText(pv.filter) + ' (' + (lastFilterEvent || '?') +
                           '): ' + items.length + ' of ' + pv.entries.length);
            if (!items.length) {
                ul.innerHTML = '<li data-playlist="1"><span class="icon">i</span><span class="name">' +
                               escapeHtml(I18n.t('playlist.noMatches', pv.filter.trim())) + '</span></li>';
            }
            items.forEach(function (e, i) {
                var li = document.createElement('li');
                li.dataset.playlist = '1';
                li.dataset.uri = e.uri;
                li.dataset.channel = e.title;
                if (e.art) li.dataset.logo = e.art;
                li.innerHTML = '<span class="icon channel-icon"><span class="glyph">' + FileTypes.icon(entryKind(e)) + '</span></span>' +
                               '<span class="name">' + escapeHtml(e.title) + '</span>' +
                               (query && grouped ? '<span class="meta">' + escapeHtml(groupName(e.group)) + '</span>' : '') +
                               '<span class="saved-mark">★</span>';
                li.classList.toggle('is-saved', !!SavedStreams.findByUrl(e.uri));
                li.addEventListener('click', function () {
                    state.listBack = null;
                    playFromList('playlist', items, i, null);
                });
                ul.appendChild(li);
                if (focusUri && e.uri === focusUri) focus = li;
            });
        }
        markNowPlaying();
        loadLogos(ul);
        if (keepFocus) UI.refreshFocusables();
        else UI.focusInList(ul, focus);
    }

    /* The playlist filter (issue #122): what's typed matches anywhere in a
     * title, folded the same way on both sides (Playlist.foldText), across
     * every group.  Redrawn a moment after typing stops, so a 10 000-channel
     * list keeps up. */
    var foldText = Playlist.foldText;
    /* `"Спорт" [U+0421 U+043F …]`: text with its code points, for the log —
     * the one way to see what a keyboard layout really put in a field. */
    function describeText(s) {
        s = String(s || '');
        var cps = [];
        for (var i = 0; i < s.length && i < 16; i++)
            cps.push('U+' + ('000' + s.charCodeAt(i).toString(16).toUpperCase()).slice(-4));
        return JSON.stringify(s) + ' [' + cps.join(' ') + (s.length > 16 ? ' …' : '') + ']';
    }
    var filterTimer = null, lastFilterEvent = '';
    function onPlaylistFilterInput(ev) {
        lastFilterEvent = (ev && ev.type) || '';
        clearTimeout(filterTimer);
        filterTimer = setTimeout(function () {
            var pv = state.playlistView;
            var input = document.getElementById('playlist-filter');
            if (!pv || state.view !== 'browse' || pv.filter === input.value) return;
            pv.filter = input.value;
            renderPlaylist(null, true);
        }, 250);
    }
    function clearPlaylistFilter() {
        var pv = state.playlistView;
        clearTimeout(filterTimer);
        document.getElementById('playlist-filter').value = '';
        if (!pv) return;
        pv.filter = '';
        renderPlaylist();
    }
    /* The field only while a playlist is listed; every browse list is drawn
     * into the same <ul>, which also tells the → and ← hints when to show. */
    function watchPlaylistList() {
        var ul = document.getElementById('browse-list');
        var hint = document.getElementById('hint-save');
        var hintFav = document.getElementById('hint-fav');
        var hintForget = document.getElementById('hint-forget');
        var hintMark = document.getElementById('hint-mark');
        /* ← forget watched and → mark watched act on the focused row alone,
         * so their hints follow the cursor rather than the list: ← on a file
         * with history or a folder that may hold some (forgetWatchedRow),
         * → on a file that isn't finished (markWatchedRow). */
        function showRowHints(li) {
            var row = li && li.dataset ? li : null;
            if (hintForget) hintForget.classList.toggle('hidden',
                !(row && (row.dataset.seen || (row.dataset.history && row.dataset.dir === '1'))));
            if (hintMark) hintMark.classList.toggle('hidden', !(row && row.dataset.unfinished));
        }
        UI.onFocus(function (el) {
            showRowHints(el.closest && el.closest('#browse-list') ? el : null);
        });
        var hintHide = document.getElementById('hint-hide');
        var hintRemove = document.getElementById('hint-remove');
        var hintPlay = document.getElementById('hint-play');
        var filter = document.getElementById('playlist-filter-wrap');
        var input = document.getElementById('playlist-filter');
        // Not every keyboard layout reports typing as `input` on every
        // firmware (Cyrillic was reported not to filter, issue #126), so
        // every event that can follow a change is heard; the handler only
        // redraws when the text actually differs.
        if (input) ['input', 'change', 'keyup', 'compositionend'].forEach(function (ev) {
            input.addEventListener(ev, onPlaylistFilterInput);
        });
        if (!ul || typeof MutationObserver === 'undefined') return;
        new MutationObserver(function () {
            if (hintPlay) hintPlay.classList.toggle('hidden', !ul.querySelector(PLAY_ROWS));
            if (hint) hint.classList.toggle('hidden', !ul.querySelector('li[data-channel]'));
            if (hintFav) hintFav.classList.toggle('hidden', !ul.querySelector('li[data-fav]'));
            if (hintRemove) hintRemove.classList.toggle('hidden', !ul.querySelector('li[data-recent]'));
            showRowHints(ul.querySelector('li.focused'));
            if (hintHide) hintHide.classList.toggle('hidden', !ul.querySelector('li[data-dlna-server]'));
            if (filter) filter.classList.toggle('hidden', !ul.querySelector('li[data-playlist]'));
        }).observe(ul, { childList: true });
    }

    /* Channel logos (tvg-logo, issue #123).  A relative one sits beside the
     * list, like the streams; only web addresses are kept, which covers
     * the list's own folder on SMB too (the service serves it over http). */
    function logoUrl(logo, src) {
        if (!logo) return null;
        var u = /^https?:/i.test(logo) ? logo : src.resolve(logo);
        if (!NetworkAccess.allows(u)) return null;   // <img> loads bypass the XHR check, so check here
        return u && /^https?:/i.test(u) ? u : null;
    }
    /* A list of thousands of channels mustn't fetch thousands of pictures:
     * a logo is fetched once its row scrolls near the screen.  Until it has
     * loaded, and for good when it can't, the row keeps its plain icon. */
    var logoObserver = null;
    var LOGOS_WITHOUT_OBSERVER = 40;
    function loadLogos(ul) {
        var rows = ul.querySelectorAll('li[data-logo]');
        if (!rows.length) return;
        if (typeof IntersectionObserver === 'undefined') {
            for (var i = 0; i < rows.length && i < LOGOS_WITHOUT_OBSERVER; i++) showLogo(rows[i]);
            return;
        }
        logoObserver = new IntersectionObserver(function (seen, obs) {
            seen.forEach(function (s) {
                if (!s.isIntersecting) return;
                obs.unobserve(s.target);
                showLogo(s.target);
            });
        }, { root: ul, rootMargin: '400px 0px' });
        for (var j = 0; j < rows.length; j++) logoObserver.observe(rows[j]);
    }
    function showLogo(li) {
        var slot = li.querySelector('.channel-icon');
        if (!slot || slot.querySelector('img')) return;
        var img = document.createElement('img');
        img.alt = '';
        img.onload  = function () { slot.classList.add('has-logo'); };
        img.onerror = function () { if (img.parentNode) img.parentNode.removeChild(img); };
        img.src = li.dataset.logo;
        slot.appendChild(img);
    }
    function groupName(g) { return g || I18n.t('playlist.ungrouped'); }

    /* Right on a channel row puts it on Saved streams, or takes it off
     * again (issue #121), so a few channels out of a big IPTV list play
     * straight from the URL screen.  The ★ shows which are on it. */
    function toggleSavedChannel() {
        var li = document.querySelector('#browse-list li.focused');
        if (!li || li.dataset.channel == null) return false;
        var s = SavedStreams.findByUrl(li.dataset.uri);
        if (s) {
            SavedStreams.remove(s.id);
            UI.toast(I18n.t('saved.removed', s.name));
        } else {
            s = SavedStreams.add(li.dataset.channel, li.dataset.uri);
            if (s) UI.toast(I18n.t('saved.saved', s.name));
        }
        li.classList.toggle('is-saved', !!SavedStreams.findByUrl(li.dataset.uri));
        return true;
    }

    /* A stream URL has no extension more often than not; call it video. */
    function entryKind(e) {
        var k = FileTypes.kind(String(e.uri).split('?')[0]);
        return k === 'audio' ? 'audio' : 'video';
    }

    /* The bytes behind a URL, for a playlist typed on the URL screen.  A
     * plain GET: an IPTV panel rarely answers Range requests.
     *
     * The first MAX_PLAYLIST_BYTES are what is read; a longer answer is cut
     * to that.  But an address that turns out to be a film or an endless
     * stream is not taken in to find that out: past four times the limit
     * the request is dropped. */
    function fetchBytes(url, cb) {
        var done = false;
        function finish(err, bytes) { if (!done) { done = true; cb(err, bytes); } }
        try {
            var x = new XMLHttpRequest();
            x.open('GET', url, true);
            x.responseType = 'arraybuffer';
            x.timeout = 20000;
            x.onprogress = function (e) {
                if (done || !e) return;
                var size = e.lengthComputable ? Math.max(e.total, e.loaded) : e.loaded;
                if (!(size > 4 * MAX_PLAYLIST_BYTES)) return;
                finish(new Error('too large to be a playlist: ' + Math.round(size / 1048576) + ' MB'));
                try { x.abort(); } catch (e2) {}
            };
            x.onload = function () {
                if (x.status < 200 || x.status >= 300) { finish(new Error('HTTP ' + x.status)); return; }
                var b = new Uint8Array(x.response || new ArrayBuffer(0));
                finish(null, b.length > MAX_PLAYLIST_BYTES ? b.subarray(0, MAX_PLAYLIST_BYTES) : b);
            };
            x.onerror   = function () { finish(new Error('network error')); };
            x.ontimeout = function () { finish(new Error('timed out')); };
            x.send();
        } catch (e) { finish(e); }
    }

    /* ── Standby handling (issue #42) ────────────────────────────────
     * Tizen sends `visibilitychange` when the TV screen turns off / the app
     * gets hidden by another surface.  AVPlay's session doesn't survive
     * that reliably (see the standbySnapshot comment above); we tear down
     * on hidden and, on wake, re-open the same file with the saved
     * subtitles list and defer a seek-to-position + pause until the new
     * session actually reaches PLAYING (handled in the onstatechange
     * listener). */
    var hiddenAt = 0;
    function onVisibilityChange() {
        // In the log either way: what the app was showing when the TV took
        // it off screen, and for how long (issue #219).
        if (typeof Debug !== 'undefined') {
            if (document.visibilityState === 'hidden') {
                hiddenAt = Date.now();
                Debug.view('app hidden (view=' + state.view + (state.playingUri ? ', playing' : '') + ')');
            } else if (document.visibilityState === 'visible') {
                Debug.view('app visible again' + (hiddenAt ? ' after ' + Math.round((Date.now() - hiddenAt) / 1000) + ' s' : '') +
                           ' (view=' + state.view + ')');
            }
        }
        // Where the app is, in case the TV closes it while it is off screen
        // and it is started again on return (issue #219, js/session.js).
        if (document.visibilityState === 'hidden') Session.save(Date.now());
        else if (document.visibilityState === 'visible') Session.clear();
        if (document.visibilityState === 'hidden') {
            if ((state.view !== 'player' && !state.background) || !state.playingUri) return;
            var subs = [];
            var cur = state.playlist[state.playlistIndex];
            if (cur && cur.subtitles) subs = cur.subtitles;
            standbySnapshot = {
                uri:       state.playingUri,
                title:     state.playingTitle,
                subtitles: subs,
                // Preserve the live Tizen File object for standby resumes;
                // it carries size/path APIs used by incremental extraction.
                file:      cur && cur.file ? cur.file : null,
                tagSrc:    cur && cur.tagSrc ? cur.tagSrc : null,
                background: state.background,
                pos:       Player.currentTime() || 0,
                paused:    Player.state() === 'PAUSED'
            };
            if (typeof Debug !== 'undefined')
                Debug.player('visibility=hidden: snapshot pos=' + standbySnapshot.pos + 'ms paused=' + standbySnapshot.paused);
            // Persist the exact position too — if the TV never wakes back
            // into the app, the next launch still resumes from here.
            WatchHistory.saveResumePos(state.playingUri, standbySnapshot.pos, lastProgress.duration);
            // Straight away, not after push()'s delay: the TV is going to sleep.
            if (Settings.get('sharedHistory')) {
                var onShare = SMB.historyRef(state.playingUri);
                if (onShare) WatchSync.sync(onShare.srv);
            }
            try { Player.stop(); } catch (e) {}
        } else if (document.visibilityState === 'visible') {
            if (!standbySnapshot) return;
            var ss = standbySnapshot; standbySnapshot = null;
            if (typeof Debug !== 'undefined')
                Debug.player('visibility=visible: restoring ' + ss.uri + ' at ' + ss.pos + 'ms');
            playUri(ss.uri, ss.title, {
                subtitles: ss.subtitles,
                file:      ss.file,
                tagSrc:    ss.tagSrc,
                background: ss.background,
                resume:    { pos: ss.pos, paused: ss.paused }
            });
        }
    }

    /* ── Common: open a URI in player view ────────────────────────── */
    var openWatchdog = null;
    function playUri(uri, title, opts) {
        opts = opts || {};
        if (!NetworkAccess.check(uri, title, function () { playUri(uri, title, opts); })) return;
        if (typeof Debug !== 'undefined') Debug.player('playUri uri=' + uri + '  title=' + title);

        /* Issue #78: a file opened from a list or the URL screen that has a
         * saved position asks Continue / Start over first (Settings → Resume
         * playback = Ask).  The prompt runs BEFORE anything below touches
         * player state, so BACK / Cancel simply leaves the user where they
         * were.  Next/Prev, auto-play and standby wakes never ask. */
        // PLAY on a Continue watching card already said "continue".
        var resumeNow = !!skipResumeAskFor && UsbPaths.key(uri) === skipResumeAskFor;
        skipResumeAskFor = null;
        if (opts.askResume && !opts.resume && !resumeNow &&
            Settings.get('resumeMode') === 'ask' && WatchHistory.resumePosFor(uri)) {
            var again = {};
            for (var k in opts) again[k] = opts[k];
            again.askResume = false;
            openPicker(title || uri, [
                { code: 'continue', name: I18n.t('resume.continueFrom', fmtTime(WatchHistory.resumePosFor(uri))) },
                { code: 'restart',  name: I18n.t('resume.restart') }
            ], 'continue', function (val) {
                again.fromStart = (val === 'restart');
                playUri(uri, title, again);
            });
            return;
        }
        // Reset the once-per-file gate so applyLanguagePreferences runs for
        // the new file (and not for the previous file).
        prefsAppliedFor = null;
        lastProgress = { time: 0, duration: 0 };
        // The bar and the times on screen were the previous file's, and
        // stayed until the new one reported its first position (issue
        // #226).  A file opened again where it was keeps them.
        if (!opts.resume) updateProgress(0, 0);
        lastResumeSaveAt = 0;
        durationNoted = false;
        prevRestartLit = false;
        resetSkipOffer();      // the chapters were the previous file's
        resetScrub();          // a scrub/settle from the previous file must
                               // not freeze the new file's progress bar

        /* Seek-once-playing (applied in the onstatechange('playing')
         * handler): a standby wake passes an explicit resume point via
         * opts.resume; otherwise fall back to the persisted last-watched
         * position so a reopened file continues where the user left off.
         * Always assigned, so a stale pendingResume from a restore that
         * never reached PLAYING can't leak into the next file. */
        if (opts.resume) {
            pendingResume = { pos: opts.resume.pos, paused: opts.resume.paused };
        } else if (opts.fromStart || Settings.get('resumeMode') === 'never') {
            // Starting over: drop the saved position so the file also opens
            // clean next time (until playback saves a new one).
            WatchHistory.clearResumePos(uri);
            WatchSync.push(uri);
            pendingResume = null;
        } else {
            var resumeAt = WatchHistory.resumePosFor(uri);
            pendingResume = resumeAt
                ? { pos: Math.max(0, resumeAt - RESUME_BACKOFF_MS), paused: false, announce: true }
                : null;
        }

        state.playingUri = uri;
        state.playingTitle = title || uri;
        state.directFallback = null;
        state.openedUrl = null;
        state.failedUri = null;
        beginHlsChain(uri, title, opts);
        // Another file, or the same one opened afresh, starts the reopen count over.
        if (!opts.resume) state.dropRetries = null;
        updateNextPrevButtons();
        // In the background (next track while browsing) the screen stays
        // where the user is; only the mini-player follows along.
        if (opts.background) {
            state.background = true;
        } else {
            state.background = false;
            UI.showView('view-player'); state.view = 'player';
            if (typeof Debug !== 'undefined') Debug.view('player');
        }

        // "(Genre) Title (Year)" and "Title (Year)" show as the title,
        // with genre and year on the line under it; any other name whole
        // (issue #226).
        var named = OsdFormat.nameParts(title || '');
        document.getElementById('osd-title').textContent = named ? named.title : (title || uri);
        var facts = document.getElementById('osd-facts');
        facts.textContent = named ? (named.genre ? named.genre + ' \u00b7 ' : '') + named.year : '';
        facts.classList.toggle('hidden', !named);
        updateOsdCount();
        osdInfoKnown = false;
        subsOffAt = 0; clearTimeout(subsOffTimer);
        updateOsdHdr(true);
        var isAudio = FileTypes.kind(title || '') === 'audio' ||
                      FileTypes.kind(String(uri).split('?')[0]) === 'audio';
        document.getElementById('audio-card').classList.toggle('hidden', !isAudio);
        document.getElementById('audio-title').textContent = isAudio ? (title || uri) : '';
        state.playingIsAudio = isAudio;
        showAudioTags(isAudio ? uri : null, opts);
        updateMiniPlayer();
        markNowPlaying();
        // Through showOSD when the player is on screen, so the cursor lands
        // on play/pause.  The view was switched above with the controls
        // still hidden, so nothing in it could take the cursor yet, and OK
        // in the first seconds went to the list row the file was opened
        // from: the file opened again, or asked Continue / Start over
        // (issue #178).
        if (opts.background) {
            document.getElementById('osd-top').classList.remove('hidden');
            document.getElementById('osd-bottom').classList.remove('hidden');
        } else {
            showOSD(true);
        }
        showSpinner(I18n.t('player.openingShort'));
        hideError();

        // Defer slightly so the <object> element is laid out before AVPlay
        // tries to bind to it.  No need to call setDisplayRect here — AVPlay
        // is in an idle state before open() and would error with INVALID_STATE.
        // The proper setDisplayRect happens after prepareAsync succeeds.
        setTimeout(function () {
            // A USB / internal file may be routed through the paired transcode
            // server (for surround, or a codec the TV can't decode), and with
            // smart routing a share file the server would only remux skips it.
            // That changes which URL AVPlay opens, not the identity of what's
            // playing — `uri` stays the key for recents, resume, watched and
            // subtitle lookup, and the resolver hands back `uri` unchanged
            // whenever routing isn't on or isn't available.
            var resolve = (typeof TranscodeServer !== 'undefined' && TranscodeServer.resolvePlaybackUri)
                ? TranscodeServer.resolvePlaybackUri
                : function (u, done) { done(u); };
            /* Through the server, the audio track is chosen before the file
             * is opened: its stream carries the one track it is asked for. */
            var audioFor = (typeof TranscodeServer !== 'undefined' && TranscodeServer.audioFor)
                ? TranscodeServer.audioFor
                : function (u, pick, done) { done(u, null); };
            var routed = function (openUrl, route) {
                if (state.playingUri !== uri) return;
                audioFor(openUrl, preferredServerAudio, function (withAudio, serverAudio) {
                    opened(withAudio, route, serverAudio);
                });
            };
            var opened = function (openUrl, route, serverAudio, hls) {
                // Arming the relay or probing is async; the user may have
                // backed out or started something else in the meantime.
                if (state.playingUri !== uri) return;
                if (hls) {
                    HlsWays.opened(hls.chain);
                    // Through the server the manifest is the server's own and
                    // names no picture size: the UHD decoder question goes by
                    // what the stream's own manifest listed.
                    if (hls.height) Player.hintStream(openUrl, { maxHeight: hls.height });
                }
                state.directFallback = (route && route.fallback)
                    ? { uri: uri, title: title, opts: opts } : null;
                state.openedUrl = openUrl;
                if (openUrl !== uri && typeof Debug !== 'undefined')
                    Debug.player((state.directFallback ? 'smart routing: playing directly → '
                                                       : 'routing through transcode server → ') + openUrl);
                Player.open(openUrl, {
                    title:     title,
                    subtitles: opts.subtitles || [],
                    file:      opts.file || null,
                    serverAudio: serverAudio || null,
                    // A web HLS stream: which way the player is to take.
                    hlsWay:    hls ? hls.player : null,
                    hlsReason: hls ? hls.reason : null,
                    // Where embedded subtitles are read from.  On the direct
                    // route that's the file itself — `uri` would be the
                    // server's /play URL, and reading it starts a transcode.
                    sourceUri: state.directFallback ? openUrl : uri
                });
            };
            /* A web HLS stream goes the way its chain says (issue #255). */
            var chain = hlsChain && hlsChain.uri === uri ? hlsChain : null;
            if (chain && chain.way.indexOf('server') === 0) {
                var h264 = chain.way === 'server-h264';
                var viaBox = TranscodeServer.streamPlayUrl(uri, { h264: h264, maxHeight: h264 ? 1080 : 0 });
                if (viaBox) {
                    if (typeof Debug !== 'undefined')
                        Debug.player('HLS: through the transcode server' + (h264 ? ', re-encoded to H.264' : ', video and audio copied'));
                    var height = h264 ? Math.min(hlsHeightOf(uri), 1080) : hlsHeightOf(uri);
                    audioFor(viaBox, preferredServerAudio, function (withAudio, serverAudio) {
                        opened(withAudio, null, serverAudio, { chain: chain, player: null, height: height });
                    });
                    return;
                }
                // The server was unpaired in the meantime: on to the next way.
                HlsWays.opened(chain);
                if (hlsWayFailed('no transcode server for web streams') === true) return;
                chain = null;
            }
            if (chain) {
                opened(uri, null, null, { chain: chain, player: chain.way === 'mse' ? 'mse' : 'avplay',
                                          reason: chain.directError });
                return;
            }
            resolve(uri, routed);
        }, 50);

        // Watchdog: detect two failure modes —
        //   1. AVPlay never reaches PLAYING within 20 s (stuck in IDLE/READY)
        //   2. AVPlay reports PLAYING but currentTime stays at 0 for 10 s
        //      AND we're not buffering — i.e. a real codec stall, not a
        //      slow source still filling its buffer (common on the SMB
        //      proxy path for small or oddly-laid-out files).
        clearInterval(openWatchdog);
        var watchdogStart = Date.now();
        openWatchdog = setInterval(function () {
            var elapsed = Date.now() - watchdogStart;
            var state   = Player.state();
            var time    = Player.currentTime();
            var buffering  = (typeof Player.isBuffering === 'function') ? Player.isBuffering() : false;
            var lastBuffer = (typeof Player.lastBufferingMs === 'function') ? Player.lastBufferingMs() : 0;
            var bufferingRecent = buffering || (lastBuffer && Date.now() - lastBuffer < 5000);

            if (elapsed > 20000 && state !== 'PLAYING' && state !== 'PAUSED' && !bufferingRecent) {
                clearInterval(openWatchdog);
                if (hlsWayFailed('stuck loading, state ' + state) === true) return;
                if (retryThroughServer('stuck loading, AVPlay state ' + state)) return;
                showError(I18n.t('player.stuck', state), 'codec');
                return;
            }
            if (elapsed > 10000 && state === 'PLAYING' && (!time || time === 0) && !bufferingRecent) {
                clearInterval(openWatchdog);
                if (hlsWayFailed('playhead not advancing') === true) return;
                if (retryThroughServer('playhead not advancing')) return;
                showError(I18n.t('player.stalled'));
                return;
            }
            if (state === 'PLAYING' && time > 0) {
                // We're actually progressing — disarm.
                clearInterval(openWatchdog);
            }
        }, 1000);

        // What the list it was opened from knew about it goes along: that
        // it came from a media server, the folders above it, its size.
        var listed = state.playlist[state.playlistIndex];
        if (!listed || listed.uri !== uri) listed = {};
        pushRecent({ uri: uri, title: title || uri, subtitles: opts.subtitles, tagSrc: opts.tagSrc, art: folderArtFor(uri),
                     from: listed.from, above: listed.above, width: listed.width, height: listed.height, lookup: listed.lookup });
        scheduleOSDHide();
    }

    /* ── Now playing: tags and cover art (issue #105) ────────────────
     * Read out of the head of the file itself — the USB File, or the share
     * file straight off the smbproxy even when the transcode server is the
     * one playing it (its HLS carries no tags).  A stream URL with no music
     * extension is left alone: it may be a live radio that never ends. */
    var tagSeq = 0, artUrl = null;
    var TAG_FIRST_READ = 128 * 1024;

    function tagSourceFor(uri, opts) {
        if (opts.tagSrc) return opts.tagSrc;
        if (opts.file)   return opts.file;
        var s = String(uri || '');
        if (typeof SMB !== 'undefined' && SMB.isStreamUrl && SMB.isStreamUrl(s)) return s;
        if (typeof WebDAV !== 'undefined' && WebDAV.isStreamUrl && WebDAV.isStreamUrl(s)) return s;
        if (/^file:/i.test(s)) return s;
        if (/^https?:/i.test(s) && FileTypes.kind(s.split('?')[0].split('#')[0]) === 'audio') return s;
        return null;
    }

    /* The folder's cover picture (cover.jpg …) the list put on this file,
     * if it is the one playing; shown when the file carries no art itself. */
    function folderArtFor(uri) {
        var cur = state.playlist[state.playlistIndex];
        return cur && cur.uri === uri && cur.art ? cur.art : null;
    }

    function showAudioTags(uri, opts) {
        var seq = ++tagSeq;
        setCoverArt(null);
        document.getElementById('audio-sub').textContent = '';
        var folderArt = uri ? folderArtFor(uri) : null;
        var src = uri ? tagSourceFor(uri, opts || {}) : null;
        if (!src || typeof AudioTags === 'undefined') {
            if (folderArt) setCoverArt({ url: folderArt });
            return;
        }
        var want = TAG_FIRST_READ;
        (function read(round) {
            Browser.readHead(src, want, function (err, bytes, total) {
                if (seq !== tagSeq) return;   // another file started meanwhile
                if (err) {
                    if (typeof Debug !== 'undefined') Debug.player('tags: read failed: ' + (err.message || err));
                    if (folderArt) setCoverArt({ url: folderArt });
                    return;
                }
                var t = AudioTags.parse(bytes);
                // Cover art bigger than the first read: go again for the rest.
                if (t.need && t.need > bytes.length && round < 3 &&
                    !(total && bytes.length >= total) && bytes.length >= want) {
                    want = t.need;
                    read(round + 1);
                    return;
                }
                if (!t.picture && folderArt) t.picture = { url: folderArt };
                applyAudioTags(t);
            });
        })(0);
    }

    function applyAudioTags(t) {
        var artist = t.artist || t.albumArtist || '';
        if (typeof Debug !== 'undefined')
            Debug.player('tags: ' + JSON.stringify({ title: t.title, artist: artist, album: t.album,
                                                     art: t.picture ? (t.picture.url || t.picture.bytes.length) : 0 }));
        if (t.title) {
            document.getElementById('audio-title').textContent = t.title;
            document.getElementById('osd-title').textContent = (artist ? artist + ' — ' : '') + t.title;
        }
        document.getElementById('audio-sub').textContent =
            [artist, t.album].filter(Boolean).join('  ·  ');
        if (t.picture) setCoverArt(t.picture);
        updateMiniPlayer();
    }

    /* pic: { bytes, mime } out of the file's tags, made into a blob: URL
     * that is released again with the next file — or { url } of the
     * folder's cover picture. */
    function setCoverArt(pic) {
        var img = document.getElementById('audio-art');
        var note = document.getElementById('audio-note');
        if (artUrl) { try { URL.revokeObjectURL(artUrl); } catch (e) {} artUrl = null; }
        img.onerror = null;
        img.removeAttribute('src');
        img.classList.add('hidden');
        note.classList.remove('hidden');
        if (!pic) return;
        var src = pic.url;
        if (!src) {
            try {
                src = artUrl = URL.createObjectURL(new Blob([pic.bytes], { type: pic.mime }));
            } catch (e) { return; }
        }
        // A picture the TV can't decode leaves the note up.
        img.onload  = function () { img.classList.remove('hidden'); note.classList.add('hidden'); updateMiniPlayer(); };
        img.onerror = function () { setCoverArt(null); };
        img.src = src;
    }

    /* Smart routing sent this share file straight to AVPlay and it never
     * started: remember that, and replay it through the transcode server —
     * where it would have gone without smart routing (issue #87).  Only
     * before anything has played; past that an error is about the file or
     * the network, not the route. */
    /* An address of the share proxy on this TV (SMB or WebDAV). */
    function isProxyStream(u) {
        if (!u) return false;
        if (typeof SMB !== 'undefined' && SMB.isStreamUrl && SMB.isStreamUrl(u)) return true;
        return typeof WebDAV !== 'undefined' && !!WebDAV.isStreamUrl && WebDAV.isStreamUrl(u);
    }

    /* A share file that broke off part way (issue #233): on a 2018 set the
     * background service went away in the middle of a film, the player
     * reported PLAYER_ERROR_CONNECTION_FAILED, and the error screen came up
     * while the buffer played out.  Open the same file again where it was,
     * which starts the service again on the way.  Three times for one file,
     * so a share that is really gone still ends on the error screen. */
    var DROP_RETRIES = 3, EARLY_END_MS = 60000;
    /* A file from a DLNA server: played from its list, or from Continue
     * watching or Favorites, where the address says whose it is. */
    function isDlnaStream(u) {
        if (!u) return false;
        if (state.origin === 'dlna') return true;
        return typeof DLNA !== 'undefined' && !!DLNA.isServerUrl && DLNA.isServerUrl(u);
    }
    /* A DLNA film that lost its connection (a Wi-Fi blip, the server
     * restarting) is opened again the same way (issue #226). */
    function recoverDroppedStream(why) {
        var uri = state.playingUri;
        if (!uri || !(isProxyStream(state.openedUrl) || isDlnaStream(uri))) return false;
        var pos = lastProgress.time || Player.currentTime() || 0;
        if (pos <= 0) return false;
        var r = state.dropRetries && state.dropRetries.uri === uri ? state.dropRetries : { uri: uri, n: 0, at: 0 };
        // Ten minutes of play since the last reopen: a new drop, not the same one.
        if (r.at && Date.now() - r.at > 600000) r.n = 0;
        r.at = Date.now();
        if (r.n >= DROP_RETRIES) {
            if (typeof Debug !== 'undefined') Debug.player('stream dropped again (' + why + '), ' + r.n + ' reopens already: giving up');
            return false;
        }
        r.n++;
        state.dropRetries = r;
        if (typeof Debug !== 'undefined')
            Debug.player('stream dropped at ' + pos + ' ms (' + why + '): reopening, try ' + r.n + ' of ' + DROP_RETRIES);
        clearInterval(openWatchdog);
        try { Player.stop(); } catch (e) {}
        var cur = state.playlist[state.playlistIndex];
        var mine = cur && cur.uri === uri;
        UI.toast(I18n.t('player.reconnected', fmtTime(pos)));
        playUri(uri, state.playingTitle, {
            subtitles:  mine && cur.subtitles ? cur.subtitles : [],
            file:       mine && cur.file ? cur.file : null,
            tagSrc:     mine && cur.tagSrc ? cur.tagSrc : null,
            background: state.background,
            resume:     { pos: pos, paused: false }
        });
        return true;
    }

    /* The audio track the transcode server should play, out of the ones it
     * lists for a file: the first in the preferred audio language, else in
     * the second, else the file's default.  Every one of them is playable, the server re-encodes
     * what the TV cannot decode. */
    function preferredServerAudio(tracks, def) {
        var prefs = LanguageList.audioPrefs(Settings.get('audioLang'), Settings.get('audioLang2'));
        for (var p = 0; p < prefs.length; p++) {
            var mine = tracks.filter(function (t) { return LanguageList.matchScore(prefs[p], t.lang || '', t.title || '') > 0; });
            if (!mine.length) continue;
            for (var d = 0; d < mine.length; d++) if (mine[d].index === def) return def;
            return mine[0].index;
        }
        return def;
    }
    /* A pick in the Tracks menu.  A file that plays through the transcode
     * server has one track in its stream, so another one means opening the
     * file again with that track, where playback was. */
    function pickAudioTrack(tr) {
        if (tr.type !== 'SERVER') { Player.setAudioTrack(tr.index); return; }
        var uri = state.playingUri;
        if (!uri || tr.active || !state.openedUrl) return;
        TranscodeServer.chooseAudio(state.openedUrl, tr.index);
        var pos = lastProgress.time || Player.currentTime() || 0;
        var paused = Player.state() === 'PAUSED';
        if (typeof Debug !== 'undefined')
            Debug.player('audio track ' + tr.name + ' through the server: reopening at ' + pos + ' ms');
        closeTrackMenu();
        clearInterval(openWatchdog);
        try { Player.stop(); } catch (e) {}
        var cur = state.playlist[state.playlistIndex];
        var mine = cur && cur.uri === uri;
        playUri(uri, state.playingTitle, {
            subtitles:  mine && cur.subtitles ? cur.subtitles : [],
            file:       mine && cur.file ? cur.file : null,
            tagSrc:     mine && cur.tagSrc ? cur.tagSrc : null,
            background: state.background,
            resume:     { pos: pos, paused: paused }
        });
    }

    /* ── The ways to play a web HLS stream (issue #255) ──────────────
     * hls-ways.js says which way to try: the TV's own player, the paired
     * transcode server, the browser engine, the server re-encoding.  Here
     * the chain is kept for the address that is playing, and the address is
     * opened again when a way fails.
     *
     * hlsWayFailed answers true when it has taken care of the error (the
     * next way is being opened), a text when every way failed (the error to
     * show: the refusal of the TV's own player), and false when the error
     * is not about this at all. */
    var hlsChain = null;            // HlsWays chain of state.playingUri, plus title and opts
    function serverPlaysStreams() {
        return typeof TranscodeServer !== 'undefined' && !!TranscodeServer.playsStreams && TranscodeServer.playsStreams();
    }
    function beginHlsChain(uri, title, opts) {
        if (opts._hlsChain && hlsChain && hlsChain.uri === uri) return;     // the same stream, another way
        hlsChain = null;
        if (typeof HlsWays === 'undefined' || typeof HlsFallback === 'undefined') return;
        if ((typeof TranscodeServer !== 'undefined' && TranscodeServer.isPlayUrl(uri)) || isProxyStream(uri)) return;
        hlsChain = HlsWays.begin(uri, serverPlaysStreams());
        if (!hlsChain) return;
        hlsChain.title = title;
        hlsChain.opts = opts;
        if (hlsChain.way !== 'direct' && typeof Debug !== 'undefined')
            Debug.player('HLS: ' + hlsChain.host + ' played last time through ' + hlsChain.way + ', starting there');
    }
    function hlsWayFailed(text) {
        var c = hlsChain;
        if (!c || c.uri !== state.playingUri) return false;
        var was = c.way;
        var r = HlsWays.failed(c, text, lastProgress.time > 0);
        if (!r) return false;
        if (r.ignore) return true;
        if (r.give) {
            if (typeof Debug !== 'undefined') Debug.player('HLS: ' + was + ' failed (' + text + '), no other way left');
            hlsChain = null;
            return r.give;
        }
        if (typeof Debug !== 'undefined')
            Debug.player(r.next ? 'HLS: ' + was + ' failed (' + text + '), trying ' + r.next
                                : 'HLS: ' + was + ' broke off (' + text + '), opening it again');
        clearInterval(openWatchdog);
        try { Player.stop(); } catch (e) {}
        if (r.next && r.next.indexOf('server') === 0) UI.toast(I18n.t('player.viaServer'));
        var again = {};
        for (var k in c.opts) again[k] = c.opts[k];
        again.askResume = false;    // already answered for this open
        again._hlsChain = true;
        playUri(c.uri, c.title, again);
        return true;
    }
    /* How tall the stream's best picture is, when its manifest was read. */
    function hlsHeightOf(uri) {
        return hlsSeen && hlsSeen.url === uri ? (hlsSeen.info.maxHeight || 0) : 0;
    }

    function retryThroughServer(why) {
        var fb = state.directFallback;
        if (!fb || fb.uri !== state.playingUri || lastProgress.time > 0) return false;
        state.directFallback = null;
        clearInterval(openWatchdog);
        if (typeof Debug !== 'undefined')
            Debug.player('smart routing: direct play failed (' + why + ') — retrying through the transcode server');
        if (typeof TranscodeServer !== 'undefined' && TranscodeServer.markDirectFailed)
            TranscodeServer.markDirectFailed(fb.uri);
        try { Player.stop(); } catch (e) {}
        UI.toast(I18n.t('player.viaServer'));
        var again = {};
        for (var k in fb.opts) again[k] = fb.opts[k];
        again.askResume = false;   // already answered for this open
        playUri(fb.uri, fb.title, again);
        return true;
    }

    /* ── Playlist navigation (auto-play + next/prev) ──────────────── */
    /* Fisher-Yates on a copy.  When shuffle is on we still put the user's
     * clicked item at index 0 so playback starts with what they picked and
     * only *subsequent* items are randomized — matches how music apps
     * behave when you tap a specific track with shuffle enabled. */
    function shufflePlaylist(list, keepFirstIdx) {
        var out = list.slice();
        for (var i = out.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var tmp = out[i]; out[i] = out[j]; out[j] = tmp;
        }
        if (keepFirstIdx >= 0 && keepFirstIdx < list.length) {
            var pinned = list[keepFirstIdx];
            var cur = out.indexOf(pinned);
            if (cur > 0) { out[cur] = out[0]; out[0] = pinned; }
        }
        return out;
    }
    /* A drive's path as shown: "USBDriveA1/Series", without the folder
     * the TV mounts every drive under (/opt/media/, issue #226).  Any
     * other path is shown as it is. */
    function shownDrivePath(path) {
        var p = String(path || '');
        var m = /^\/opt\/media\/(.+?)\/*$/.exec(p);
        return m ? m[1] : p;
    }
    function playFromList(origin, playlist, idx, dir, back) {
        // OK on the song that's playing on in the background: back to it,
        // not a restart.
        var picked = playlist && playlist[idx];
        if (state.background && picked && picked.uri === state.playingUri) { restorePlayer(); return; }
        state.origin        = origin;
        state.originDir     = dir;
        state.originBack    = back || null;
        if (Settings.get('shuffle') && playlist && playlist.length > 1) {
            state.playlist      = shufflePlaylist(playlist, idx);
            state.playlistIndex = 0;
        } else {
            state.playlist      = playlist || [];
            state.playlistIndex = idx;
        }
        var item = state.playlist[state.playlistIndex];
        if (!item) return;
        playUri(item.uri, item.title, { subtitles: item.subtitles || [], file: item.file || null, tagSrc: item.tagSrc || null, askResume: true });
    }
    /* The next (+1) or previous (−1) item to play, wrapping round under
     * repeat-all, or -1.  In the background only music counts: a video in
     * the same folder would play on behind the list with nobody seeing it. */
    function stepIndex(dir) {
        var n = state.playlist.length, i = state.playlistIndex;
        if (i < 0 || !n) return -1;
        var wrap = Settings.get('repeatMode') === 'all';
        for (var k = 0; k < n; k++) {
            i += dir;
            if (i < 0 || i >= n) {
                if (!wrap) return -1;
                i = (i + n) % n;
            }
            if (i === state.playlistIndex) return -1;   // all the way round
            var it = state.playlist[i];
            // A DLNA title has no extension; its URL usually does.
            if (!state.background || FileTypes.kind(it.title || '') === 'audio' ||
                FileTypes.kind(String(it.uri).split('?')[0]) === 'audio') return i;
        }
        return -1;
    }
    function playNext(isAuto) {
        var ni = stepIndex(+1);
        if (ni < 0) return false;
        var item = state.playlist[ni];
        state.playlistIndex = ni;
        if (isAuto) UI.toast(I18n.t('player.upNext', item.title));
        playUri(item.uri, item.title, { subtitles: item.subtitles || [], file: item.file || null, tagSrc: item.tagSrc || null,
                                        background: state.background });
        return true;
    }
    /* OSD Prev / MediaTrackPrevious: restart the current file when we're
     * past the first few seconds, otherwise go to the previous item.  A
     * second press right after a restart therefore lands on the previous
     * item, exactly like a music player. */
    function handlePrev() {
        if (lastProgress.time > RESTART_THRESHOLD_MS) {
            if (scrub.active) cancelScrub(false);
            Player.seekTo(0);
            updateProgress(0, lastProgress.duration);
            flashOSD();
            UI.toast(I18n.t('player.restarted'));
            return;
        }
        if (!playPrev()) UI.toast(I18n.t('player.noPrev'));
    }
    function playPrev() {
        var pi = stepIndex(-1);
        if (pi < 0) return false;
        var item = state.playlist[pi];
        state.playlistIndex = pi;
        playUri(item.uri, item.title, { subtitles: item.subtitles || [], file: item.file || null, tagSrc: item.tagSrc || null,
                                        background: state.background });
        return true;
    }
    /* Under the title: which file of the folder or playlist is playing,
     * "2 / 10" (issue #200).  Nothing for a single file. */
    function updateOsdCount() {
        var el = document.getElementById('osd-count');
        var n = state.playlist.length, i = state.playlistIndex;
        var show = n > 1 && i >= 0 && i < n;
        el.textContent = show ? (i + 1) + ' / ' + n : '';
        el.classList.toggle('hidden', !show);
    }
    /* Next to the title: HDR10, HDR10+ or HLG, once the player has read it
     * out of the file (issue #200).  clear empties it for a file just opened. */
    /* Player.describe(), with the picture size the list knew (a DLNA
     * server gives it) where the player has none: AVPlay leaves it out on
     * some firmware (issue #226). */
    function describePlaying() {
        var d = Player.describe();
        var cur = state.playlist[state.playlistIndex];
        if (d && d.video && !d.video.width && cur && cur.width > 0 && cur.height > 0) {
            d.video.width = cur.width; d.video.height = cur.height;
        }
        return d;
    }
    /* False from the moment a file is opened until it plays: in between
     * the player still describes the file before it. */
    var osdInfoKnown = false;
    function osdInfoReady() { return osdInfoKnown; }
    function updateOsdHdr(clear) {
        var el = document.getElementById('osd-hdr'), res = document.getElementById('osd-res');
        var text = '', size = '';
        if (!clear) {
            try {
                var d = describePlaying();
                if (typeof HdrSei !== 'undefined') text = HdrSei.badge(d.hdr);
                // Beside it: 4K, 1080p or 720p (issue #226).
                size = OsdFormat.resolution(d.video.width, d.video.height);
            } catch (e) {}
        }
        el.textContent = text;
        el.classList.toggle('hidden', !text);
        res.textContent = size;
        res.classList.toggle('hidden', !size);
        updateOsdTracks(clear);
    }
    /* After them: the audio track that plays and the subtitle that shows,
     * as the track menu names them.  Nothing for subtitles while they are
     * off. */
    function updateOsdTracks(clear) {
        var audio = '', sub = '';
        if (!clear) {
            try {
                var t = Player.getTracks(), i;
                // Without the note the track menu adds ("may be stereo
                // without eARC"): it does not fit a badge (issue #226).
                for (i = 0; i < t.audio.length && !audio; i++)
                    if (t.audio[i].active) audio = t.audio[i].short || t.audio[i].name || '';
                // Short, like the audio beside it: the language where the
                // track has one, the menu has the rest (issue #226).
                for (i = 0; i < t.subtitle.length && !sub; i++)
                    if (t.subtitle[i].active && !t.subtitle[i].off)
                        sub = OsdFormat.subtitle(t.subtitle[i].lang, t.subtitle[i].baseName || t.subtitle[i].name);
            } catch (e) {}
        }
        var a = document.getElementById('osd-audio'), s = document.getElementById('osd-sub');
        a.textContent = audio;
        a.classList.toggle('hidden', !audio);
        // A video says so too when none shows (issue #226): the badge is
        // there before and after, and does not come and go.
        // Not in the first moments of a file: its subtitle is often set a
        // second or two in, and the badge said "off" until then.
        var off = !sub && !clear && !state.playingIsAudio && subsOffAt && Date.now() >= subsOffAt;
        if (off) sub = I18n.t('osd.subsOff');
        // A drawing in place of a word like "SUB", which is no language's.
        s.innerHTML = sub ? Icons.svg('captions') + escapeHtml(sub) : '';
        s.classList.toggle('hidden', !sub);
        // In capitals, as the language of a subtitle and the audio beside it.
        s.classList.toggle('osd-caps', !!off);
    }
    /* From when a video without a subtitle says "Subs off": 0 until it plays. */
    var SUBS_OFF_AFTER_MS = 3000;
    var subsOffAt = 0, subsOffTimer = null;
    function armSubsOff() {
        if (subsOffAt) return;             // the same file, playing again after a pause
        subsOffAt = Date.now() + SUBS_OFF_AFTER_MS;
        clearTimeout(subsOffTimer);
        subsOffTimer = setTimeout(function () {
            if (osdInfoKnown) updateOsdTracks(false);
        }, SUBS_OFF_AFTER_MS + 50);
    }
    /* Dim the prev/next OSD buttons when there's nothing on that side.
     * Prev stays lit once the file is far enough in to restart. */
    function updateNextPrevButtons() {
        var prev = document.getElementById('btn-prev');
        var next = document.getElementById('btn-next');
        var wraps = Settings.get('repeatMode') === 'all' && state.playlist.length > 1;
        if (prev) prev.classList.toggle('disabled',
            !wraps && state.playlistIndex <= 0 && lastProgress.time <= RESTART_THRESHOLD_MS);
        if (next) next.classList.toggle('disabled',
            state.playlistIndex < 0 || (!wraps && state.playlistIndex + 1 >= state.playlist.length));
    }

    /* Leave the player and return to the menu playback was launched from,
     * rather than always jumping back to the home screen. */
    function exitPlayer() {
        stopPlayback();
        returnToOrigin();
    }

    /* Stop for good: watched / resume bookkeeping, the decoder released, the
     * mini-player gone. */
    function stopPlayback() {
        // Watched ≥ 90 % counts as seen even if the user stops before the end
        // (markWatched also drops the resume position); anything short of
        // that keeps its position so the file can pick up where it left off.
        if (lastProgress.duration && lastProgress.time / lastProgress.duration >= WatchHistory.WATCHED_FRACTION)
            WatchHistory.markWatched(state.playingUri);
        else if (lastProgress.time > 0)   // time===0 → playback never started;
            WatchHistory.saveResumePos(state.playingUri, lastProgress.time, lastProgress.duration);
        WatchSync.push(state.playingUri);

        resetScrub();
        resetSkipOffer();
        Player.stop();
        state.background = false;
        hideMiniPlayer();
        markNowPlaying();
        hideError();
        document.getElementById('osd-top').classList.add('hidden');
        document.getElementById('osd-bottom').classList.add('hidden');
        closeTrackMenu();
    }

    /* ── Music in the background (issue #105) ────────────────────────
     * BACK on a song that's playing doesn't stop it: the user goes back to
     * the list it came from and it plays on, with a mini-player in the
     * corner and auto-play / repeat carrying on through the folder.  The
     * media keys still work from any screen (see backgroundKeys); OK on
     * the playing song, or INFO, brings the full player back, and Stop
     * ends it.  Video always stops on BACK, as before. */
    function minimizePlayer() {
        if (scrub.active) commitScrub();
        state.background = true;
        closeTrackMenu();
        clearTimeout(osdHideTimer);
        document.getElementById('osd-top').classList.add('hidden');
        document.getElementById('osd-bottom').classList.add('hidden');
        if (typeof Debug !== 'undefined') Debug.player('playing on in the background: ' + state.playingTitle);
        returnToOrigin();
        updateMiniPlayer();
        markNowPlaying();
    }
    function restorePlayer() {
        if (!state.background) return;
        if (typeof SMB !== 'undefined' && SMB.detach) SMB.detach();   // its BACK would steer the player
        if (typeof DLNA !== 'undefined' && DLNA.detach) DLNA.detach();
        if (typeof WebDAV !== 'undefined' && WebDAV.detach) WebDAV.detach();
        state.listBack = null;
        state.background = false;
        hideMiniPlayer();
        UI.showView('view-player'); state.view = 'player';
        flashOSD();
    }
    function stopBackground() {
        stopPlayback();
        UI.toast(I18n.t('mini.stopped'));
    }
    /* A file that won't play in the background: say so and move on, but
     * give up after a whole list of failures. */
    function backgroundError(msg) {
        clearInterval(openWatchdog);
        if (typeof Debug !== 'undefined') Debug.error('background: ' + msg);
        UI.toast(I18n.t('mini.skipped', state.playingTitle));
        state.bgErrors++;
        if (state.bgErrors < Math.max(1, state.playlist.length) && playNext(true)) return;
        stopBackground();
    }

    /* The remote while music plays on behind another screen. */
    function backgroundKeys(code) {
        var K = Remote.KEY;
        switch (code) {
            case K.PLAY: case K.PAUSE: case K.PLAYPAUSE:
                Player.togglePause(); updateMiniPlayer(); return true;
            case K.STOP:    stopBackground(); return true;
            case K.FF:      Player.seekRel( 30000); return true;
            case K.REWIND:  Player.seekRel(-30000); return true;
            case K.CH_UP:   case K.TRACK_NEXT:
                if (!playNext(false)) UI.toast(I18n.t('player.noNext')); return true;
            case K.CH_DOWN: case K.TRACK_PREV:
                handlePrev(); return true;
            case K.INFO:    restorePlayer(); return true;
        }
        return false;
    }

    function updateMiniPlayer() {
        var mini = document.getElementById('mini-player');
        if (!mini) return;
        var on = state.background && !!state.playingUri;
        document.body.classList.toggle('mini-on', on);
        if (!on) { mini.classList.add('hidden'); return; }
        mini.classList.remove('hidden');
        document.getElementById('mini-title').textContent = document.getElementById('audio-title').textContent || state.playingTitle;
        document.getElementById('mini-sub').textContent   = document.getElementById('audio-sub').textContent;
        var art = document.getElementById('audio-art'), mArt = document.getElementById('mini-art');
        var hasArt = !art.classList.contains('hidden') && art.getAttribute('src');
        if (hasArt) mArt.src = art.getAttribute('src'); else mArt.removeAttribute('src');
        mArt.classList.toggle('hidden', !hasArt);
        document.getElementById('mini-note').classList.toggle('hidden', !!hasArt);
        document.getElementById('mini-state').innerHTML = Icons.svg(Player.state() === 'PAUSED' ? 'pause' : 'play');
        updateMiniProgress();
    }
    function updateMiniProgress() {
        var f = document.getElementById('mini-fill');
        if (!f) return;
        var pct = lastProgress.duration ? Math.min(100, lastProgress.time / lastProgress.duration * 100) : 0;
        f.style.width = pct.toFixed(1) + '%';
    }
    function hideMiniPlayer() {
        var mini = document.getElementById('mini-player');
        if (mini) mini.classList.add('hidden');
        document.body.classList.remove('mini-on');
    }
    /* ♪ on the row of whatever plays on in the background. */
    function markNowPlaying() {
        var uri = state.background ? state.playingUri : null;
        var rows = document.querySelectorAll('#browse-list li[data-uri]');
        for (var i = 0; i < rows.length; i++)
            rows[i].classList.toggle('now-playing', !!uri && rows[i].dataset.uri === uri);
    }

    /* Back to the list playback was launched from, rather than always
     * jumping home. */
    function returnToOrigin() {
        if (state.originBack) {
            if (typeof Debug !== 'undefined') Debug.view('origin (return)');
            state.view = 'browse';
            state.originBack({ uri: state.playingUri, title: state.playingTitle });
        } else if (state.origin === 'browse' && state.originDir) {
            if (typeof Debug !== 'undefined') Debug.view('browse (return)');
            UI.showView('view-browse'); state.view = 'browse'; state.browseAtRoot = false;
            listInto(state.originDir, state.playingUri);
        } else if (state.origin === 'playlist' && state.playlistView) {
            if (typeof Debug !== 'undefined') Debug.view('playlist (return)');
            renderPlaylist(state.playingUri);
        } else if (state.origin === 'recent' && Settings.get('recentHistory') && getRecent().length) {
            if (typeof Debug !== 'undefined') Debug.view('recent (return)');
            openRecent();
        } else {
            backToHome();
        }
    }

    function backToHome() {
        tmdbChoosing = false;
        if (typeof Debug !== 'undefined') Debug.view('home');
        Session.at({ kind: 'home' });
        resetScrub();
        // Music playing on in the background keeps playing on the home screen.
        if (!state.background) Player.stop();
        state.view = 'home';
        state.listBack = null;
        state.playlistView = null;
        UI.showView('view-home');
        hideError();
        document.getElementById('osd-top').classList.add('hidden');
        document.getElementById('osd-bottom').classList.add('hidden');
        closeTrackMenu();
    }

    /* Cleanly quit the app from the home view (issue #57).  Tizen exposes
     * this on the current-application object; window.close() is a fallback
     * for the emulator / desktop-preview environment where the tizen
     * namespace isn't present.  Player is stopped first so AVPlay isn't
     * left holding a decoder handle if the user quit mid-playback via
     * exitPlayer → home → BACK. */
    function exitApp() {
        if (typeof Debug !== 'undefined') Debug.action('exit-app');
        if (typeof Debug !== 'undefined' && Debug.endsCleanly) Debug.endsCleanly(true);
        Session.end();   // closed by the user: the next start is a fresh one
        try { Player.stop(); } catch (e) {}
        try {
            if (typeof tizen !== 'undefined' && tizen.application) {
                tizen.application.getCurrentApplication().exit();
                return;
            }
        } catch (e) {
            if (typeof Debug !== 'undefined') Debug.warn('tizen.application.exit failed: ' + (e.message || e));
        }
        try { window.close(); } catch (e) {}
    }

    /* ── OSD show/hide ────────────────────────────────────────────── */
    /* Subtitles step clear of the controls while those are up (issue
     * #196).  The bars are hidden from half a dozen places, so this watches
     * the bottom bar's class instead of trusting every one of them to say
     * so.  The top of each bar is a fade to nothing; a line may sit in the
     * faint end of it. */
    var OSD_FADE = 70;
    function syncSubtitleLift() {
        var ov  = document.getElementById('subtitle-overlay');
        var top = document.getElementById('osd-top');
        var bot = document.getElementById('osd-bottom');
        if (!ov || !top || !bot) return;
        var up = !bot.classList.contains('hidden') && bot.offsetHeight > 0;
        if (up) {
            ov.style.setProperty('--osd-top',    Math.max(0, top.offsetHeight - OSD_FADE) + 'px');
            ov.style.setProperty('--osd-bottom', Math.max(0, bot.offsetHeight - OSD_FADE) + 'px');
        }
        ov.classList.toggle('osd-up', up);
    }
    function watchOsdForSubtitles() {
        var bot = document.getElementById('osd-bottom');
        if (!bot || typeof MutationObserver === 'undefined') return;
        new MutationObserver(syncSubtitleLift)
            .observe(bot, { attributes: true, attributeFilter: ['class'] });
    }

    var osdHideTimer = null;
    function showOSD(visible) {
        // Music in the background: no OSD to show, and focusing its buttons
        // would pull the cursor out of the list the user is in.
        if (visible && state.view !== 'player') return;
        var wasHidden = document.getElementById('osd-bottom').classList.contains('hidden');
        // A track switched in the menu since the bars were last up, or a
        // picture size the player learned in the meantime.  Not while a
        // file is still opening: the player then describes the one before.
        if (visible && wasHidden && osdInfoReady()) updateOsdHdr(false);
        document.getElementById('osd-top').classList.toggle('hidden', !visible);
        document.getElementById('osd-bottom').classList.toggle('hidden', !visible);
        if (!visible) {
            document.getElementById('more-menu').classList.add('hidden');
        }
        if (visible) {
            UI.refreshFocusables();
            // The cursor starts on the progress bar every time the controls
            // come up: Left / Right seek there as they do with the controls
            // away, OK pauses, and the buttons are one Down away (issue #226).
            if (wasHidden) {
                var bar = document.getElementById('progress-bar');
                if (bar) UI.focusOn(bar);
            }
        }
        updateSkipOffer();     // it makes way for the controls, and comes back after them
    }

    /* ── Skip intro / recap / credits (issue #253) ───────────────────
     * Only from the file's own chapters, and only those it names as one of
     * the three (js/chapters.js): nothing is looked up and nothing guessed.
     * While such a chapter plays and the controls are away, a small offer
     * sits bottom right for a few seconds and OK jumps to the chapter's
     * end.  With the controls up, or once the offer is gone, OK is what it
     * always was. */
    var SKIP_OFFER_MS = 8000;
    var SKIP_LABEL = { intro: 'skip.intro', recap: 'skip.recap', credits: 'skip.credits' };
    var skip = { segments: [], loaded: false, current: null, taken: null, until: 0, expired: false };

    function loadSkipSegments() {
        // Once a file: the player reports more than once what it learns
        // of it, and a fresh list would bring a taken offer back.
        var chapters = Player.chapters ? Player.chapters() : [];
        if (skip.loaded || !chapters.length) return;
        skip.loaded = true;
        var on = Settings.get('skipChapters') !== false && !state.playingIsAudio;
        skip.segments = on ? Chapters.skippable(chapters) : [];
        if (skip.segments.length && typeof Debug !== 'undefined')
            Debug.player('chapters to offer a skip for: ' + skip.segments.map(function (s) {
                return s.kind + ' ' + fmtTime(s.start) + '-' + fmtTime(s.end);
            }).join(', '));
        updateSkipOffer();
    }
    function resetSkipOffer() {
        skip.segments = [];
        skip.current = skip.taken = null;
        skip.loaded = false;
        paintSkipOffer(null);
    }
    function paintSkipOffer(seg) {
        var el = document.getElementById('skip-offer');
        if (!el) return;
        if (seg) document.getElementById('skip-offer-label').textContent = I18n.t(SKIP_LABEL[seg.kind]);
        el.classList.toggle('hidden', !seg);
    }
    function skipOfferUp() {
        var el = document.getElementById('skip-offer');
        return !!el && !el.classList.contains('hidden');
    }
    function isUp(id) { return !document.getElementById(id).classList.contains('hidden'); }

    function updateSkipOffer() {
        if (!skip.segments.length) { if (skipOfferUp()) paintSkipOffer(null); return; }
        // A seek in flight still reports the position it left from.
        if (scrub.active || scrub.waiting) { paintSkipOffer(null); return; }
        var seg = Chapters.at(skip.segments, lastProgress.time);
        if (seg !== skip.current) { skip.current = seg; skip.until = 0; skip.expired = false; }
        // A skip lands on a keyframe, which may lie just inside the chapter
        // it left: no second offer until the chapter is really behind us.
        if (!seg) skip.taken = null;
        var inTheWay = state.view !== 'player' || state.background ||
                       isUp('osd-bottom') || isUp('track-menu') || isUp('file-info') || isUp('more-menu') ||
                       isUp('picker') || isUp('error-overlay');
        if (!seg || seg === skip.taken || skip.expired || inTheWay) { paintSkipOffer(null); return; }
        if (!skip.until) skip.until = Date.now() + SKIP_OFFER_MS;
        if (Date.now() > skip.until) { skip.expired = true; paintSkipOffer(null); return; }
        paintSkipOffer(seg);
    }

    /* OK on the offer.  Credits that run to the end of the file stop a
     * second short of it, so the file ends as it would have: marked
     * watched, and on to the next one when auto-play says so. */
    function takeSkipOffer() {
        var seg = skip.current;
        if (!seg) return false;
        var dur = Player.duration() || lastProgress.duration;
        var target = dur > 0 ? Math.min(seg.end, dur - 1000) : seg.end;
        if (!(target > lastProgress.time)) return false;
        if (typeof Debug !== 'undefined') Debug.action('skip ' + seg.kind + ' to ' + fmtTime(target));
        skip.taken = seg;
        paintSkipOffer(null);
        // The end of a stream is only called an early one from where the
        // playhead was last seen (oncomplete): that is here now.
        lastProgress.time = target;
        scrubSeekTo(target);
        return true;
    }
    /* While paused the bars stay up, with the badges and the position on
     * them (issue #226); playing again shows them and starts the five
     * seconds over (onstatechange 'playing'). */
    function scheduleOSDHide() {
        clearTimeout(osdHideTimer);
        osdHideTimer = setTimeout(function () {
            if (Player.state() === 'PAUSED') return;
            // The More menu hangs above its button: the bar stays under it.
            if (isUp('more-menu')) { scheduleOSDHide(); return; }
            showOSD(false);
        }, 5000);
    }
    function flashOSD() { showOSD(true); scheduleOSDHide(); }

    /* ── Where the cursor is in the controls (issue #226) ─────────────
     * Two places: the progress bar and the row of buttons under it.  On
     * the bar Left / Right seek, Down goes to the buttons and OK pauses;
     * on the row Left / Right walk the buttons, round from the last to
     * the first, and Up goes back to the bar. */
    function osdButtons() {
        return [].filter.call(document.querySelectorAll('#osd-bottom .controls .ctrl'), function (b) {
            return !b.classList.contains('hidden') && b.offsetParent !== null;
        });
    }
    /* The button the cursor is on, or null: on the bar, or nowhere yet. */
    function osdFocusedButton() {
        var el = document.querySelector('#osd-bottom .controls .ctrl.focused');
        return el || null;
    }
    function osdFocusBar() {
        var bar = document.getElementById('progress-bar');
        if (bar && bar.offsetParent !== null) UI.focusOn(bar);
    }
    /* Down from the bar: to the button the cursor left it from, so one
     * look at the position does not cost the place in the row; play /
     * pause the first time. */
    var osdLastButton = null;
    function osdFocusRow() {
        var buttons = osdButtons();
        if (!buttons.length) return;
        UI.focusOn(buttons.indexOf(osdLastButton) >= 0 ? osdLastButton : buttons[0]);
    }
    function osdStepRow(delta) {
        var buttons = osdButtons(), at = buttons.indexOf(osdFocusedButton());
        if (!buttons.length) return;
        UI.focusOn(buttons[OsdFormat.wrap(at + delta, buttons.length)]);
    }
    /* The key hints between the two times follow the cursor. */
    function updateOsdKeys(el) {
        var bottom = document.getElementById('osd-bottom');
        if (!el || !el.closest) return;
        var keys = el.closest('#more-menu') ? 'menu'
                 : el.id === 'progress-bar' ? 'bar'
                 : el.closest('#osd-bottom') ? 'row' : '';
        if (!keys) return;
        if (keys === 'row') osdLastButton = el;
        bottom.setAttribute('data-keys', keys);
    }

    /* ── Fast seeking / scrub mode (issue: percentage-based seeking) ──
     * Left/Right and RW/FF no longer fire a real seek per press.  They move
     * a preview position along the progress bar, and the seek is committed
     * only after the keys go quiet for a moment (or instantly on OK).  Held
     * or rapid presses accelerate from the familiar 10 s step up to
     * duration-relative jumps (1–2 % of the file), so crossing a 3-hour
     * movie takes seconds while a couple of taps still nudge by 10 s.
     * BACK cancels a scrub without seeking.  Files with no known duration
     * (live streams) keep the old immediate fixed-step seek. */
    var scrub = { active: false, waiting: false, pos: 0, dir: 0, steps: 0, timer: null, commitAt: 0 };
    var SCRUB_COMMIT_MS = 600;   // quiet time before the preview position is seeked
    // AVPlay's seekTo is asynchronous: getCurrentTime() keeps reporting the
    // PRE-seek playhead until the pipeline flushes — seconds, on SMB/network
    // streams.  So after committing we keep painting the preview position
    // (scrub.waiting) until a progress sample lands near the target, with a
    // hard timeout in case the seek silently fails.
    var SCRUB_SETTLE_TOL_MS = 4000;
    var SCRUB_SETTLE_MAX_MS = 10000;

    function scrubStepSize(n, durMs, baseMs) {
        // n = consecutive steps in one direction within this scrub session.
        // A session ends after SCRUB_COMMIT_MS of silence, so slow discrete
        // presses never accelerate — only holds / rapid taps do.
        var ms;
        if      (n <= 3)  ms = 10000;
        else if (n <= 8)  ms = 30000;
        else if (n <= 15) ms = Math.max(60000,  durMs * 0.01);
        else              ms = Math.max(120000, durMs * 0.02);
        return Math.max(baseMs, ms);
    }

    function scrubStep(dir, baseMs) {
        var dur = Player.duration() || lastProgress.duration;
        if (!dur || dur <= 0) {              // duration unknown → seek directly
            Player.seekRel(dir * baseMs);
            flashOSD();
            return;
        }
        if (!scrub.active) {
            scrub.active = true;
            // If a committed seek is still in flight, currentTime() is stale
            // (pre-seek) — continue from the target we already committed to.
            if (!scrub.waiting)
                scrub.pos = Player.currentTime() || lastProgress.time;
            scrub.dir    = 0;
            scrub.steps  = 0;
        }
        if (dir !== scrub.dir) { scrub.dir = dir; scrub.steps = 0; }
        scrub.steps++;
        scrub.pos = Math.max(0, Math.min(dur - 1000,
                        scrub.pos + dir * scrubStepSize(scrub.steps, dur, baseMs)));
        updateProgress(scrub.pos, dur);
        updateScrubUI(true, scrub.pos);
        // Pin the OSD while scrubbing; the hide timer restarts on commit.
        showOSD(true);
        clearTimeout(osdHideTimer);
        clearTimeout(scrub.timer);
        scrub.timer = setTimeout(commitScrub, SCRUB_COMMIT_MS);
    }

    function commitScrub() {
        if (!scrub.active) return;
        clearTimeout(scrub.timer);
        scrub.active = false;
        scrub.steps  = 0;
        scrubSeekTo(scrub.pos);
        updateScrubUI(false);
        flashOSD();
    }

    /* Seek and keep painting `ms` on the bar until the seek completes.
     * Shared by scrub commits and 0-9 jumps.  Completion comes from
     * Player.seekTo's callback — AVPlay lands on a keyframe, possibly tens
     * of seconds from the target, so distance-to-target can't detect it
     * (SCRUB_SETTLE_* in onprogress remain as backstops in case a firmware
     * never fires the callback).  The seq token keeps a late callback from
     * an overridden seek from unfreezing a newer one still in flight. */
    function scrubSeekTo(ms) {
        scrub.pos      = ms;
        scrub.waiting  = true;
        scrub.commitAt = Date.now();
        scrub.seq      = (scrub.seq || 0) + 1;
        var seq = scrub.seq;
        Player.seekTo(ms, function () {
            if (seq !== scrub.seq || !scrub.waiting) return;
            scrub.waiting = false;
            if (!scrub.active)
                updateProgress(Player.currentTime(), Player.duration() || lastProgress.duration);
        });
        updateProgress(ms, Player.duration() || lastProgress.duration);
    }

    function cancelScrub(restoreBar) {
        clearTimeout(scrub.timer);
        scrub.active = false;
        scrub.steps  = 0;
        updateScrubUI(false);
        if (restoreBar) {
            // A still-settling earlier commit means the bar should show its
            // target, not the stale pre-seek playhead.
            if (scrub.waiting) updateProgress(scrub.pos, Player.duration() || lastProgress.duration);
            else               updateProgress(lastProgress.time, lastProgress.duration);
            flashOSD();
        }
    }

    /* Full reset — leaving the player or starting a new file.  Unlike
     * cancelScrub this also drops the settle-wait, which would otherwise
     * suppress the next file's progress updates. */
    function resetScrub() {
        cancelScrub(false);
        scrub.waiting  = false;
        scrub.commitAt = 0;
    }

    function updateScrubUI(on, posMs) {
        document.getElementById('progress-fill').classList.toggle('scrubbing', !!on);
        document.getElementById('progress-thumb').classList.toggle('scrubbing', !!on);
        var delta = document.getElementById('time-scrub-delta');
        if (!delta) return;
        if (!on) { delta.classList.add('hidden'); return; }
        var d = posMs - lastProgress.time;
        delta.textContent = (d < 0 ? '−' : '+') + fmtTime(Math.abs(d));
        delta.classList.remove('hidden');
    }

    function installMediaSessionHandlers() {
        if (!('mediaSession' in navigator)) return;
        function ifPlaying(fn) {
            return function () { if (state.view === 'player') { fn(); flashOSD(); } };
        }
        var pairs = [
            ['play',          ifPlaying(function () { Player.play(); })],
            ['pause',         ifPlaying(function () { Player.pause(); })],
            ['stop',          ifPlaying(function () { exitPlayer(); })],
            ['seekbackward',  ifPlaying(function () { Player.seekRel(-30000); })],
            ['seekforward',   ifPlaying(function () { Player.seekRel( 30000); })],
            ['previoustrack', ifPlaying(function () { handlePrev(); })],
            ['nexttrack',     ifPlaying(function () { playNext(false); })]
        ];
        for (var i = 0; i < pairs.length; i++) {
            try { navigator.mediaSession.setActionHandler(pairs[i][0], pairs[i][1]); } catch (e) {}
        }
    }

    function showSpinner(msg) {
        var sp = document.getElementById('spinner');
        sp.querySelector('.spinner-text').textContent = msg || I18n.t('common.loading');
        sp.classList.remove('hidden');
    }
    function hideSpinner() { document.getElementById('spinner').classList.add('hidden'); }

    /* kind 'codec': the message is our own (and so translated), and the
     * codec hint below can't be matched out of its text.
     * kind 'gone': the file isn't there; no hint about what is in it. */
    function showError(msg, kind) {
        state.failedUri = state.playingUri;
        if (state.background) { backgroundError(msg); return; }
        // Hide all sibling overlays so the error stays the only focusable thing
        document.getElementById('osd-top').classList.add('hidden');
        document.getElementById('osd-bottom').classList.add('hidden');
        stopOnlineSubsSearch();
        document.getElementById('track-menu').classList.add('hidden');
        document.getElementById('more-menu').classList.add('hidden');
        hideSpinner();
        clearInterval(openWatchdog);

        // Hint for opaque codec-not-supported errors
        var hint = '';
        var uri = state.playingUri || '';
        // AVPlay-failed-on-MKV is signalled with the "MKV_CODEC:" prefix from
        // player.js.  The old "MKV not supported" HTML5 message is kept in the
        // match for safety, but AVPlay DOES support the MKV container on these
        // TVs — a failure is a codec inside it, most often DTS/TrueHD audio.
        var isMkv = /^MKV_CODEC:/.test(msg) || /\.mkv($|\?)/i.test(uri) || /MKV not supported/i.test(msg);
        // Legacy containers that AVPlay opens but rejects fast on codec grounds
        // — DivX/Xvid AVI, WMV (VC-1/WMV9), FLV, old MPEG.  We see this as a
        // sub-second "Unknown error" from AVPlay after a clean network/SMB
        // transport.  No path forward in-app: TV's hardware decoder doesn't
        // know these codecs.
        var isLegacyContainer = /\.(avi|wmv|flv|rm|rmvb|mpe?g|vob|divx|asf)($|\?)/i.test(uri);

        if (kind === 'gone') {
            hint = '';
        } else if (isLegacyContainer) {
            var ext = (uri.match(/\.([a-z0-9]+)(?:[?#]|$)/i) || [,''])[1].toLowerCase();
            msg = I18n.t('err.legacyTitle', ext.toUpperCase());
            hint = I18n.t('err.legacyHint', ext.toUpperCase(), RELEASES_URL,
                          'ffmpeg -i input.' + ext + ' -c:v libx264 -preset fast -c:a aac -b:a 192k output.mp4');
        } else if (!/^MKV_CODEC:/.test(msg) && /^https?:/i.test(uri) && /connection|network|timeout/i.test(msg)) {
            /* A stream that stopped arriving, as after a long seek on a slow
             * host: with an address ending in .mkv this read as a codec
             * problem in a file that had been playing fine (issue #280). */
            hint = I18n.t('err.networkHint');
        } else if (isMkv) {
            msg = I18n.t('err.mkvTitle');
            hint = I18n.t('err.mkvHint', RELEASES_URL, 'ffmpeg -i input.mkv -c:v copy -c:a ac3 -b:a 640k output.mkv');
        } else if (/not.supported|unknown error/i.test(msg) && hlsRefusedAsHevcFmp4()) {
            // Issue #255: the stream itself is fine, the TV's player is not up to it.
            msg = I18n.t('err.hlsHevcTitle');
            hint = I18n.t('err.hlsHevcHint');
        } else if (kind === 'codec' || /unknown error|not supported|invalid|stuck loading|unsupported source/i.test(msg)) {
            hint = I18n.t('err.codecHint', 'ffmpeg -i input.ext -c copy output.mp4');
        } else if (/connection|network|timeout/i.test(msg)) {
            hint = I18n.t('err.networkHint');
        }

        document.getElementById('error-title').textContent = msg;
        document.getElementById('error-hint').textContent  = hint;
        document.getElementById('error-overlay').classList.remove('hidden');

        UI.refreshFocusables();
        var btn = document.querySelector('#error-overlay .btn');
        if (btn) UI.focusOn(btn);
    }
    function hideError() {
        document.getElementById('error-overlay').classList.add('hidden');
    }

    function updatePlayPauseButton(state) {
        // Both drawings are in the button; the class says which one shows.
        document.getElementById('btn-playpause').classList.toggle('is-playing', state === 'playing');
    }

    function updateProgress(timeMs, durMs) {
        document.getElementById('time-current').textContent = fmtTime(timeMs);
        // On the right: what is left at the speed it plays at, and the
        // time of day it ends (issue #226).  A live stream has neither.
        var left = OsdFormat.remaining(timeMs, durMs, Player.getSpeed ? Player.getSpeed() : 1);
        var right = '';
        if (durMs > 0) {
            right = '\u2212' + fmtTime(left) + '  \u00b7  ' +
                    I18n.t('player.ends', Clock.now(new Date(Date.now() + left)));
        }
        document.getElementById('time-duration').textContent = right;
        setProgressBar(OsdFormat.percent(timeMs, durMs));
    }
    /* The fill and the knob at its end go together. */
    function setProgressBar(pct) {
        var at = pct.toFixed(1) + '%';
        document.getElementById('progress-fill').style.width = at;
        var thumb = document.getElementById('progress-thumb');
        if (thumb) thumb.style.left = at;
    }

    /* Format a duration for the browser's length column: "23m", "1h47m". */
    function fmtLength(ms) {
        var m = Math.round(ms / 60000), h = Math.floor(m / 60);
        return (h ? h + 'h' : '') + (m % 60) + 'm';
    }

    /* Return the row's icon: a check if the file is watched, otherwise the
     * icon for kind ('recent' gives the Recently Played star). */
    /* The bar under the name of a partly watched file; seen is what
     * WatchHistory.snapshot().state() returned, or null. */
    function progressBar(seen) {
        if (!seen || seen.progress === null) return '';
        return '<span class="progress"><i style="width:' + Math.round(seen.progress * 100) + '%"></i></span>';
    }

    function watchedIcon(watched, kind) {
        if (watched) return '<span class="icon" title="' + escapeHtml(I18n.t('browse.watched')) + '">✓</span>';
        return '<span class="icon">' + (kind === 'recent' ? '★' : FileTypes.icon(kind)) + '</span>';
    }

    function fmtTime(ms) {
        if (typeof ms !== 'number' || isNaN(ms) || ms < 0) return '00:00';
        var s = Math.floor(ms / 1000);
        var h = Math.floor(s / 3600); s -= h * 3600;
        var m = Math.floor(s / 60);   s -= m * 60;
        var p = function (n) { return n < 10 ? '0' + n : '' + n; };
        return (h ? p(h) + ':' : '') + p(m) + ':' + p(s);
    }

    /* ── Settings view ────────────────────────────────────────────── */
    /* group: the id of a group to open and put the cursor on, with the
     * groups it sits in ('grp-smb' opens Servers first). */
    function openSettings(group) {
        tmdbChoosing = false;
        UI.showView('view-settings'); state.view = 'settings';
        Session.at({ kind: 'settings' });
        refreshSettingsValues();
        renderPairingBlock();
        renderTvInfo();
        var version = (typeof TvInfo !== 'undefined' && TvInfo.getAppVersion) ? TvInfo.getAppVersion() : '';
        document.getElementById('settings-version').textContent = (version ? 'Tessel ' + version : 'Tessel') + ' \u00b7 GPL-3.0-or-later';
        if (group) revealSettingsGroup(group);
    }

    /* ── Settings in two panes (issue #226) ──────────────────────────
     * The headers directly in .settings-content are the left pane.  The
     * one under the cursor has its group open in the right pane and every
     * other is closed, so exactly one group shows.  Headers inside a
     * group (SMB, WebDAV and the transcode server under Servers) still
     * open and close in place. */
    function isSettingsNav(el) {
        return !!el && el.classList.contains('settings-section-toggle') &&
               !!el.parentNode && el.parentNode.classList.contains('settings-content');
    }
    function settingsNavItems() {
        var all = document.querySelectorAll('.settings-content > .settings-section-toggle');
        return Array.prototype.slice.call(all);
    }
    /* The header in the left pane that el belongs to: itself, or the one
     * whose group el is in. */
    function settingsNavOf(el) {
        if (isSettingsNav(el)) return el;
        var top = null;
        for (var g = el && el.closest ? el.closest('.settings-group') : null; g; g = g.parentNode.closest('.settings-group')) top = g;
        return top ? settingsToggleOf(top) : null;
    }
    function selectSettingsGroup(toggle) {
        settingsNavItems().forEach(function (t) {
            var grp = document.getElementById(t.getAttribute('data-toggle'));
            if (!grp) return;
            var open = t === toggle;
            if (grp.classList.contains('is-collapsed') === !open) return;
            grp.classList.toggle('is-collapsed', !open);
            t.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) grp.scrollTop = 0;
        });
        var title = toggle.querySelector('.settings-section-title');
        document.getElementById('settings-pane-title').textContent = title ? title.textContent : '';
        UI.refreshFocusables();
    }
    /* What the cursor can land on in a group, top to bottom. */
    function settingsRowsIn(grp) {
        var all = grp ? grp.querySelectorAll('button, input') : [];
        return Array.prototype.filter.call(all, function (el) {
            return el.offsetParent !== null && !el.classList.contains('hidden');
        });
    }
    /* From a header into its group.  False when the group has nothing to
     * land on (TV Information is only to read). */
    function enterSettingsGroup(toggle) {
        var rows = settingsRowsIn(document.getElementById(toggle.getAttribute('data-toggle')));
        if (!rows.length) return false;
        UI.focusOn(rows[0]);
        return true;
    }
    /* Left and Right in Settings: Right on a header steps into its group,
     * Left in a group goes back to its header.  Returns true when it took
     * the key. */
    function settingsSideways(dir) {
        var at = document.querySelector('#view-settings .focused');
        if (!at) return false;
        if (isSettingsNav(at)) return dir > 0 ? (enterSettingsGroup(at), true) : true;
        if (dir > 0) return true;                   // nothing further right
        var nav = settingsNavOf(at);
        if (nav) UI.focusOn(nav);
        return true;
    }
    /* Up and Down stay in their pane.  By geometry the cursor fell out of
     * the bottom of a group onto a header further down the left pane,
     * which opened another group.  Returns true when the cursor moved. */
    function settingsVertical(dir) {
        var at = document.querySelector('#view-settings .focused');
        if (!at) return false;
        var nav = settingsNavOf(at);
        var column = isSettingsNav(at) ? settingsNavItems()
                   : settingsRowsIn(nav ? document.getElementById(nav.getAttribute('data-toggle')) : null);
        var to = column[column.indexOf(at) + (dir === 'down' ? 1 : -1)];
        if (!to) return false;
        UI.focusOn(to);
        return true;
    }
    /* Under the right pane: a line about the row or header under the
     * cursor, for those that have one.  A row names its text in data-help;
     * a header's goes by the group it opens. */
    var GROUP_HELP = {
        'grp-general': 'settings.desc.grp-general', 'grp-playback': 'settings.desc.grp-playback',
        'grp-subs': 'settings.desc.grp-subs', 'grp-browse': 'settings.desc.grp-browse',
        'grp-servers': 'settings.desc.grp-servers', 'grp-smb': 'settings.desc.grp-smb',
        'grp-dav': 'settings.desc.grp-dav', 'grp-srv': 'settings.desc.grp-srv',
        'grp-cast': 'settings.desc.grp-cast', 'grp-backup': 'settings.desc.grp-backup',
        'grp-dbg': 'settings.desc.grp-dbg', 'grp-tvinfo': 'settings.desc.grp-tvinfo'
    };
    var SETTINGS_HELP_ROOM = 164, SETTINGS_HELP_GAP = 24;   // px, as in css/style.css
    function showSettingsHelp(el) {
        var box = document.getElementById('settings-help');
        if (!box) return;
        var row = el.closest('.settings-row') || el;
        var key = row.getAttribute('data-help') || GROUP_HELP[el.getAttribute('data-toggle')] || '';
        var text = key ? I18n.t(key) : '';
        if (text === key) text = '';
        document.getElementById('settings-help-text').textContent = text;
        box.classList.toggle('hidden', !text);
        // The rows end where the help begins.  It is three lines high; a
        // text that runs to a fourth, in a longer language or a wider
        // font, pushed up over the last row in view (issue #226).
        var room = text ? box.offsetHeight + SETTINGS_HELP_GAP : 0;
        box.parentNode.style.setProperty('--help-room', Math.max(SETTINGS_HELP_ROOM, room) + 'px');
    }
    /* The settings that are only on or off show a switch.  The word stays
     * in the element for a screen reader; the stylesheet draws the switch
     * over it.  By name, not by the word: Repeat mode also reads "Off" and
     * has three values. */
    var SWITCH_VALUES = ['setting-auto-play-value', 'setting-save-subs-value', 'setting-shared-history-value', 'setting-recent-value',
                         'setting-shuffle-value', 'setting-show-hidden-value', 'setting-file-ops-value', 'setting-folder-play-value',
                         'setting-key-hints-value', 'setting-skip-chapters-value', 'setting-show-meta-value', 'setting-show-support-value',
                         'setting-subtitle-ass-hold-value'];
    function drawSettingsSwitches() {
        var on = I18n.t('common.on');
        SWITCH_VALUES.forEach(function (id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.classList.add('switch');
            el.classList.toggle('is-on', el.textContent === on);
        });
    }
    function settingsToggleOf(grp) {
        return document.querySelector('.settings-section-toggle[data-toggle="' + grp.id + '"]');
    }
    function setSettingsGroup(toggle, grp, open) {
        grp.classList.toggle('is-collapsed', !open);
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        UI.refreshFocusables();
    }
    /* Open the groups around this group's header and put the cursor on it. */
    function revealSettingsGroup(id) {
        var grp = document.getElementById(id);
        var toggle = grp && settingsToggleOf(grp);
        if (!toggle) return;
        // The left pane first: that closes whichever group was showing.
        var nav = settingsNavOf(toggle);
        if (nav) selectSettingsGroup(nav);
        for (var up = toggle.closest('.settings-group'); up; up = up.parentNode.closest('.settings-group')) {
            var t = settingsToggleOf(up);
            if (t && !isSettingsNav(t)) setSettingsGroup(t, up, true);
        }
        UI.focusOn(toggle);
    }
    /* Back in Settings closes the open group the cursor is in, or on the
     * header of, and leaves the cursor on that header (issue #208).  Return
     * false when there is none to close: Back then leaves Settings. */
    function closeSettingsGroup() {
        var at = document.querySelector('#view-settings .focused');
        if (!at) return false;
        // On a header of the left pane there is nothing to close: its
        // group shows for as long as the cursor is there.
        if (isSettingsNav(at)) return false;
        var grp = null;
        if (at.classList.contains('settings-section-toggle') && at.getAttribute('aria-expanded') === 'true')
            grp = document.getElementById(at.getAttribute('data-toggle'));
        if (!grp) grp = at.closest('.settings-group');
        var toggle = grp && settingsToggleOf(grp);
        if (!toggle) return false;
        // Out of a group of the right pane: back to its header, which
        // keeps it showing.
        if (!isSettingsNav(toggle)) setSettingsGroup(toggle, grp, false);
        UI.focusOn(toggle);
        return true;
    }
    function refreshSettingsValues() {
        document.getElementById('setting-ui-lang-value').textContent       = uiLanguageName(Settings.get('uiLanguage'));
        document.getElementById('setting-start-screen-value').textContent  = StartScreen.nameFor(Settings.get('startScreen'));
        document.getElementById('setting-audio-lang-value').textContent    = LanguageList.nameFor(Settings.get('audioLang'));
        document.getElementById('setting-audio-lang2-value').textContent   = LanguageList.nameFor(Settings.get('audioLang2'));
        document.getElementById('setting-subtitle-lang-value').textContent = LanguageList.nameFor(Settings.get('subtitleLang'));
        document.getElementById('setting-subtitle-lang2-value').textContent = LanguageList.nameFor(Settings.get('subtitleLang2'));
        document.getElementById('setting-subtitle-files-value').textContent = subtitleFilesName(Settings.get('subtitleFiles'));
        document.getElementById('setting-repeat-mode-value').textContent   = repeatName(Settings.get('repeatMode'));
        document.getElementById('setting-auto-play-value').textContent     = I18n.t(Settings.get('autoPlay') ? 'common.on' : 'common.off');
        document.getElementById('setting-resume-mode-value').textContent   = resumeModeName(Settings.get('resumeMode'));
        document.getElementById('setting-shared-history-value').textContent = I18n.t(Settings.get('sharedHistory') ? 'common.on' : 'common.off');
        document.getElementById('setting-recent-value').textContent        = I18n.t(Settings.get('recentHistory') ? 'common.on' : 'common.off');
        document.getElementById('setting-shuffle-value').textContent       = I18n.t(Settings.get('shuffle') ? 'common.on' : 'common.off');
        document.getElementById('setting-aspect-mode-value').textContent   = AspectRatio.nameFor(Settings.get('aspectMode'));
        document.getElementById('setting-browse-filter-value').textContent = browseFilterName(Settings.get('browseFilter'));
        document.getElementById('setting-show-hidden-value').textContent   = I18n.t(Settings.get('showHidden') ? 'common.on' : 'common.off');
        document.getElementById('setting-file-ops-value').textContent      = I18n.t(Settings.get('fileOps') ? 'common.on' : 'common.off');
        document.getElementById('setting-folder-play-value').textContent   = I18n.t(Settings.get('folderPlayRows') ? 'common.on' : 'common.off');
        document.getElementById('setting-save-subs-value').textContent     = I18n.t(Settings.get('saveSubtitles') ? 'common.on' : 'common.off');
        document.getElementById('setting-key-hints-value').textContent     = I18n.t(Settings.get('keyHints') ? 'common.on' : 'common.off');
        document.getElementById('setting-skip-chapters-value').textContent = I18n.t(Settings.get('skipChapters') ? 'common.on' : 'common.off');
        document.getElementById('setting-subtitle-ass-hold-value').textContent = I18n.t(Settings.get('subtitleAssHold') ? 'common.on' : 'common.off');
        document.getElementById('setting-show-meta-value').textContent     = I18n.t(Settings.get('showMeta') ? 'common.on' : 'common.off');
        tmdbKeyState();
        osubKeyState();
        document.getElementById('setting-server-pictures-value').textContent = serverPicturesName(Settings.get('serverPictures'));
        document.getElementById('setting-tmdb-scope-value').textContent    = tmdbScopeName(Settings.get('tmdbScope'));
        document.getElementById('setting-tmdb-folders-value').textContent  = tmdbFoldersCount();
        document.getElementById('setting-list-scroll-value').textContent   = listScrollName(Settings.get('listScroll'));
        document.getElementById('setting-time-format-value').textContent   = timeFormatName(Settings.get('timeFormat'));
        document.getElementById('setting-network-value').textContent       = networkLevelName(NetworkAccess.level());
        document.getElementById('setting-show-support-value').textContent  = I18n.t(Settings.get('showSupport') ? 'common.on' : 'common.off');
        document.getElementById('support-block').classList.toggle('hidden', !Settings.get('showSupport'));
        document.getElementById('setting-slideshow-interval-value').textContent = slideshowName(Settings.get('slideshowSeconds'));
        document.getElementById('setting-network-buffer-value').textContent = networkBufferName(Settings.get('networkBuffer'));
        document.getElementById('setting-subtitle-size-value').textContent     = SubtitleStyle.nameForSize(Settings.get('subtitleSize'));
        document.getElementById('setting-subtitle-font-value').textContent     = SubtitleStyle.nameForFont(Settings.get('subtitleFont'));
        document.getElementById('setting-subtitle-color-value').textContent    = SubtitleStyle.nameForColor(Settings.get('subtitleColor'));
        document.getElementById('setting-subtitle-weight-value').textContent   = SubtitleStyle.nameForWeight(Settings.get('subtitleWeight'));
        document.getElementById('setting-subtitle-position-value').textContent = SubtitleStyle.nameForPosition(Settings.get('subtitlePosition'));
        document.getElementById('setting-subtitle-bg-value').textContent       = SubtitleStyle.nameForBg(Settings.get('subtitleBg'));
        document.getElementById('setting-subtitle-ass-value').textContent      = SubtitleStyle.nameForAss(Settings.get('subtitleAss'));
        drawSettingsSwitches();
        // Mirror repeat + aspect state to the OSD buttons if visible
        updateRepeatButton();
        updateAspectButton();
    }
    function renderTvInfo() {
        var box  = document.getElementById('tvinfo');
        var pInfo = TvInfo.getProductInfo();
        var codecs = TvInfo.getCodecs();
        var ua = TvInfo.getUA();

        // Kick off the async build query; we render placeholder rows first.
        TvInfo.getBuild(function (b) {
            var rows = [];
            function row(k, v) { rows.push('<div class="row"><div class="k">' + escapeHtml(k) + '</div><div class="v">' + escapeHtml(v || '—') + '</div></div>'); }
            row(I18n.t('tv.appVersion'),   TvInfo.getAppVersion() || '—');
            // The notices the licence asks an app to show (NOTICE, term 1).
            row(I18n.t('tv.licence'),      'GNU GPL version 3 or later, without warranty');
            row(I18n.t('tv.source'),       'github.com/PatrickSt1991/tessel-tizen-tv');
            row(I18n.t('tv.model'),        pInfo.realModel || b.model || '—');
            row(I18n.t('tv.marketingName'), pInfo.tvName    || b.buildDescription || '—');
            row(I18n.t('tv.firmware'),     pInfo.firmwareVersion || b.buildVersion || '—');
            row(I18n.t('tv.buildRelease'), b.buildReleaseDate || '—');
            row(I18n.t('tv.manufacturer'), b.manufacturer || '—');
            row('User-Agent',              ua);
            function codec(name, cls, label) {
                return '<div class="codec"><span class="name">' + escapeHtml(name) + '</span>' +
                       '<span class="status ' + cls + '">' + escapeHtml(label) + '</span></div>';
            }

            var codecHtml = '<h3>' + escapeHtml(I18n.t('tv.html5Codecs')) + '</h3><div class="codecs">';
            Object.keys(codecs).forEach(function (name) {
                var status = codecs[name];
                var cls = status === 'probably' ? 'ok' : status === 'maybe' ? 'maybe' : 'no';
                var label = status === 'probably' ? '✓ ' + I18n.t('tv.supported') :
                            status === 'maybe'    ? '? ' + I18n.t('tv.possibly') :
                                                    '✗ ' + I18n.t('tv.notSupported');
                codecHtml += codec(name, cls, label);
            });
            codecHtml += '</div>';

            codecHtml += '<h3>' + escapeHtml(I18n.t('tv.streaming')) + '</h3><div class="codecs">';
            codecHtml += codec('HLS / DASH', 'ok', '✓ ' + I18n.t('tv.supported'));
            codecHtml += codec('RTSP / RTMP', 'ok', '✓ ' + I18n.t('tv.supported'));
            codecHtml += codec(I18n.t('tv.usbFiles'), 'ok', '✓ ' + I18n.t('tv.viaHtml5'));
            codecHtml += codec(I18n.t('tv.mkv'), 'ok', '✓ ' + I18n.t('tv.viaAvplay'));
            codecHtml += codec(I18n.t('tv.dtsAudio'), 'no', '✗ ' + I18n.t('tv.cantDecode'));
            codecHtml += '</div>';

            box.innerHTML = rows.join('') + codecHtml;
        });
    }

    /* ── Picker (generic option list, used for settings choices) ──── */
    var pickerSetting = null;        // which setting we're editing
    /* The element that had the cursor when the picker opened, to put it
     * back on close.  Without this the cursor stayed on the picker's hidden
     * row: a hidden element has a zero rect at the top-left corner, so the
     * next Up or Down in Settings jumped to whatever lay nearest that
     * corner rather than the row below the one just changed (issue #149). */
    var pickerReturnTo = null;
    function openPicker(title, options, currentValue, onPick) {
        removePickerText();
        var had = document.querySelector('.focused');
        if (had && !had.closest('#picker')) pickerReturnTo = had;
        document.getElementById('picker-title').textContent = title;
        var ul = document.getElementById('picker-options');
        ul.innerHTML = '';
        options.forEach(function (opt) {
            var li = document.createElement('li');
            li.tabIndex = 0;
            li.textContent = opt.name;
            if (opt.code === currentValue) li.classList.add('active');
            li.addEventListener('click', function () {
                onPick(opt.code);
                closePicker();
            });
            ul.appendChild(li);
        });
        document.getElementById('picker').classList.remove('hidden');
        UI.refreshFocusables();
        var first = document.querySelector('#picker .active') ||
                    document.querySelector('#picker li, #picker button');
        if (first) UI.focusOn(first);
    }
    /* A picker with a text field over Save and Cancel: a new name.  The
     * field is the picker's own, so the cursor stays in it and Back closes
     * it like any picker. */
    function openTextPicker(title, value, onSave) {
        var input;
        openPicker(title, [
            { code: 'save',   name: I18n.t('fileOps.save') },
            { code: 'cancel', name: I18n.t('common.cancel') }
        ], null, function (code) {
            if (code === 'save') onSave(input.value);
        });
        input = document.createElement('input');
        input.type = 'text';
        input.id = 'picker-text';
        input.value = value || '';
        var ul = document.getElementById('picker-options');
        ul.parentNode.insertBefore(input, ul);
        UI.refreshFocusables();
        UI.focusOn(input);
    }
    function removePickerText() {
        var old = document.getElementById('picker-text');
        if (old) old.parentNode.removeChild(old);
    }
    function closePicker() {
        removePickerText();
        document.getElementById('picker').classList.add('hidden');
        pickerSetting = null;
        UI.refreshFocusables();
        var back = pickerReturnTo; pickerReturnTo = null;
        // Still on screen — the OSD may have faded, or the view changed.
        if (back && back.offsetParent !== null) UI.focusOn(back);
    }
    function openLangPicker(settingKey, title, options) {
        pickerSetting = settingKey;
        var cur = Settings.get(settingKey);
        openPicker(title, options, cur, function (val) {
            Settings.set(settingKey, val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', title, LanguageList.nameFor(val)));
        });
    }
    /* The app's own language.  Every language is listed by its own name, so
     * someone stuck in a language they can't read still finds theirs. */
    function uiLanguageName(code) {
        return code ? I18n.languageName(I18n.match(code))
                    : I18n.t('uiLang.followTv', I18n.languageName(I18n.tvLanguage()));
    }
    function openUiLangPicker() {
        pickerSetting = 'uiLanguage';
        var opts = [{ code: '', name: uiLanguageName('') }].concat(I18n.languages());
        openPicker(I18n.t('settings.uiLang'), opts, Settings.get('uiLanguage'), function (val) {
            if (val === Settings.get('uiLanguage')) return;
            I18n.setLanguage(val);
        });
    }
    function openRepeatPicker() {
        pickerSetting = 'repeatMode';
        var cur = Settings.get('repeatMode');
        openPicker(I18n.t('settings.repeatMode'), [
            { code: 'off', name: I18n.t('common.off') },
            { code: 'one', name: I18n.t('repeat.current') },
            { code: 'all', name: I18n.t('repeat.allOption') }
        ], cur, function (val) {
            Settings.set('repeatMode', val);
            refreshSettingsValues();
            updateNextPrevButtons();
            UI.toast(I18n.t('toast.repeat', repeatName(val)));
        });
    }
    /* Subtitle-appearance pickers — share the generic option list, then
     * re-apply the live style so changes show immediately on the overlay. */
    function openSubtitlePicker(settingKey, title, options) {
        pickerSetting = settingKey;
        var cur = Settings.get(settingKey);
        openPicker(title, options, cur, function (val) {
            Settings.set(settingKey, val);
            SubtitleStyle.apply();
            // An ASS track that is showing changes over at once (issue #241).
            if (settingKey === 'subtitleAss' && Player.refreshSubtitleRenderer) Player.refreshSubtitleRenderer();
            refreshSettingsValues();
            refreshStyleRows();
            UI.toast(I18n.t('toast.updated', title));
        });
    }
    /* Start screen (issue #149): Home, or one of its tiles opened at launch. */
    function openStartScreenPicker() {
        pickerSetting = 'startScreen';
        openPicker(I18n.t('settings.startScreen'), StartScreen.forList(), Settings.get('startScreen'), function (val) {
            Settings.set('startScreen', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.startScreen'), StartScreen.nameFor(val)));
        });
    }
    /* Playback-speed picker (issue #28 part 3).  Six rates from 0.5× to 2×,
     * applied via Player.setSpeed() which targets AVPlay's setSpeed on the
     * TV and HTMLVideoElement.playbackRate as the fallback.  Speed is
     * deliberately session-only — every Player.open() resets to 1× so a
     * binge-watch session doesn't accidentally play episode 2 at 1.5×
     * because episode 1 was. */
    function openSpeedPicker() {
        var cur = String(Player.getSpeed ? Player.getSpeed() : 1);
        openPicker(I18n.t('player.speed'), [
            { code: '0.5',  name: '0.5×' },
            { code: '0.75', name: '0.75×' },
            { code: '1',    name: I18n.t('speed.normalOption') },
            { code: '1.25', name: '1.25×' },
            { code: '1.5',  name: '1.5×' },
            { code: '2',    name: '2×' }
        ], cur, function (val) {
            if (!Player.setSpeed(parseFloat(val))) {
                UI.toast(I18n.t('speed.unsupported'));
                return;
            }
            updateSpeedButton();
            var msg = I18n.t('toast.speed', val === '1' ? I18n.t('speed.normal') : val + '×');
            /* What AVPlay does with the sound at another speed differs by
             * TV: some go silent (issue #49), others keep it and it only
             * sounds wrong (issue #226).  The app cannot tell which, so it
             * says once, here, that either may happen. */
            if (Player.speedAffectsSound && Player.speedAffectsSound())
                msg += ' \u00b7 ' + I18n.t('speed.soundNote');
            UI.toast(msg);
        });
    }
    function updateSpeedButton() {
        var btn = document.getElementById('btn-speed');
        if (!btn) return;
        var s = Player.getSpeed ? Player.getSpeed() : 1;
        // Compact label: "1×" / "1.5×" — no trailing zeros so "1.5×" not "1.50×".
        var label = (s === Math.floor(s) ? s : (Math.round(s * 100) / 100)) + '×';
        (btn.querySelector('.ctrl-value') || btn).textContent = label;
    }
    /* Video aspect (user request: "remove the black bars").  Unlike playback
     * speed this IS persisted — someone who wants a filled screen wants it
     * for every file, not just the one that's open.  Applying it mid-playback
     * is safe on both backends, so the OSD button and the settings row share
     * this one picker. */
    function openAspectPicker() {
        var cur = Settings.get('aspectMode');
        openPicker(I18n.t('settings.aspect'), AspectRatio.forList(), cur, function (val) {
            Settings.set('aspectMode', val);
            Player.applyAspect();
            updateAspectButton();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.aspect', AspectRatio.nameFor(val)) + aspectToastNote());
        });
    }

    /* Fit / Fill / Wide all come out identical on a file whose frame already
     * matches the panel — the usual case, since most rips are 16:9 on a 16:9
     * TV — and any black bars on such a file are inside the picture, where
     * nothing AVPlay can do will reach them (settings.js says why).  Telling
     * the user that beats letting them cycle every mode looking for the one
     * that isn't broken. */
    function aspectToastNote() {
        if (typeof Player.describeAspect !== 'function') return '';
        var d;
        try { d = Player.describeAspect(); } catch (e) { return ''; }
        if (!d || !d.noop) return '';
        return ' — ' + I18n.t('aspect.noop');
    }
    function updateAspectButton() {
        var btn = document.getElementById('btn-aspect');
        if (!btn) return;
        var mode = Settings.get('aspectMode');
        (btn.querySelector('.ctrl-value') || btn).textContent = AspectRatio.shortFor(mode);
        // Highlight whenever the picture is NOT in the default fit mode, so
        // a cropped/stretched picture is never a mystery.
        btn.classList.toggle('aspect-on', AspectRatio.isKnown(mode) && mode !== 'fit');
    }
    function browseFilterName(code) {
        return I18n.t(code === 'media' ? 'browseFilter.media' : 'browseFilter.all');
    }
    function openBrowseFilterPicker() {
        pickerSetting = 'browseFilter';
        openPicker(I18n.t('settings.browseFilter'), [
            { code: 'all',   name: I18n.t('browseFilter.all') },
            { code: 'media', name: I18n.t('browseFilter.media') }
        ], Settings.get('browseFilter'), function (val) {
            Settings.set('browseFilter', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.browseFilter'), browseFilterName(val)));
        });
    }
    /* Dot-named files and folders in the USB, SMB and WebDAV lists (issue #147). */
    function openShowHiddenPicker() {
        pickerSetting = 'showHidden';
        var cur = Settings.get('showHidden') ? 'on' : 'off';
        openPicker(I18n.t('settings.showHidden'), [
            { code: 'off', name: I18n.t('hidden.offOption') },
            { code: 'on',  name: I18n.t('hidden.onOption') }
        ], cur, function (val) {
            Settings.set('showHidden', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.showHidden'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* Rename and delete on shares, from OK held on a row: off until asked
     * for, as in Kodi, so nothing on a share can go by a slip of the thumb. */
    function openFileOpsPicker() {
        pickerSetting = 'fileOps';
        var cur = Settings.get('fileOps') ? 'on' : 'off';
        openPicker(I18n.t('settings.fileOps'), [
            { code: 'off', name: I18n.t('fileOps.offOption') },
            { code: 'on',  name: I18n.t('fileOps.onOption') }
        ], cur, function (val) {
            Settings.set('fileOps', val === 'on');
            // The service refuses rename and delete while this is off.
            if (typeof SMB !== 'undefined' && SMB.setFileOps) SMB.setFileOps(val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.fileOps'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* A subtitle file next to the video against the video's own subtitles:
     * by language alone, or the file first, with a file that names no
     * language taken as the preferred one. */
    function subtitleFilesName(code) {
        return I18n.t(code === 'first' ? 'subFiles.first' : 'subFiles.lang');
    }
    function openSubtitleFilesPicker() {
        pickerSetting = 'subtitleFiles';
        openPicker(I18n.t('settings.subtitleFiles'), [
            { code: 'lang',  name: I18n.t('subFiles.langOption') },
            { code: 'first', name: I18n.t('subFiles.firstOption') }
        ], Settings.get('subtitleFiles') === 'first' ? 'first' : 'lang', function (val) {
            Settings.set('subtitleFiles', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.subtitleFiles'), subtitleFilesName(val)));
        });
    }
    /* The line under the player's buttons that names the keys (issue #219). */
    function applyKeyHints() {
        document.getElementById('osd-keys').classList.toggle('hidden', Settings.get('keyHints') === false);
    }
    function openSubAssHoldPicker() {
        pickerSetting = 'subtitleAssHold';
        var cur = Settings.get('subtitleAssHold') ? 'on' : 'off';
        openPicker(I18n.t('settings.subAssHold'), [
            { code: 'on',  name: I18n.t('common.on') },
            { code: 'off', name: I18n.t('common.off') }
        ], cur, function (val) {
            Settings.set('subtitleAssHold', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.subAssHold'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    function openSkipChaptersPicker() {
        pickerSetting = 'skipChapters';
        var cur = Settings.get('skipChapters') ? 'on' : 'off';
        openPicker(I18n.t('settings.skipChapters'), [
            { code: 'on',  name: I18n.t('common.on') },
            { code: 'off', name: I18n.t('common.off') }
        ], cur, function (val) {
            Settings.set('skipChapters', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.skipChapters'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    function openKeyHintsPicker() {
        pickerSetting = 'keyHints';
        var cur = Settings.get('keyHints') ? 'on' : 'off';
        openPicker(I18n.t('settings.keyHints'), [
            { code: 'on',  name: I18n.t('common.on') },
            { code: 'off', name: I18n.t('common.off') }
        ], cur, function (val) {
            Settings.set('keyHints', val === 'on');
            applyKeyHints();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.keyHints'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* The Play all / Shuffle all rows on top of a folder (issue #174). */
    function openFolderPlayPicker() {
        pickerSetting = 'folderPlayRows';
        var cur = Settings.get('folderPlayRows') ? 'on' : 'off';
        openPicker(I18n.t('settings.folderPlayRows'), [
            { code: 'on',  name: I18n.t('common.on') },
            { code: 'off', name: I18n.t('common.off') }
        ], cur, function (val) {
            Settings.set('folderPlayRows', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.folderPlayRows'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* The viewer's TMDB API key (issue #237): tried when it is saved, so a
     * typing mistake shows here and not as folders without posters. */
    function tmdbKeyState() {
        var el = document.getElementById('tmdb-state');
        if (!el) return;
        el.textContent = I18n.t(!Settings.get('tmdbKey') ? 'tmdb.notSet'
            : Tmdb.keyRefused && Tmdb.keyRefused() ? 'tmdb.setRefused' : 'tmdb.set');
    }
    /* Save a TMDB key and try it; done() once the last word on it is on
     * screen.  A key of the wrong shape is not saved: one with a hyphen
     * in it was kept and shown as "Set", and no film got its details
     * (issue #226).  It stays in the field to be put right. */
    function saveTmdbKey(k, done) {
        done = done || function () {};
        var input = document.getElementById('tmdb-key');
        k = String(k || '').replace(/\s+/g, '');
        if (input) input.value = k;
        if (k && !Tmdb.plausibleKey(k)) { UI.toast(I18n.t('tmdb.badShape')); done(); return; }
        Settings.set('tmdbKey', k);
        Tmdb.keyChanged();
        tmdbKeyState();
        if (!k) { UI.toast(I18n.t('tmdb.removed')); done(); return; }
        if (!NetworkAccess.allows('https://api.themoviedb.org/')) { UI.toast(I18n.t('tmdb.blocked')); done(); return; }
        UI.toast(I18n.t('tmdb.testing'));
        Tmdb.test(k, function (err) {
            if (!err)                    UI.toast(I18n.t(Settings.get('showMeta') ? 'tmdb.works' : 'tmdb.worksMetaOff'));
            else if (err.status === 401) UI.toast(I18n.t('tmdb.refused'));
            else                         UI.toast(I18n.t('tmdb.unreachable', err.message || String(err)));
            tmdbKeyState();
            done();
        });
    }
    function wireTmdbKey() {
        var input = document.getElementById('tmdb-key'), save = document.getElementById('tmdb-save');
        if (!input || !save) return;
        input.value = Settings.get('tmdbKey') || '';
        tmdbKeyState();
        save.addEventListener('click', function () { saveTmdbKey(input.value); });
    }
    /* The viewer's OpenSubtitles.com API key, the same way. */
    function osubKeyState() {
        var el = document.getElementById('osub-state');
        if (el) el.textContent = I18n.t(Settings.get('openSubtitlesKey') ? 'tmdb.set' : 'tmdb.notSet');
    }
    function saveOsubKey(k) {
        var input = document.getElementById('osub-key');
        k = String(k || '').replace(/\s+/g, '');
        if (input) input.value = k;
        Settings.set('openSubtitlesKey', k);
        osubKeyState();
        if (!k) { UI.toast(I18n.t('osub.removed')); return; }
        if (!OnlineSubs.enabled()) { UI.toast(I18n.t('osub.blocked')); return; }
        UI.toast(I18n.t('osub.testing'));
        OnlineSubs.test(k, function (err) { UI.toast(err ? osubError(err) : I18n.t('osub.works')); });
    }
    function wireOsubKey() {
        var input = document.getElementById('osub-key'), save = document.getElementById('osub-save');
        if (!input || !save) return;
        input.value = Settings.get('openSubtitlesKey') || '';
        osubKeyState();
        save.addEventListener('click', function () { saveOsubKey(input.value); });
    }

    /* Both keys typed on a phone or PC (issue #226): 32 characters with
     * the remote are tedious, and one wrong character is a key that does
     * not work.  The row opens a block under itself with the address of a
     * page the background service serves on the home network, as a QR
     * code too, and a code (js/key-entry.js).  The block is the whole of
     * it: the page is there while the block is, and closes with it. */
    var KEYS_POLL_MS = 2000, KEYS_NEXT_TOAST_MS = 2500;
    var keysBlock = null, keysTimer = null;
    function closeKeysFromPhone() {
        clearInterval(keysTimer); keysTimer = null;
        if (!keysBlock) return;
        keysBlock.classList.add('hidden');
        keysBlock.innerHTML = '';
        keysBlock = null;
        // A key sent in the last moment is still taken: the page said "Sent".
        KeyEntry.poll(function (e, r) {
            KeyEntry.close();
            if (!e && r && r.keys) takeKeysFromPhone(r.keys);
        });
    }
    function keysMessage(block, text) {
        block.innerHTML = '<div class="support-text"><div class="cast-hint">' + escapeHtml(text) + '</div></div>';
    }
    function keysPageTexts() {
        return {
            title:  I18n.t('keys.page.title'),
            intro:  I18n.t('keys.page.intro'),
            code:   I18n.t('keys.page.code'),
            tmdb:   I18n.t('keys.page.tmdb'),
            osub:   I18n.t('keys.page.osub'),
            send:   I18n.t('keys.page.send'),
            sent:   I18n.t('keys.page.sent'),
            wrong:  I18n.t('keys.page.wrong'),
            empty:  I18n.t('keys.page.empty'),
            closed: I18n.t('keys.page.closed')
        };
    }
    function drawKeysBlock(block, info) {
        var qr = '';
        try {
            if (typeof qrcode !== 'undefined') {
                var q = qrcode(0, 'M');
                q.addData(KeyEntry.withCode(info.url, info.code));
                q.make();
                qr = '<div class="support-qr keys-qr"><img alt="' + escapeHtml(I18n.t('keys.qrAlt')) + '" ' +
                     'style="width:100%;height:100%;image-rendering:pixelated" src="' + q.createDataURL(8, 8) + '"></div>';
            }
        } catch (e) { if (typeof Debug !== 'undefined') Debug.error('keys-qr: ' + e); }
        function emph(t) { return '<span class="pair-emph">' + escapeHtml(t) + '</span>'; }
        // The address and the code are put in after the escaping, as marked text.
        var goTo = escapeHtml(I18n.t('keys.orGoTo', '\u0001', '\u0002'))
            .replace('\u0001', emph(info.url)).replace('\u0002', emph(info.code));
        block.innerHTML = qr +
            '<div class="support-text"><div class="support-headline">' + escapeHtml(I18n.t('keys.headline')) + '</div>' +
            '<div class="cast-hint"><span>' + escapeHtml(I18n.t('keys.scan')) + '</span><br><span>' + goTo + '</span><br>' +
            '<span>' + escapeHtml(I18n.t('keys.waiting')) + '</span></div></div>';
    }
    /* What came from the page.  One key after the other, so what is said
     * about the first is read before the second is tried. */
    function takeKeysFromPhone(keys) {
        var tmdb = String(keys.tmdb || ''), osub = String(keys.osub || '');
        if (typeof Debug !== 'undefined') Debug.net('[keys] received from the page:' + (tmdb ? ' TMDB' : '') + (osub ? ' OpenSubtitles' : ''));
        if (!tmdb) { if (osub) saveOsubKey(osub); return; }
        saveTmdbKey(tmdb, function () {
            if (osub) setTimeout(function () { saveOsubKey(osub); }, KEYS_NEXT_TOAST_MS);
        });
    }
    function openKeysFromPhone(block) {
        closeKeysFromPhone();
        keysBlock = block;
        block.classList.remove('hidden');
        keysMessage(block, I18n.t('keys.starting'));
        KeyEntry.open(keysPageTexts(), function (err, info) {
            if (keysBlock !== block) {
                // Closed while the service was starting: the page it has
                // put up since is taken down again.
                if (!err && !keysBlock) KeyEntry.close();
                return;
            }
            if (err) {
                if (typeof Debug !== 'undefined') Debug.error('keys page: ' + (err.message || err));
                keysMessage(block, I18n.t('keys.failed', err.message || String(err)));
                return;
            }
            drawKeysBlock(block, info);
            // Drawn under its row, and into view with it (issue #226).
            var row = block.previousElementSibling;
            if (row && row.classList.contains('focused')) UI.focusOn(row);
            clearInterval(keysTimer);
            keysTimer = setInterval(function () {
                // Its group folded or Settings left: the page goes with it.
                if (keysBlock !== block || block.offsetParent === null) { if (keysBlock === block) closeKeysFromPhone(); return; }
                KeyEntry.poll(function (e, r) {
                    if (e || keysBlock !== block || !keysTimer) return;     // a poll that failed is asked again
                    if (r.keys) { takeKeysFromPhone(r.keys); closeKeysFromPhone(); return; }
                    if (r.open) return;
                    clearInterval(keysTimer); keysTimer = null;
                    keysMessage(block, I18n.t(r.ended === 'wrong' ? 'keys.endedWrong' : 'keys.endedTime'));
                });
            }, KEYS_POLL_MS);
        });
    }
    function wireKeysFromPhone() {
        if (typeof KeyEntry === 'undefined') return;
        ['tmdb-phone', 'osub-phone'].forEach(function (id) {
            var row = document.getElementById(id), block = document.getElementById(id + '-block');
            if (!row || !block) return;
            // The row again closes it.
            row.addEventListener('click', function () {
                if (keysBlock === block) closeKeysFromPhone(); else openKeysFromPhone(block);
            });
        });
    }
    /* Which picture a film on a media server gets (issue #226). */
    function serverPicturesName(code) {
        return I18n.t(code === 'tmdb' ? 'serverPictures.tmdb' : 'serverPictures.server');
    }
    function openServerPicturesPicker() {
        pickerSetting = 'serverPictures';
        openPicker(I18n.t('settings.serverPictures'), [
            { code: 'server', name: I18n.t('serverPictures.serverOption') },
            { code: 'tmdb',   name: I18n.t('serverPictures.tmdbOption') }
        ], Settings.get('serverPictures') === 'tmdb' ? 'tmdb' : 'server', function (val) {
            Settings.set('serverPictures', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.serverPictures'), serverPicturesName(val)));
        });
    }
    /* Where titles may go to TMDB (issue #293): everywhere, or only in the
     * folders chosen with OK held on them in a list. */
    function tmdbScopeName(code) {
        return I18n.t(code === 'chosen' ? 'tmdbScope.chosen' : 'tmdbScope.all');
    }
    function tmdbFoldersCount() {
        var n = Tmdb.chosenFolders().length;
        return n === 0 ? I18n.t('tmdbScope.none') : n === 1 ? I18n.t('tmdbScope.one') : I18n.t('tmdbScope.many', n);
    }
    function openTmdbScopePicker() {
        pickerSetting = 'tmdbScope';
        var was = Settings.get('tmdbScope') === 'chosen' ? 'chosen' : 'all';
        openPicker(I18n.t('settings.tmdbScope'), [
            { code: 'all',    name: I18n.t('tmdbScope.allOption') },
            { code: 'chosen', name: I18n.t('tmdbScope.chosenOption') }
        ], was, function (val) {
            Settings.set('tmdbScope', val);
            // What TMDB answered before is not kept for folders that are
            // no longer looked up.  It does not say where a film lay, so
            // all of it goes; the chosen folders are asked again.
            if (val === 'chosen' && was !== 'chosen') Tmdb.forget();
            refreshSettingsValues();
            UI.toast(val === 'chosen' && !Tmdb.chosenFolders().length
                ? I18n.t('tmdbScope.howTo')
                : I18n.t('toast.setTo', I18n.t('settings.tmdbScope'), tmdbScopeName(val)));
        });
    }
    /* The chosen folders; picking one takes it off the list. */
    function openTmdbFoldersPicker() {
        var list = Tmdb.chosenFolders();
        pickerSetting = 'tmdbFolders';
        var options = list.map(function (f, i) { return { code: 'del' + i, name: I18n.t('tmdbScope.remove', f.n || f.w) }; });
        // What can be added here, whole: every server that is known, and
        // the drives.  A single folder is chosen where it is listed.
        var whole = tmdbWholePlaces().filter(function (p) { return !Tmdb.chosenAbove(p.w); });
        whole.forEach(function (p, i) { options.push({ code: 'add' + i, name: I18n.t('tmdbScope.add', p.n) }); });
        // A single folder: off to the lists, where OK held on it chooses it.
        options.push({ code: 'drive',  name: I18n.t('tmdbScope.addOnDrive') });
        options.push({ code: 'server', name: I18n.t('tmdbScope.addOnServer') });
        options.push({ code: 'close', name: I18n.t('common.cancel') });
        openPicker(I18n.t('settings.tmdbFolders'), options, 'close', function (val) {
            var f = /^del\d+$/.test(val) ? list[parseInt(val.slice(3), 10)] : null;
            var p = /^add\d+$/.test(val) ? whole[parseInt(val.slice(3), 10)] : null;
            if (f) {
                Tmdb.unchoose(f.w);
                UI.toast(I18n.t('tmdbScope.removed', f.n || f.w));
            } else if (p) {
                if (Tmdb.choose(p.w, p.n)) UI.toast(I18n.t('tmdbScope.added', p.n));
            } else if (val === 'drive' || val === 'server') {
                // Once the picker has closed: it puts the cursor back first.
                setTimeout(function () { browseToChoose(val); }, 0);
                return;
            } else if (!list.length) {
                UI.toast(I18n.t('tmdbScope.howTo'));
            }
            refreshSettingsValues();
        });
    }
    /* From Settings to the drives or the servers, to choose a folder there:
     * until Home or Settings is back, OK held on a folder offers it for
     * TMDB, also with "All folders" set. */
    var tmdbChoosing = false;
    function browseToChoose(what) {
        function go() {
            tmdbChoosing = true;
            if (what === 'drive') openBrowserAtRoot(); else Servers.openBrowser();
            UI.toast(I18n.t('tmdbScope.browseHint'));
        }
        if (what === 'server' && !NetworkAccess.checkFeature(I18n.t('home.servers'), go)) return;
        go();
    }
    /* [{ w, n }]: the drives as one, and each server of the Servers list. */
    function tmdbWholePlaces() {
        // A drive is mounted under another name the next time: all of them.
        var out = [{ w: Tmdb.where('usb', '', ''), n: I18n.t('tmdbScope.usbAll') }];
        var servers = typeof Servers !== 'undefined' && Servers.all ? Servers.all() : [];
        servers.forEach(function (s) {
            var w = s.kind === 'smb' || s.kind === 'webdav' ? Tmdb.where(s.kind, s.id, '')
                  : s.kind === 'dlna' && s.server ? Tmdb.where('dlna', String(s.server.id || s.server.control || ''), '')
                  : s.kind === 'pinned' && s.fav && s.fav.srv ? Tmdb.where('dlna', s.fav.srv, '') : '';
            if (w && s.name) out.push({ w: w, n: s.name });
        });
        return out;
    }
    /* OK held on a folder row, with "Only chosen folders": what the menu
     * offers for it, or null when TMDB is not in use at all. */
    function lookupChoice(li) {
        if (!li || !li.dataset.lookup || typeof Tmdb === 'undefined' || !Tmdb.chosenOnly) return null;
        // …or in any list reached from Settings → Folders looked up at
        // TMDB → Add a folder, whatever the setting is just now.
        if (!tmdbChoosing && !(Tmdb.chosenOnly() && Tmdb.enabled())) return null;
        // A folder on a media server has several names, its own first.
        var all = li.dataset.lookup, w = all.split('\n')[0], above = Tmdb.chosenAbove(all), fav = null;
        try { fav = JSON.parse(li.dataset.fav || 'null'); } catch (e) {}
        var name = li.dataset.lookupName || (fav ? favoriteWhere(fav) : '') || w;
        if (above && above.w === w) return { code: 'tmdb-off', name: I18n.t('tmdbScope.menuOff'), w: w, label: above.n || name };
        if (above) return { code: 'tmdb-in', name: I18n.t('tmdbScope.menuInside', above.n || above.w), w: w, label: name };
        return { code: 'tmdb-on', name: I18n.t('tmdbScope.menuOn'), w: w, label: name };
    }
    function takeLookupChoice(c) {
        if (c.code === 'tmdb-on') {
            if (Tmdb.choose(c.w, c.label)) UI.toast(I18n.t('tmdbScope.added', c.label));
        } else if (c.code === 'tmdb-off') {
            if (Tmdb.unchoose(c.w)) UI.toast(I18n.t('tmdbScope.removed', c.label));
        }
    }
    function openSaveSubsPicker() {
        pickerSetting = 'saveSubtitles';
        openPicker(I18n.t('settings.saveSubs'), [
            { code: 'on',  name: I18n.t('common.on') },
            { code: 'off', name: I18n.t('common.off') }
        ], Settings.get('saveSubtitles') ? 'on' : 'off', function (val) {
            Settings.set('saveSubtitles', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.saveSubs'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* Pictures and details from the files next to a video (issue #203). */
    function openShowMetaPicker() {
        pickerSetting = 'showMeta';
        var cur = Settings.get('showMeta') ? 'on' : 'off';
        openPicker(I18n.t('settings.showMeta'), [
            { code: 'off', name: I18n.t('meta.offOption') },
            { code: 'on',  name: I18n.t('meta.onOption') }
        ], cur, function (val) {
            Settings.set('showMeta', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.showMeta'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* Where the cursor sits while a long list scrolls (issue #200). */
    /* The clock on the home screen and in the player: 24 or 12 hours, or
     * what the app's language is used to (issue #226). */
    function timeFormatName(code) {
        return I18n.t(code === '24' ? 'timeFormat.h24' : code === '12' ? 'timeFormat.h12' : 'timeFormat.auto');
    }
    function openTimeFormatPicker() {
        pickerSetting = 'timeFormat';
        openPicker(I18n.t('settings.timeFormat'), [
            { code: 'auto', name: I18n.t('timeFormat.auto') },
            { code: '24',   name: I18n.t('timeFormat.h24') },
            { code: '12',   name: I18n.t('timeFormat.h12') }
        ], Settings.get('timeFormat'), function (val) {
            Settings.set('timeFormat', val);
            Clock.redraw();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.timeFormat'), timeFormatName(val)));
        });
    }
    function listScrollName(code) {
        return I18n.t(code === 'edge' ? 'listScroll.edge' : 'listScroll.middle');
    }
    function openListScrollPicker() {
        pickerSetting = 'listScroll';
        openPicker(I18n.t('settings.listScroll'), [
            { code: 'middle', name: I18n.t('listScroll.middle') },
            { code: 'edge',   name: I18n.t('listScroll.edge') }
        ], Settings.get('listScroll'), function (val) {
            Settings.set('listScroll', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.listScroll'), listScrollName(val)));
        });
    }
    /* The Ko-fi block at the top of Settings; someone who already donated
     * can switch it off. */
    function openShowSupportPicker() {
        pickerSetting = 'showSupport';
        var cur = Settings.get('showSupport') ? 'on' : 'off';
        openPicker(I18n.t('settings.showSupport'), [
            { code: 'off', name: I18n.t('common.off') },
            { code: 'on',  name: I18n.t('common.on') }
        ], cur, function (val) {
            Settings.set('showSupport', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.showSupport'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* How long each picture stays in a slideshow (issue #126). */
    var SLIDESHOW_SECONDS = [3, 5, 10, 15, 30, 60];
    function slideshowName(sec) { return I18n.t('slideshow.seconds', sec); }
    function openSlideshowPicker() {
        pickerSetting = 'slideshowSeconds';
        openPicker(I18n.t('settings.slideshow'), SLIDESHOW_SECONDS.map(function (s) {
            return { code: s, name: slideshowName(s) };
        }), Settings.get('slideshowSeconds'), function (val) {
            Settings.set('slideshowSeconds', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.slideshow'), slideshowName(val)));
        });
    }
    /* How far AVPlay reads a network file ahead (issue #226); 0 leaves it
     * to the TV.  Player.avOpen applies it to the next file opened. */
    var NETWORK_BUFFER_SECONDS = [0, 5, 10, 20, 30];
    function networkBufferName(sec) { return sec > 0 ? I18n.t('slideshow.seconds', sec) : I18n.t('networkBuffer.auto'); }
    function openNetworkBufferPicker() {
        pickerSetting = 'networkBuffer';
        openPicker(I18n.t('settings.networkBuffer'), NETWORK_BUFFER_SECONDS.map(function (s) {
            return { code: s, name: networkBufferName(s) };
        }), Settings.get('networkBuffer') || 0, function (val) {
            Settings.set('networkBuffer', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.networkBuffer'), networkBufferName(val)));
        });
    }
    function openAutoPlayPicker() {
        pickerSetting = 'autoPlay';
        var cur = Settings.get('autoPlay') ? 'on' : 'off';
        openPicker(I18n.t('settings.autoPlay'), [
            { code: 'off', name: I18n.t('common.off') },
            { code: 'on',  name: I18n.t('autoPlay.on') }
        ], cur, function (val) {
            Settings.set('autoPlay', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.autoPlay', I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    var RESUME_MODES = [
        { code: 'ask',    name: I18n.t('resume.askOption') },
        { code: 'always', name: I18n.t('resume.alwaysOption') },
        { code: 'never',  name: I18n.t('resume.neverOption') }
    ];
    function resumeModeName(code) {
        return I18n.t(code === 'always' ? 'resume.always' : code === 'never' ? 'resume.never' : 'resume.ask');
    }
    function openResumeModePicker() {
        pickerSetting = 'resumeMode';
        openPicker(I18n.t('settings.resume'), RESUME_MODES, Settings.get('resumeMode'), function (val) {
            Settings.set('resumeMode', val);
            refreshSettingsValues();
            UI.toast(I18n.t('toast.resume', resumeModeName(val)));
        });
    }
    /* Watched marks and resume positions kept on the SMB share too, for
     * other TVs (js/watch-sync.js, issue #217). */
    function openSharedHistoryPicker() {
        pickerSetting = 'sharedHistory';
        openPicker(I18n.t('settings.sharedHistory'), [
            { code: 'off', name: I18n.t('sharedHistory.offOption') },
            { code: 'on',  name: I18n.t('sharedHistory.onOption') }
        ], Settings.get('sharedHistory') ? 'on' : 'off', function (val) {
            Settings.set('sharedHistory', val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.sharedHistory'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* ── Recently Played on/off + clear (issue #142) ───────────────── */
    function openRecentPicker() {
        pickerSetting = 'recentHistory';
        var cur = Settings.get('recentHistory') ? 'on' : 'off';
        openPicker(I18n.t('home.recent'), [
            { code: 'on',  name: I18n.t('recent.onOption') },
            { code: 'off', name: I18n.t('recent.offOption') }
        ], cur, function (val) {
            Settings.set('recentHistory', val === 'on');
            applyHomeTiles();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('home.recent'), I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    /* ── Network access (js/network-access.js) ───────────────────── */
    var NET_LEVELS = [
        { code: 'all',  nameKey: 'net.all',  optionKey: 'net.allOption' },
        { code: 'own',  nameKey: 'net.own',  optionKey: 'net.ownOption' },
        { code: 'none', nameKey: 'net.none', optionKey: 'net.noneOption' }
    ];
    function networkLevelName(lvl) {
        for (var i = 0; i < NET_LEVELS.length; i++) if (NET_LEVELS[i].code === lvl) return I18n.t(NET_LEVELS[i].nameKey);
        return lvl;
    }
    function openNetworkPicker() {
        pickerSetting = 'networkAccess';
        openPicker(I18n.t('settings.network'), NET_LEVELS.map(function (l) {
            return { code: l.code, name: I18n.t(l.optionKey) };
        }), NetworkAccess.level(), function (val) {
            Settings.set('networkAccess', val);
            applyHomeTiles();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.network'), networkLevelName(val)));
        });
    }
    /* Show the dialog for a blocked action: keep the current level, or raise
     * it to the level the action needs and retry. */
    NetworkAccess.setPrompt(function (what, needed, retry) {
        openPicker(I18n.t('net.needs', what), [
            { code: 'keep',  name: I18n.t('net.keep') },
            { code: 'allow', name: I18n.t(needed === 'all' ? 'net.allowAll' : 'net.allowOwn') }
        ], 'keep', function (val) {
            if (val !== 'allow') return;
            Settings.set('networkAccess', needed);
            applyHomeTiles();
            refreshSettingsValues();
            UI.toast(I18n.t('toast.setTo', I18n.t('settings.network'), networkLevelName(needed)));
            if (retry) retry();
        });
    });
    function confirmRecentClear() {
        if (!getRecent().length) { UI.toast(I18n.t('recent.none')); return; }
        openPicker(I18n.t('recent.clearConfirm'), [
            { code: 'clear', name: I18n.t('recent.clear') },
            { code: 'keep',  name: I18n.t('common.cancel') }
        ], 'keep', function (code) {
            if (code !== 'clear') return;
            clearRecent();
            UI.toast(I18n.t('recent.cleared'));
        });
    }

    /* ── Repeat toggle from the OSD ───────────────────────────────── */
    /* Off → all → one → off, like a music player's repeat button. */
    function toggleRepeat() {
        var cur = Settings.get('repeatMode');
        var next = cur === 'off' ? 'all' : cur === 'all' ? 'one' : 'off';
        Settings.set('repeatMode', next);
        updateRepeatButton();
        updateNextPrevButtons();
        UI.toast(I18n.t('toast.repeat', repeatName(next)));
    }
    function repeatName(code) {
        return I18n.t(code === 'one' ? 'repeat.one' : code === 'all' ? 'repeat.all' : 'common.off');
    }
    /* All / One / Off, as the More menu and the mark under the title
     * write it: beside the word Repeat, "Repeat all" says it twice. */
    function repeatShort(code) {
        return I18n.t(code === 'one' ? 'repeat.shortOne' : code === 'all' ? 'repeat.shortAll' : 'common.off');
    }
    /* Repeat has no button of its own any more (issue #226): its row in
     * the More menu says what it is set to, and while it is on a mark in
     * the line under the title does. */
    function updateRepeatButton() {
        var mark = document.getElementById('osd-repeat'), value = document.getElementById('more-repeat-value');
        if (!mark || !value) return;
        var mode = Settings.get('repeatMode'), on = mode === 'one' || mode === 'all';
        value.textContent = repeatShort(on ? mode : 'off');
        mark.innerHTML = on ? Icons.svg('repeat') + escapeHtml(repeatShort(mode)) : '';
        mark.classList.toggle('hidden', !on);
    }

    /* ── More (issue #226) ────────────────────────────────────────────
     * Repeat, shuffle and the file info, in a small panel above the More
     * button.  OK on a row changes it and the panel stays; RETURN closes
     * it (closeTrackMenu, as for the other two panels of the player). */
    function openMoreMenu() {
        var menu = document.getElementById('more-menu');
        if (!menu.classList.contains('hidden')) { closeTrackMenu(); return; }
        closeTrackMenu();
        rememberMenuOpener();
        updateRepeatButton();
        updateShuffleButton();
        menu.classList.remove('hidden');
        UI.refreshFocusables();
        UI.focusOn(menu.querySelector('.more-row'));
    }

    /* ── Shuffle (issue #43) ──────────────────────────────────────────
     * Randomize playlist order for folder + recent playback.  Toggling
     * during playback re-shuffles the live playlist in place, keeping the
     * currently-playing item at index 0 so the current file isn't yanked
     * mid-play; turning it back off would ideally restore the alphabetical
     * order, but the app doesn't retain the pre-shuffle list — restoring
     * alphabetical requires re-entering the folder, which is a fair trade
     * for keeping the state minimal. */
    function openShufflePicker() {
        pickerSetting = 'shuffle';
        var cur = Settings.get('shuffle') ? 'on' : 'off';
        openPicker(I18n.t('settings.shuffle'), [
            { code: 'off', name: I18n.t('shuffle.offOption') },
            { code: 'on',  name: I18n.t('shuffle.onOption') }
        ], cur, function (val) {
            applyShuffle(val === 'on');
            refreshSettingsValues();
            UI.toast(I18n.t('toast.shuffle', I18n.t(val === 'on' ? 'common.on' : 'common.off')));
        });
    }
    function toggleShuffle() {
        var next = !Settings.get('shuffle');
        applyShuffle(next);
        UI.toast(I18n.t('toast.shuffle', I18n.t(next ? 'common.on' : 'common.off')));
    }
    function applyShuffle(on) {
        Settings.set('shuffle', !!on);
        updateShuffleButton();
        // If a playlist is live and shuffle just turned on, reshuffle
        // the remaining items around the currently-playing one.
        if (on && state.playlist.length > 1 && state.playlistIndex >= 0) {
            state.playlist = shufflePlaylist(state.playlist, state.playlistIndex);
            state.playlistIndex = 0;
            updateNextPrevButtons();
            updateOsdCount();
        }
    }
    function updateShuffleButton() {
        var mark = document.getElementById('osd-shuffle'), value = document.getElementById('more-shuffle-value');
        if (!mark || !value) return;
        var on = !!Settings.get('shuffle');
        value.textContent = I18n.t(on ? 'common.on' : 'common.off');
        mark.innerHTML = on ? Icons.svg('shuffle') : '';
        mark.classList.toggle('hidden', !on);
    }

    /* ── Track menu ───────────────────────────────────────────────── */
    /* "Audio" / "Subtitle (23)" — the count is what tells a user with a
     * 20-track rip that the list they're looking at is complete and simply
     * scrolls, rather than truncated. */
    function setTrackSectionTitle(id, label, count) {
        var h = document.getElementById(id);
        if (h) h.textContent = count > 1 ? (label + ' (' + count + ')') : label;
    }
    /* Re-rendering while a track is being read out of the container must not
     * throw the cursor back to the active row — the user may be part way
     * down a 40-item list, and the progress label updates every few
     * seconds. */
    function focusedTrackRow() {
        var el = document.querySelector('#track-menu li.focused');
        var ul = el && el.parentNode;
        if (!ul || (ul.id !== 'audio-tracks' && ul.id !== 'subtitle-tracks' && ul.id !== 'subtitle-style')) return null;
        return { list: ul.id, index: [].indexOf.call(ul.children, el) };
    }
    function restoreTrackRowFocus(mark) {
        if (!mark) return false;
        var ul = document.getElementById(mark.list);
        var li = ul && ul.children[mark.index];
        if (!li) return false;
        UI.focusOn(li);
        return true;
    }
    /* Subtitle appearance rows in the CC menu (issue #149): one per
     * setting, each opening the same picker Settings uses.  The value
     * labels are updated in place rather than re-rendered, so the cursor
     * can come back to the row after the picker closes. */
    var STYLE_ROWS = [
        { key: 'subtitleSize',     label: 'settings.subSize',     options: function () { return SubtitleStyle.forSize(); },     name: function (c) { return SubtitleStyle.nameForSize(c); } },
        { key: 'subtitleFont',     label: 'settings.subFont',     options: function () { return SubtitleStyle.forFont(); },     name: function (c) { return SubtitleStyle.nameForFont(c); } },
        { key: 'subtitleColor',    label: 'settings.subColor',    options: function () { return SubtitleStyle.forColor(); },    name: function (c) { return SubtitleStyle.nameForColor(c); } },
        { key: 'subtitleWeight',   label: 'settings.subWeight',   options: function () { return SubtitleStyle.forWeight(); },   name: function (c) { return SubtitleStyle.nameForWeight(c); } },
        { key: 'subtitlePosition', label: 'settings.subPosition', options: function () { return SubtitleStyle.forPosition(); }, name: function (c) { return SubtitleStyle.nameForPosition(c); } },
        { key: 'subtitleBg',       label: 'settings.subBg',       options: function () { return SubtitleStyle.forBg(); },       name: function (c) { return SubtitleStyle.nameForBg(c); } },
        { key: 'subtitleAss',      label: 'settings.subAss',      options: function () { return SubtitleStyle.forAss(); },      name: function (c) { return SubtitleStyle.nameForAss(c); } }
    ];
    function renderStyleRows() {
        var ul = document.getElementById('subtitle-style');
        ul.innerHTML = '';
        STYLE_ROWS.forEach(function (r) {
            var li = document.createElement('li');
            li.className = 'style-row';
            var name = document.createElement('span');
            name.textContent = I18n.t(r.label);
            var val = document.createElement('span');
            val.className = 'style-value';
            val.dataset.setting = r.key;
            val.textContent = r.name(Settings.get(r.key));
            li.appendChild(name); li.appendChild(val);
            li.addEventListener('click', function () {
                openSubtitlePicker(r.key, I18n.t(r.label), r.options());
            });
            ul.appendChild(li);
        });
    }
    function refreshStyleRows() {
        var vals = document.querySelectorAll('#subtitle-style .style-value');
        for (var i = 0; i < vals.length; i++) {
            for (var j = 0; j < STYLE_ROWS.length; j++)
                if (STYLE_ROWS[j].key === vals[i].dataset.setting)
                    vals[i].textContent = STYLE_ROWS[j].name(Settings.get(STYLE_ROWS[j].key));
        }
    }
    /* The OSD button the CC / INFO menu opened from, so Up and Down on the
     * OSD carry on from there once the menu closes (same hidden-row cursor
     * problem as the picker, see pickerReturnTo). */
    var trackMenuReturnTo = null;
    function rememberMenuOpener() {
        var had = document.querySelector('.focused');
        if (had && !had.closest('#track-menu') && !had.closest('#file-info') && !had.closest('#more-menu') && !had.closest('#picker'))
            trackMenuReturnTo = had;
    }
    /* Where the cursor and the list were when the CC menu last closed, and
     * for which file.  Opening it again on the same file goes back there;
     * it used to start from the playing track every time, and the list was
     * seen scrolling up to it (issue #196). */
    var trackMenuLeftAt = null;
    function openTrackMenu() {
        var keepFocus = focusedTrackRow();
        var fresh = document.getElementById('track-menu').classList.contains('hidden');
        if (fresh) rememberMenuOpener();
        var t = Player.getTracks();
        var aUL = document.getElementById('audio-tracks');
        var sUL = document.getElementById('subtitle-tracks');
        aUL.innerHTML = ''; sUL.innerHTML = '';
        setTrackSectionTitle('audio-tracks-title', I18n.t('tracks.audio'), t.audio.length);
        // Count only real, selectable tracks: not the synthetic "Off" row and
        // not the "+N can't be drawn" note.
        var subCount = 0;
        t.subtitle.forEach(function (tr) { if (!tr.off && !tr.muted) subCount++; });
        setTrackSectionTitle('subtitle-tracks-title', I18n.t('tracks.subtitle'), subCount);

        if (!t.audio.length) {
            aUL.innerHTML = '<li class="muted">' + escapeHtml(I18n.t('tracks.oneAudio')) + '</li>';
        } else {
            t.audio.forEach(function (tr) {
                var li = document.createElement('li');
                li.textContent = tr.name;
                if (tr.active) li.classList.add('active');
                li.addEventListener('click', function () {
                    UI.toast(I18n.t('toast.audio', tr.name));
                    markActiveTrack(li);
                    pickAudioTrack(tr);
                });
                aUL.appendChild(li);
            });
        }

        // Subtitle list always has at least the "Off" entry from getTracks()
        t.subtitle.forEach(function (tr) {
            var li = document.createElement('li');
            li.textContent = tr.name;
            if (tr.active) li.classList.add('active');
            // Informational rows (e.g. "+3 embedded tracks this TV can't
            // draw") are shown but not selectable — .muted keeps them out of
            // the focus order too.
            if (tr.muted) { li.classList.add('muted'); sUL.appendChild(li); return; }
            li.addEventListener('click', function () {
                // The row, not just its index: a track AVPlay can't select
                // is read out of the container instead, and that path needs
                // the container's own track number.
                var how = Player.setSubtitleTrack(tr.off ? -1 : tr);
                // 'extracting' announces itself through onsubnotice — a
                // second toast here would only overwrite it.
                if (how !== 'extracting') {
                    UI.toast(I18n.t(how === null ? 'tracks.cantShow' : 'toast.subtitle', tr.name));
                }
                if (how !== null) markActiveTrack(li);
            });
            sUL.appendChild(li);
        });
        addOnlineSubsRow(sUL);
        renderStyleRows();

        document.getElementById('track-menu').classList.remove('hidden');
        UI.refreshFocusables();
        // Where the user already was, if this is a re-render.  Otherwise
        // where they left the menu on this file, else the currently-active
        // track, else the first real (non-muted) track item, else the Close
        // button.
        if (restoreTrackRowFocus(keepFocus)) return;
        if (fresh) {
            var body = document.getElementById('track-menu-body');
            var left = trackMenuLeftAt && trackMenuLeftAt.uri === state.playingUri ? trackMenuLeftAt : null;
            // Set before the cursor lands, so the list is not seen moving.
            body.scrollTop = left ? left.scroll : 0;
            if (left && restoreTrackRowFocus(left.row)) return;
        }
        var first = document.querySelector('#track-menu .active') ||
                    document.querySelector('#track-menu .track-section li:not(.muted)') ||
                    document.querySelector('#track-menu button');
        if (first) UI.focusOn(first);
    }
    /* ── Subtitles from the internet (online-subs.js) ─────────────────
     *
     * A last row under the subtitle tracks, with a key entered only: a
     * search for the video that is playing, a list to pick from, and the
     * pick is shown at once and kept as a new file next to the video. */

    /* What is playing, for a search: null for what has no file behind it
     * (a channel, a stream).  ref: where it lies on a share, if it does. */
    function onlineSubsSource() {
        var item = state.playlist[state.playlistIndex];
        if (!item || item.uri !== state.playingUri || state.playingIsAudio) return null;
        var ref = SMB.historyRef(item.uri);
        if (ref) {
            var cut = ref.path.lastIndexOf('/');
            // The share's own bytes, whatever a transcode server makes of them.
            return { item: item, ref: ref, name: ref.path.slice(cut + 1), folder: ref.path.slice(0, cut),
                     source: SMB.streamUrl(ref.path, ref.srv) };
        }
        var name = item.title || '';
        if (!item.file && FileTypes.kind(name) !== 'video') return null;
        return { item: item, ref: null, name: name, folder: '', source: item.file || item.uri };
    }
    function onlineSubsLangs() {
        var out = [];
        [Settings.get('subtitleLang'), Settings.get('subtitleLang2'),
         String(I18n.current() || 'en').toLowerCase().split('-')[0]].forEach(function (l, i) {
            // The app's own language only when Settings names none.
            if (l && l !== 'off' && out.indexOf(l) < 0 && (i < 2 || !out.length)) out.push(l);
        });
        return out;
    }
    function addOnlineSubsRow(ul) {
        if (typeof OnlineSubs === 'undefined' || !OnlineSubs.enabled() || !onlineSubsSource()) return;
        var li = document.createElement('li');
        li.className = 'online-subs';
        li.textContent = I18n.t('osub.find');
        li.addEventListener('click', function () { findOnlineSubs(onlineSubsLangs()); });
        ul.appendChild(li);
    }
    function osubError(err) {
        if (err.kind === 'quota') {
            var at = new Date(err.reset);
            return I18n.t('osub.quota', isNaN(at) ? err.reset : ('0' + at.getHours()).slice(-2) + ':' + ('0' + at.getMinutes()).slice(-2));
        }
        return err.kind === 'key'   ? I18n.t('osub.refused')
             : err.kind === 'login' ? I18n.t('osub.login')
             : err.kind === 'busy'  ? I18n.t('osub.busy')
             : I18n.t('osub.unreachable', err.message || String(err));
    }
    /* The search under way.  A new one, closing the menu or leaving the
     * player ends it, so opening and closing the menu doesn't pile up
     * requests at the service. */
    var osubSearch = null;
    function stopOnlineSubsSearch() {
        if (osubSearch) osubSearch.cancel();
        osubSearch = null;
    }
    function findOnlineSubs(codes) {
        var src = onlineSubsSource();
        if (!src) return;
        stopOnlineSubsSearch();
        UI.toast(I18n.t('osub.searching'));
        osubSearch = OnlineSubs.search(src, codes, function (err, rows) {
            osubSearch = null;
            // The next file may have started under the open menu.
            if (state.playingUri !== src.item.uri) return;
            if (err) { UI.toast(osubError(err)); return; }
            openPicker(I18n.t(rows.length ? 'osub.pick' : 'osub.none'), rows.map(function (r) {
                return { code: r, name: onlineSubLabel(r) };
            }).concat([{ code: 'lang', name: I18n.t('osub.otherLang') }]), null, function (pick) {
                // The picker closes once this returns; what comes next waits for that.
                setTimeout(function () {
                    if (pick === 'lang') pickOnlineSubsLang(); else takeOnlineSub(src, pick);
                }, 0);
            });
        });
    }
    function onlineSubLabel(r) {
        var bits = [LanguageList.nameFor(r.lang) + (/-/.test(r.apiLang) ? ' (' + r.apiLang.split('-')[1].toUpperCase() + ')' : ''), r.release || '?'];
        // Another film than the name says: which one.
        if (!r.exact && r.fit < 2 && r.film) bits.splice(1, 0, r.film);
        if (r.sdh)     bits.push('SDH');
        if (r.forced)  bits.push(I18n.t('osub.forced'));
        if (r.machine) bits.push(I18n.t('osub.machine'));
        bits.push('↓ ' + r.downloads);
        return (r.exact ? '✓ ' : '') + bits.join(' · ');
    }
    function pickOnlineSubsLang() {
        openPicker(I18n.t('osub.otherLang'), LanguageList.forAudio().filter(function (l) { return !!l.code; }),
                   null, function (code) { setTimeout(function () { findOnlineSubs([code]); }, 0); });
    }
    function takeOnlineSub(src, row) {
        UI.toast(I18n.t('osub.downloading'));
        OnlineSubs.download(row.id, function (err, got) {
            if (err) { UI.toast(osubError(err)); return; }
            var left = got.remaining === null || got.remaining < 0 ? '' : ' ' + I18n.t('osub.left', got.remaining);
            var sub = { name: OnlineSubs.fileName(src.name, row.lang, 1), lang: row.lang, ext: 'srt', text: got.text };
            function show(msg) {
                // With the item too: it is there when the file is opened again.
                (src.item.subtitles = src.item.subtitles || []).push(sub);
                UI.toast(msg + left);
                if (state.playingUri === src.item.uri) Player.addSubtitle(sub);
            }
            if (!src.ref || !Settings.get('saveSubtitles')) { show(I18n.t('osub.shown')); return; }
            saveOnlineSub(src, row.lang, got.text, 1, function (e2, name) {
                if (!e2) {
                    // On the share now: read from there like any other, not kept in memory.
                    sub.name = name;
                    sub.uri  = SMB.streamUrl(src.folder + '/' + name, src.ref.srv);
                    delete sub.text;
                }
                show(e2 ? I18n.t('osub.notSaved', e2.message) : I18n.t('osub.saved', name));
            });
        });
    }
    /* A name that is taken is never written over: the next one is tried. */
    var OSUB_MAX_NAMES = 20;
    function saveOnlineSub(src, lang, text, nth, cb) {
        var name = OnlineSubs.fileName(src.name, lang, nth);
        SMB.writeNew(src.ref.srv, src.folder + '/' + name, text, function (err) {
            if (err && err.exists && nth < OSUB_MAX_NAMES) saveOnlineSub(src, lang, text, nth + 1, cb);
            else cb(err, name);
        });
    }

    /* Picking a track leaves the menu open, so audio and subtitles can be
     * set in one visit; Back or Close dismisses it. */
    function markActiveTrack(li) {
        [].forEach.call(li.parentNode.children, function (el) { el.classList.remove('active'); });
        li.classList.add('active');
    }
    function closeTrackMenu() {
        stopOnlineSubsSearch();
        var wasOpen = !document.getElementById('track-menu').classList.contains('hidden') ||
                      !document.getElementById('file-info').classList.contains('hidden') ||
                      !document.getElementById('more-menu').classList.contains('hidden');
        if (!document.getElementById('track-menu').classList.contains('hidden')) {
            trackMenuLeftAt = { uri:    state.playingUri,
                                row:    focusedTrackRow(),
                                scroll: document.getElementById('track-menu-body').scrollTop };
        }
        document.getElementById('track-menu').classList.add('hidden');
        document.getElementById('file-info').classList.add('hidden');
        document.getElementById('more-menu').classList.add('hidden');
        UI.refreshFocusables();
        var back = trackMenuReturnTo; trackMenuReturnTo = null;
        if (wasOpen && back && back.offsetParent !== null && state.view === 'player') UI.focusOn(back);
    }

    /* INFO (issue #128): what's playing, as far as the player can tell —
     * codec and picture size, HDR (with a warning for Dolby Vision, which
     * no Samsung TV decodes), the audio tracks, how many subtitle tracks,
     * the duration.  Rows the player knows nothing about are left out. */
    function toggleFileInfo() {
        var panel = document.getElementById('file-info');
        if (!panel.classList.contains('hidden')) { closeTrackMenu(); return; }
        closeTrackMenu();
        rememberMenuOpener();
        var d = describePlaying();
        var dl = document.getElementById('file-info-list');
        dl.innerHTML = '';
        function row(label, value, warn) {
            if (!value) return;
            var dt = document.createElement('dt'), dd = document.createElement('dd');
            dt.textContent = label;
            if (Array.isArray(value)) value.forEach(function (v, i) {
                if (i) dd.appendChild(document.createElement('br'));
                dd.appendChild(document.createTextNode(v));
            }); else dd.textContent = value;
            if (warn) dd.className = 'warn';
            // A row per pair, for a flexbox layout: no grid on a 2018 set.
            var pair = document.createElement('div');
            pair.className = 'info-row';
            pair.appendChild(dt); pair.appendChild(dd);
            dl.appendChild(pair);
        }
        var size = d.video.width && d.video.height ? d.video.width + ' × ' + d.video.height : '';
        row(I18n.t('info.video'), [d.video.codec, size].filter(Boolean).join(' · '));
        // As the stream declares it; AVPlay doesn't report one for every file.
        if (d.video.bitrate > 0) row(I18n.t('info.bitrate'), (d.video.bitrate / 1e6).toFixed(1) + ' Mbps');
        if (d.hdr) {
            var h = d.hdr, text, warn = false;
            if (h.kind === 'DV' && h.base) {
                // Dolby Vision with HDR10+ along: the TV plays the HDR10+,
                // so there is nothing to warn about (issue #200).
                text = I18n.t('info.hdr10plus') + ' (Dolby Vision ' + (h.profile || '?') + ')';
            } else if (h.kind === 'DV') {
                warn = true;
                text = h.profile === 5 ? I18n.t('info.dv5') : I18n.t('info.dv', h.profile || '?');
            } else text = I18n.t(h.kind === 'HDR10+' ? 'info.hdr10plus' : h.kind === 'HDR10' ? 'info.hdr10'
                               : h.kind === 'HLG' ? 'info.hlg' : 'info.sdr');
            row(I18n.t('info.hdr'), text, warn);
        }
        row(I18n.t('tracks.audio'), d.audio.length ? d.audio : '');
        row(I18n.t('tracks.subtitle'), d.subtitles ? String(d.subtitles) : I18n.t('info.none'));
        row(I18n.t('info.duration'), d.duration > 0 ? fmtTime(d.duration) : '');
        row(I18n.t('info.container'), d.container);
        if (!dl.childElementCount) row(I18n.t('info.video'), I18n.t('info.unknown'));
        panel.classList.remove('hidden');
        UI.refreshFocusables();
        UI.focusOn(panel.querySelector('button'));
        if (typeof Debug !== 'undefined') Debug.player('file info: ' + JSON.stringify(d));
    }

    /* Type a digit from a remote number key (0-9) into the focused text field.
     * The TV's on-screen keyboard handles letters; the hardware number keys
     * arrive as key events that the browser doesn't insert on their own, so we
     * insert them ourselves (handy for IP / port / numeric entry). Returns true
     * if a field actually took the digit. */
    function typeDigitIntoField(digit) {
        var el = document.querySelector('.focused') || document.activeElement;
        if (!el || el.tagName !== 'INPUT') return false;
        var t = (el.type || 'text').toLowerCase();
        if (t !== 'text' && t !== 'password' && t !== 'search' && t !== 'tel' && t !== 'number') return false;
        var ch = String(digit);
        try {
            var s = el.selectionStart, e = el.selectionEnd;
            if (s != null && e != null) {
                el.value = el.value.slice(0, s) + ch + el.value.slice(e);
                el.selectionStart = el.selectionEnd = s + ch.length;
            } else { el.value += ch; }
        } catch (ex) { el.value += ch; }
        return true;
    }

    function isTextField(el) {
        return !!el && el.tagName === 'INPUT';
    }

    /* A text field holds the cursor read-only (UI.focusOn), so that landing
     * on it never opens the on-screen keyboard.  OK makes it editable and
     * focuses it afresh, which is what raises the keyboard (issue #174). */
    function openKeyboardFor(el) {
        if (!el.readOnly) return;
        el.readOnly = false;
        try { el.blur(); el.focus(); } catch (e) {}
    }

    /* A character typed on a USB or Bluetooth keyboard goes straight into
     * the field under the cursor, without OK first. */
    function unlockForTyping(ev) {
        var el = document.activeElement;
        if (!isTextField(el) || !el.readOnly || !el.classList.contains('focused')) return;
        var typed = ev && typeof ev.key === 'string' && ev.key.length === 1 &&
                    !ev.ctrlKey && !ev.altKey && !ev.metaKey;
        if (typed || (ev && (ev.key === 'Backspace' || ev.key === 'Delete'))) el.readOnly = false;
    }

    /* Left / Right in a text field move the cursor through what's typed, so
     * a typo can be fixed (issue #115); only past either end do they move
     * focus on.  The key is then left to the browser. */
    function caretCanMove(delta) {
        var el = document.activeElement;
        if (!isTextField(el) || !el.classList.contains('focused')) return false;
        try {
            var s = el.selectionStart, e = el.selectionEnd;
            if (s == null || e == null) return false;
            return delta < 0 ? e > 0 : s < el.value.length;
        } catch (ex) { return false; }
    }

    /* Number-key seek: digit n → n × 10 % of the duration.  Returns false
     * when an overlay owns the keys or the duration isn't known yet. */
    function seekToTenth(digit) {
        if (!document.getElementById('error-overlay').classList.contains('hidden') ||
            !document.getElementById('track-menu').classList.contains('hidden') ||
            !document.getElementById('picker').classList.contains('hidden')) return false;
        var dur = Player.duration() || lastProgress.duration;
        if (digit > 0 && !dur) return false;
        var target = digit ? Math.floor(dur * digit / 10) : 0;
        if (scrub.active) cancelScrub(false);
        Player.seekTo(target);
        updateProgress(target, dur || lastProgress.duration);
        flashOSD();
        UI.toast(digit ? I18n.t('player.jumped', digit * 10, fmtTime(target)) : I18n.t('player.restarted'));
        return true;
    }

    /* ── Global remote key dispatcher ─────────────────────────────── */
    function globalKeyHandler(code, ev) {
        var K = Remote.KEY;
        if (typeof Debug !== 'undefined') Debug.key('code=' + code + ' view=' + state.view);

        /* The remote's Exit (a long press on Back on the Smart Remote)
         * closes the app from any screen.  The app registers the key, so
         * the TV leaves it to us: unhandled, nothing happened at all and
         * Back on the Home screen was the only way out (issue #219). */
        if (code === K.EXIT) {
            if (state.view === 'player' || state.background) { try { stopPlayback(); } catch (e) {} }
            exitApp();
            return true;
        }

        if (state.background && state.view !== 'player' && backgroundKeys(code)) return true;

        // Remote number buttons (0-9) type into a focused text field, so the
        // hardware keys work alongside the on-screen keyboard. Only consumes the
        // key when a text field actually took it, otherwise it falls through.
        if (code >= K.ZERO && code <= K.NINE && typeDigitIntoField(code - K.ZERO)) return true;
        unlockForTyping(ev);

        // In the player, the number keys jump by tenths: 0 restarts, 1–9 go
        // to 10 %–90 % of the file (issue #78).  Only when nothing modal is
        // up, and only for files with a known duration (0 always works).
        if (code >= K.ZERO && code <= K.NINE && state.view === 'player' &&
            seekToTenth(code - K.ZERO)) return true;

        // URL input view: OK on the field opens the on-screen keyboard (see
        // ENTER below), and the keyboard's Done moves on to the Play button.
        // The keyboard's Done in the playlist filter: filter now, then on to
        // the first result.
        if (state.view === 'browse' && code === K.IME_DONE && document.activeElement &&
            document.activeElement.id === 'playlist-filter' && state.playlistView) {
            clearTimeout(filterTimer);
            // A composing keyboard layout may still be committing its last
            // word when Done arrives, so the field is read a moment later.
            var field = document.activeElement;
            lastFilterEvent = 'done';
            setTimeout(function () {
                if (!state.playlistView || state.view !== 'browse') return;
                state.playlistView.filter = field.value;
                renderPlaylist();
            }, 50);
            return true;
        }

        if (state.view === 'url') {
            if (code === K.BACK) {
                if (!document.getElementById('picker').classList.contains('hidden')) {
                    closePicker();
                    if (savedMenuFor) focusSaved(savedMenuFor, 'saved-menu');
                } else if (savedEditing !== null) closeSavedEdit();
                else backToHome();
                return true;
            }
            // In the save form the keyboard's Done goes on to the URL, then saves.
            if (code === K.IME_DONE && savedEditing !== null && document.activeElement) {
                if (document.activeElement.id === 'saved-name') {
                    UI.focusOn(document.getElementById('saved-url'));
                    return true;
                }
                if (document.activeElement.id === 'saved-url') { finishSavedEdit(); return true; }
            }
            // Done on the URL field fills it in and lands on Play, so Save
            // and the other buttons are one step away rather than the
            // stream already playing (issue #126).
            if (code === K.IME_DONE && document.activeElement &&
                document.activeElement.id === 'url-input') {
                UI.focusOn(document.querySelector('#view-url [data-action="open-current-url"]'));
                return true;
            }
        }

        // When the error overlay is up, route ALL navigation/activation to it
        // (no seeking, no OSD flashing — the only thing on screen that matters
        // is the "Back to Home" button).
        var errorUp = !document.getElementById('error-overlay').classList.contains('hidden');

        // Track menu / settings picker open? Routes through normal focus.
        var trackMenuOpen = !document.getElementById('track-menu').classList.contains('hidden') ||
                            !document.getElementById('file-info').classList.contains('hidden') ||
                            !document.getElementById('more-menu').classList.contains('hidden');
        var pickerOpen    = !document.getElementById('picker').classList.contains('hidden');
        // Either one owns the arrows and OK while it is up: the controls
        // under it stay where they are (issue #226).  A picker opens over the
        // player too, from Speed and Picture.
        var menuUp = trackMenuOpen || pickerOpen;
        // OSD currently visible? Determines whether keys navigate within OSD
        // or perform seek shortcuts.
        var osdVisible = !document.getElementById('osd-bottom').classList.contains('hidden');

        switch (code) {
            // Player view key mapping (issue #28 part 2 + fast seeking):
            //   Up/Down  → between the progress bar and the row of buttons
            //              (OSD hidden: just brings it up, cursor on the bar)
            //   Left     → on the bar or with the OSD hidden: scrub backward
            //              (starts at 10 s, accelerates when held/tapped
            //              rapidly, up to 1 to 2 % of the duration); on the row
            //              of buttons: the button before (issue #226)
            //   Right    → scrub forward, or the button after
            //   FF/RW    → same scrub with a 30 s floor
            // Scrub steps only preview on the progress bar; the real seek is
            // committed after a short pause in input, or instantly on OK.
            // BACK during a scrub cancels it without seeking.
            case K.UP:
                if (state.view === 'player' && !errorUp && !menuUp) {
                    if (!osdVisible) { flashOSD(); return true; }
                    osdFocusBar();
                    flashOSD();
                    return true;
                }
                if (state.view === 'settings' && !pickerOpen) {
                    scrollSettingsIfNoFocusMove(-200, 'up');
                    return true;
                }
                UI.moveFocus('up');
                return true;
            case K.DOWN:
                if (state.view === 'player' && !errorUp && !menuUp) {
                    if (!osdVisible) { flashOSD(); return true; }
                    if (!osdFocusedButton()) osdFocusRow();
                    flashOSD();
                    return true;
                }
                if (state.view === 'settings' && !pickerOpen) {
                    scrollSettingsIfNoFocusMove(+200, 'down');
                    return true;
                }
                UI.moveFocus('down');
                return true;
            case K.LEFT:
                if (state.view === 'player' && !errorUp && !menuUp) {
                    if (osdVisible && osdFocusedButton()) { osdStepRow(-1); flashOSD(); }
                    else scrubStep(-1, 10000);
                    return true;
                }
                if (caretCanMove(-1)) return false;
                if (state.view === 'settings' && !pickerOpen && settingsSideways(-1)) return true;
                if (browseShowing() && !pickerOpen && (hideServerRow() || forgetWatchedRow())) return true;
                UI.moveFocus('left');  return true;
            case K.RIGHT:
                if (state.view === 'player' && !errorUp && !menuUp) {
                    if (osdVisible && osdFocusedButton()) { osdStepRow(+1); flashOSD(); }
                    else scrubStep(+1, 10000);
                    return true;
                }
                if (caretCanMove(+1)) return false;
                if (state.view === 'settings' && !pickerOpen && settingsSideways(+1)) return true;
                if (browseShowing() && !pickerOpen && (removeRecentRow() || toggleSavedChannel() || toggleFavoriteRow() || markWatchedRow())) return true;
                UI.moveFocus('right'); return true;
            case K.ENTER:
                // In player view: OK activates the focused OSD button if the OSD
                // is up (so Stop / CC-Audio / etc. are reachable).  If the OSD
                // is hidden, OK toggles play/pause AND brings the OSD up —
                // matches YouTube-on-TV / Netflix, and gives users whose
                // remote's dedicated Play/Pause hard key isn't delivered to
                // the app (Smart Monitor M5 and friends — issues #42, #57)
                // a working way to pause without opening the OSD first.
                if (state.view === 'player' && !errorUp && !menuUp) {
                    if (scrub.active) { commitScrub(); return true; }
                    if (!osdVisible && skipOfferUp() && takeSkipOffer()) return true;
                    if (!osdVisible) { Player.togglePause(); flashOSD(); return true; }
                    // On the bar OK is what it is with the controls away.
                    if (!osdFocusedButton()) { Player.togglePause(); flashOSD(); return true; }
                    if (!UI.activateFocused()) flashOSD();
                    return true;
                }
                if (!pickerOpen && focusedCard()) { holdCard(focusedCard()); return true; }
                if (!pickerOpen && focusedSmbRow()) { holdRow(focusedSmbRow()); return true; }
                // A text field: let OK through untouched.  That key press is
                // the user action that opens the on-screen keyboard — merely
                // landing on the field no longer does (config.xml, issue #111).
                if (!UI.activateFocused() && isTextField(document.activeElement)) {
                    openKeyboardFor(document.activeElement);
                    return false;
                }
                return true;
            case K.INFO:
                if (state.view === 'player' && !errorUp) { toggleFileInfo(); return true; }
                return false;
            case K.BACK:
                if (pickerOpen)                 { closePicker();     return true; }
                if (trackMenuOpen)              { closeTrackMenu();  return true; }
                // A dead channel is routine in an IPTV list: back to the list,
                // not all the way home.
                if (errorUp && state.origin === 'playlist') { exitPlayer(); return true; }
                if (errorUp)                    { backToHome();      return true; }
                if (state.view === 'browse' && state.listBack) {
                    var listBack = state.listBack; state.listBack = null;
                    listBack();
                    return true;
                }
                if (state.view === 'browse')    { browseUp();        return true; }
                if (state.view === 'player' && scrub.active) { cancelScrub(true); return true; }
                if (state.view === 'player' && state.playingIsAudio) { minimizePlayer(); return true; }
                // Controls on screen over a video: Back puts them away, and
                // only the next Back leaves the player (issue #174).
                if (state.view === 'player' && osdVisible) {
                    clearTimeout(osdHideTimer);
                    showOSD(false);
                    return true;
                }
                if (state.view === 'player')    { exitPlayer();      return true; }
                if (state.view === 'url')       { backToHome();      return true; }
                if (state.view === 'settings')  { if (!closeSettingsGroup()) backToHome(); return true; }
                /* Home view: explicitly exit the app rather than trusting the
                 * TV launcher to intercept an unhandled BACK — that fallback
                 * doesn't fire on Smart Monitors, leaving the user with no
                 * way out (issue #57). */
                if (state.view === 'home')      { exitApp();         return true; }
                return false;
            case K.PLAY:
            case K.PAUSE:
            case K.PLAYPAUSE:
                if (state.view === 'player') {
                    if (scrub.active) commitScrub();
                    Player.togglePause(); flashOSD(); return true;
                }
                if (code !== K.PAUSE && !pickerOpen && state.view === 'home' && resumeFocusedCard()) return true;
                if (code !== K.PAUSE && !pickerOpen && playFocusedRow()) return true;
                return false;
            case K.STOP:
                if (state.view === 'player') { exitPlayer(); return true; }
                return false;
            // Channel ± and the track keys step through the list (issue #105).
            case K.CH_UP: case K.TRACK_NEXT:
                if (state.view === 'player' && !errorUp) {
                    if (!playNext(false)) UI.toast(I18n.t('player.noNext'));
                    return true;
                }
                return false;
            case K.CH_DOWN: case K.TRACK_PREV:
                if (state.view === 'player' && !errorUp) { handlePrev(); return true; }
                return false;
            case K.REWIND:
                if (state.view === 'player') { scrubStep(-1, 30000); return true; }
                return false;
            case K.FF:
                if (state.view === 'player') { scrubStep(+1, 30000); return true; }
                return false;
        }
        return false;
    }

    /* ── Auto-apply preferred audio + subtitle language ─────────────
     * Called after the player reaches state=PLAYING so the AVPlay/HTML5
     * track list is populated.  Finds the first track whose name (or, for
     * HTML5 external subs, lang tag) matches the preferred ISO code and
     * activates it.  Subtitle 'off' explicitly disables.  No-op if the
     * preference is empty (Auto). */
    /* Pick the audio track to play, balancing two goals:
     *   1. the user's preferred audio language (Settings → audioLang), and
     *   2. actually getting sound — Samsung TVs can't decode DTS/TrueHD, so a
     *      track flagged `unsupported` by Player.getTracks() plays silently.
     * Priority: preferred-language + decodable  >  any decodable  >  the
     * preferred-language track even if silent (at least it's the right
     * language).  Only switches when it improves on the current/default track,
     * and surfaces a toast so the user understands a silent file. */
    function chooseAudioTrack(tracks) {
        var audio = (tracks && tracks.audio) || [];
        if (!audio.length) return;
        // Through the transcode server the track was chosen before the file
        // was opened (preferredServerAudio), and a pick by hand stays.
        if (audio[0].type === 'SERVER') return;

        // The preferred language, then the second one (LanguageList.pickAudio).
        var prefs = LanguageList.audioPrefs(Settings.get('audioLang'), Settings.get('audioLang2'));
        function langOf(t) {
            for (var p = 0; p < prefs.length; p++)
                if (LanguageList.matchScore(prefs[p], t.lang, t.name) > 0) return prefs[p];
            return '';
        }
        function firstSupported(list) {
            for (var i = 0; i < list.length; i++) if (!list[i].unsupported) return list[i];
            return null;
        }

        var active = null;
        for (var i = 0; i < audio.length; i++) if (audio[i].active) { active = audio[i]; break; }

        var target = null;
        var picked = LanguageList.pickAudio(prefs, audio);
        // In a language asked for but silent on this TV: sound goes first.
        if (picked) target = picked.track.unsupported ? (firstSupported(audio) || picked.track) : picked.track;
        // No preference (or none usable): only step in if the current track is
        // undecodable but a decodable one exists.
        if (!target && active && active.unsupported) target = firstSupported(audio);

        var switching = !!(target && (!active || target.index !== active.index));
        /* What there was to choose from and why this came out of it, also
         * when nothing is switched: "it opens in the wrong language" could
         * not be answered from a log that only spoke up for a switch
         * (issue #273). */
        if (typeof Debug !== 'undefined') {
            Debug.player('audio pref ' + (prefs.join(', then ') || 'auto') + ': ' + audio.map(function (t) {
                return '[' + t.index + '] ' + (t.name || '?') + ' (' + (t.lang || 'no language') + ')' +
                       (t.active ? ' playing' : '') + (t.unsupported ? ' undecodable' : '') +
                       (langOf(t) ? ' matches ' + langOf(t) : '');
            }).join(' / ') + ' → ' +
            (switching ? 'switching to [' + target.index + ']'
                       : target ? 'already on the track wanted'
                       : prefs.length ? 'no track in a language asked for, left as the TV opened it'
                              : 'no preference, left as the TV opened it'));
        }
        if (switching) {
            Player.setAudioTrack(target.index);
            if (active && active.unsupported && !target.unsupported)
                UI.toast(target.codec && active.codec
                    ? I18n.t('audio.switched', target.codec, active.codec)
                    : I18n.t('audio.switchedGeneric'));
        }

        // If we still can't get a decodable track, tell the user why it's silent.
        var finalT = target || active;
        if (finalT && finalT.unsupported && !firstSupported(audio)) {
            UI.toast(I18n.t('audio.noneDecodable', finalT.codec || 'DTS/TrueHD'));
        }
    }

    var prefsAppliedFor = null;
    var subPrefSettled  = false;
    /* The row taken as second choice, while the preferred language may
     * still turn up in the container's own track list; else null. */
    var subPrefSecondIdx = null;
    function applyLanguagePreferences() {
        // Only apply once per file to avoid clobbering manual selections
        if (prefsAppliedFor === state.playingUri) return;
        prefsAppliedFor = state.playingUri;
        subPrefSettled  = false;
        subPrefSecondIdx = null;

        var prefSub   = Settings.get('subtitleLang');
        var tracks    = Player.getTracks();

        // Audio: honour the language preference, but never leave the user on a
        // track the TV can't decode (DTS/TrueHD) when a playable one exists.
        chooseAudioTrack(tracks);

        // Subtitle: 'off' explicit, '' auto (sidecar, else the file's
        // default track), code → match
        if (prefSub === 'off') {
            Player.setSubtitleTrack(-1);
            subPrefSettled = true;
            if (typeof Debug !== 'undefined') Debug.player('subtitle pref: off (silent)');
        } else if (prefSub) {
            applySubtitlePreferences(prefSub, tracks);
        } else {
            subPrefSettled = true;
            if (!adoptSidecarSubtitle(tracks)) adoptFileDefaultSubtitle(tracks);
        }
    }

    /* 'Auto (file default)', first half: a subtitle file next to the video
     * (issue #165).  Which one is LanguageList.pickAutoSubtitle's call —
     * the untagged Film.txt, else the one in the app's language, else the
     * only one there is.  The AVPlay backend has usually applied it already
     * before play() (player.js, the no-seek point); then it is just left
     * showing rather than re-read.  The HTML5 backend gets it here. */
    function adoptSidecarSubtitle(tracks) {
        var sidecars = [];
        for (var j = 0; j < tracks.subtitle.length; j++) {
            var st = tracks.subtitle[j];
            if (st.off || st.muted) continue;
            if (st.type === 'AVPLAY_EXTERNAL' || st.type === 'HTML5_EXTERNAL') sidecars.push(st);
        }
        var pick = LanguageList.pickAutoSubtitle(sidecars, I18n.current());
        if (!pick) return false;
        if (!pick.active) {
            var how = Player.setSubtitleTrack(pick);
            if (typeof Debug !== 'undefined')
                Debug.player('subtitle pref: auto → subtitle file ' + pick.name + ' (' + how + ')');
        } else if (typeof Debug !== 'undefined') {
            Debug.player('subtitle pref: auto → subtitle file ' + pick.name + ' (already showing)');
        }
        return true;
    }

    /* 'Auto (file default)': show the track the file itself marks default.
     * AVPlay opens with that track current, and used to leave it there:
     * the CC menu marked it selected, but the subtitle callback stays gated
     * until a track is selected through Player.setSubtitleTrack, so nothing
     * reached the screen until the user toggled it off and on (issue #73).
     * Select it the way the CC menu does, so what the menu says and what
     * the screen shows are the same thing. */
    function adoptFileDefaultSubtitle(tracks) {
        for (var j = 0; j < tracks.subtitle.length; j++) {
            var st = tracks.subtitle[j];
            if (st.off || st.muted || !st.avCurrent) continue;
            var how = Player.setSubtitleTrack(st);
            if (typeof Debug !== 'undefined')
                Debug.player('subtitle pref: auto → file default ' + st.name + ' (' + how + ')');
            return true;
        }
        if (typeof Debug !== 'undefined')
            Debug.player('subtitle pref: auto — file has no default subtitle track');
        return false;
    }

    /* The preferred language, else the second choice (issue #241: Portuguese
     * where a file has it, English where it doesn't). */
    function applySubtitlePreferences(prefSub, tracks) {
        function settle() { subPrefSettled = true; subPrefSecondIdx = null; return true; }
        /* Settings → Subtitle files: "first".  The files beside the video go
         * before its own tracks: a file in the preferred language, then the
         * file made for this video that names no language, and only then
         * the video's own track in the language (review on #269: the
         * untagged Film.srt used to lose to an embedded Polish track). */
        if (subtitleFilesFirst()) {
            var files = tracks.subtitle.filter(function (st) { return !st.off && !st.muted && isSidecarTrack(st); });
            if (applySubtitlePreference(prefSub, { subtitle: files }, true)) return settle();
            var untagged = LanguageList.untaggedSidecar(files);
            if (untagged) {
                if (!untagged.active) Player.setSubtitleTrack(untagged);
                if (typeof Debug !== 'undefined')
                    Debug.player('subtitle pref ' + prefSub + ': subtitle file with no language → ' + untagged.name);
                return settle();
            }
        }
        if (applySubtitlePreference(prefSub, tracks)) return settle();
        var second = Settings.get('subtitleLang2');
        if (!second || second === 'off' || second === prefSub) return false;
        var pick = applySubtitlePreference(second, tracks);
        /* Not settled: a preferred-language track listed late still wins
         * (retrySubtitlePreference). */
        if (pick) subPrefSecondIdx = pick.index;
        return !!pick;
    }

    function isSidecarTrack(st) {
        return st.type === 'AVPLAY_EXTERNAL' || st.type === 'HTML5_EXTERNAL';
    }
    function subtitleFilesFirst() {
        return Settings.get('subtitleFiles') === 'first';
    }

    /* Score every candidate and take the best.  External subs are reliable
     * on this firmware and embedded ones often aren't, so they win ties. */
    function applySubtitlePreference(prefSub, tracks, quiet) {
        var wantSub   = prefSub.toLowerCase();
        var bestMatch = null;
        var bestScore = 0;
        for (var j = 0; j < tracks.subtitle.length; j++) {
            var st = tracks.subtitle[j];
            if (st.off || st.muted) continue;

            var sc = LanguageList.matchScore(wantSub, st.lang, st.name);
            if (!sc) continue;
            // Subtitle files first: any file in the language beats the
            // video's own tracks; otherwise a file only wins a tie.
            if (isSidecarTrack(st)) sc += subtitleFilesFirst() ? 1000 : 15;

            if (sc > bestScore) { bestScore = sc; bestMatch = st; }
        }
        if (bestMatch) {
            Player.setSubtitleTrack(bestMatch);
            if (typeof Debug !== 'undefined')
                Debug.player('applied subtitle pref ' + prefSub + ' → ' + bestMatch.name +
                             ' (score ' + bestScore + ')');
            return bestMatch;
        }
        if (!quiet && typeof Debug !== 'undefined')
            Debug.player('subtitle pref ' + prefSub + ': no matching track in ' +
                         tracks.subtitle.map(function (x) { return x.name; }).join(' / '));
        return null;
    }

    /* The container's own track list is read after playback starts, so a
     * preferred language that only exists in the tail of a 40-track mux
     * becomes matchable a second or two late.  Retry then — but never over
     * the top of a subtitle that is already showing, which would undo a
     * choice the user just made by hand. */
    function retrySubtitlePreference() {
        if (subPrefSettled) return;
        if (prefsAppliedFor !== state.playingUri) return;
        var prefSub = Settings.get('subtitleLang');
        if (!prefSub || prefSub === 'off') { subPrefSettled = true; return; }
        var tracks = Player.getTracks();
        if (!tracks.subtitle.length) return;
        if (subPrefSecondIdx !== null) {
            /* The second choice is on.  Only the preferred language replaces
             * it, and only while it is still what shows: anything else is a
             * choice made by hand. */
            var showing = null;
            for (var i = 0; i < tracks.subtitle.length && !showing; i++)
                if (tracks.subtitle[i].active && !tracks.subtitle[i].off) showing = tracks.subtitle[i];
            if (!showing || showing.index !== subPrefSecondIdx) {
                subPrefSettled = true; subPrefSecondIdx = null;
                return;
            }
            if (applySubtitlePreference(prefSub, tracks, true)) { subPrefSettled = true; subPrefSecondIdx = null; }
            return;
        }
        if (!tracks.subtitle[0].active) return;   // one is showing
        applySubtitlePreferences(prefSub, tracks);
    }

    /* Up / Down in Settings move the cursor within its pane.  When it is
     * at the end of the left pane, on TV Information, there is nothing
     * below to move to but a panel to read on the right: the keys scroll
     * that instead, and Up scrolls it back before the cursor moves on. */
    function scrollSettingsIfNoFocusMove(dy, dir) {
        var at = document.querySelector('#view-settings .focused');
        var grp = at && isSettingsNav(at) ? document.getElementById(at.getAttribute('data-toggle')) : null;
        var reading = grp && !settingsRowsIn(grp).length;       // only something to read
        if (reading && dy < 0 && grp.scrollTop > 0) { grp.scrollTop = Math.max(0, grp.scrollTop + dy); return; }
        if (settingsVertical(dir)) return;                      // the cursor moved, done
        if (reading && dy > 0) grp.scrollTop += dy;
    }

    /* ── Helpers ──────────────────────────────────────────────────── */
    function prettifyRootName(name) {
        if (!name) return I18n.t('root.unknown');
        if (/^removable.*/i.test(name)) return I18n.t('browse.usbTitle');
        if (/^usb/i.test(name)) return I18n.t('browse.usbTitle');
        if (name === 'downloads') return I18n.t('root.downloads');
        if (name === 'videos')    return I18n.t('root.videos');
        if (name === 'music')     return I18n.t('root.music');
        if (name === 'images')    return I18n.t('root.pictures');
        if (name === 'documents') return I18n.t('root.documents');
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // Public hooks used by js/smb.js to hand SMB playback back to the app so it
    // reuses next/prev, auto-play, recent & watched tracking.
    window.VlcApp = {
        play: playFromList, home: backToHome, openSettings: openSettings,
        // smb.js hands a playlist on a share over the same way.
        openPlaylist: openPlaylist, maxPlaylistBytes: MAX_PLAYLIST_BYTES,
        // …and marks the song playing on in the background in its lists.
        markNowPlaying: markNowPlaying,
        // server.js uses this to let the user choose when a LAN scan turns up
        // more than one transcode server.
        openPicker: openPicker
    };

    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', init);
    else
        init();

})();
