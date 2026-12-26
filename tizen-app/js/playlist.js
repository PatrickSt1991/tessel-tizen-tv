/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Read an M3U / M3U8 / PLS playlist (issue #110).
 *
 * Two very different files share the .m3u8 name:
 *   - an HLS manifest, which AVPlay plays itself.  It carries #EXT-X- tags
 *     (#EXT-X-TARGETDURATION, #EXT-X-STREAM-INF, …), and its entries are
 *     segments or variants, not things to pick from;
 *   - a channel or song list (the IPTV kind, or a music playlist saved by a
 *     desktop player), which AVPlay can't open at all.  Each entry is a
 *     stream or file of its own, optionally named by the #EXTINF line in
 *     front of it: `#EXTINF:-1 tvg-logo="…" group-title="News",Channel 1`.
 *
 * parse() tells them apart and hands back the entries of a list.  An entry's
 * reference is kept as written; the caller resolves relative ones, because
 * only it knows where the list came from (a URL, a USB folder, a share). */

var Playlist = (function () {

    function isHls(text) { return /^\s*#EXT-X-/m.test(text); }

    /* `tvg-logo="x" group-title="News"` → { 'tvg-logo': 'x', 'group-title': 'News' } */
    function attrs(s) {
        var out = {}, re = /([A-Za-z0-9_-]+)="([^"]*)"/g, m;
        while ((m = re.exec(s))) out[m[1].toLowerCase()] = m[2];
        return out;
    }

    /* The title after the first comma that isn't inside quotes. */
    function extinfTitle(s) {
        var q = false;
        for (var i = 0; i < s.length; i++) {
            if (s[i] === '"') q = !q;
            else if (s[i] === ',' && !q) return s.slice(i + 1).trim();
        }
        return '';
    }

    function parseM3u(text) {
        var entries = [], pending = null, group = '';
        text.split(/\r\n|\r|\n/).forEach(function (raw) {
            var line = raw.trim();
            if (!line) return;
            if (/^#EXTINF:/i.test(line)) {
                var body = line.slice(8);
                var a = attrs(body);
                pending = {
                    title: extinfTitle(body) || a['tvg-name'] || '',
                    group: a['group-title'] || '',
                    logo:  a['tvg-logo'] || ''
                };
                return;
            }
            // #EXTGRP: sets the group for the entry that follows.
            if (/^#EXTGRP:/i.test(line)) { group = line.slice(8).trim(); return; }
            if (line.charAt(0) === '#') return;
            var e = pending || { title: '', group: '', logo: '' };
            if (!e.group && group) e.group = group;
            e.ref = line;
            if (!e.title) e.title = baseName(line);
            entries.push(e);
            pending = null;
            group = '';
        });
        return entries;
    }

    /* [playlist] File1=… Title1=… */
    function parsePls(text) {
        var files = {}, titles = {};
        text.split(/\r\n|\r|\n/).forEach(function (raw) {
            var m = /^\s*(File|Title)(\d+)\s*=\s*(.*?)\s*$/i.exec(raw);
            if (!m) return;
            (m[1].toLowerCase() === 'file' ? files : titles)[m[2]] = m[3];
        });
        return Object.keys(files)
            .sort(function (a, b) { return a - b; })
            .map(function (n) {
                return { ref: files[n], title: titles[n] || baseName(files[n]), group: '', logo: '' };
            });
    }

    function baseName(ref) {
        var p = String(ref).split('?')[0].split('#')[0].replace(/\\/g, '/').replace(/\/+$/, '');
        var seg = p.split('/');
        var last = seg[seg.length - 1] || String(ref);
        try { return decodeURIComponent(last); } catch (e) { return last; }
    }

    /* → { hls: true } for a manifest AVPlay should get as it is, otherwise
     *   { entries: [{ ref, title, group, logo }] }. */
    function parse(text) {
        var s = String(text || '').replace(/^﻿/, '');
        if (isHls(s)) return { hls: true };
        if (/^\s*\[playlist\]/i.test(s)) return { entries: parsePls(s) };
        return { entries: parseM3u(s) };
    }

    /* Entry groups in first-seen order, with how many entries each has.
     * Entries without a group are counted under ''. */
    function groups(entries) {
        var order = [], count = {};
        entries.forEach(function (e) {
            var g = e.group || '';
            if (!(g in count)) { count[g] = 0; order.push(g); }
            count[g]++;
        });
        return order.map(function (g) { return { name: g, count: count[g] }; });
    }

    /* Is this URL a playlist to read first rather than hand to AVPlay?  The
     * extension says so, or an IPTV panel's `type=m3u` / `output=m3u8`
     * query, which is how most of them serve the list. */
    function isPlaylistUrl(url) {
        var s = String(url || '');
        if (/\.(m3u8?|pls)(?:[?#]|$)/i.test(s)) return true;
        return /^https?:/i.test(s) && /[?&](?:type|output)=m3u/i.test(s);
    }

    /* A relative reference against the URL the list was read from.  null
     * when it can't be resolved — a drive path (C:\Music\…) written by a
     * desktop player points at a disk the TV has never seen. */
    function resolveUrl(ref, base) {
        if (/^[a-z]:[\\\/]/i.test(ref)) return null;
        if (/^[a-z][a-z0-9+.-]+:/i.test(ref)) return ref;
        try { return new URL(ref.replace(/\\/g, '/'), base).href; }
        catch (e) { return null; }
    }

    /* What an HLS manifest says about the stream, for the debug log and for
     * the player (issue #255).  A master playlist lists the qualities
     * (variants) and the audio renditions; a media playlist lists the
     * segments, and those tell what the TV really has to open: MPEG-TS, or
     * fragmented MP4 (an #EXT-X-MAP line), which older sets turn down. */
    function hlsAttrs(s) {
        var out = {}, re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, m;
        while ((m = re.exec(s))) out[m[1].toLowerCase()] = m[2].replace(/^"|"$/g, '');
        return out;
    }
    function refExt(ref) {
        var m = /\.([A-Za-z0-9]{1,5})$/.exec(String(ref || '').split(/[?#]/)[0]);
        return m ? m[1].toLowerCase() : '';
    }
    function hlsInfo(text) {
        var info = { master: false, version: 0, variants: [], audio: [], maxHeight: 0,
                     segments: 0, segExt: '', map: false, mapExt: '', key: '', target: 0 };
        var pending = null;
        String(text || '').split(/\r?\n/).forEach(function (line) {
            line = line.trim();
            if (!line) return;
            var rest = line.slice(line.indexOf(':') + 1), a, r;
            if (/^#EXT-X-VERSION:/.test(line)) info.version = parseInt(rest, 10) || 0;
            else if (/^#EXT-X-TARGETDURATION:/.test(line)) info.target = parseInt(rest, 10) || 0;
            else if (/^#EXT-X-STREAM-INF:/.test(line)) {
                a = hlsAttrs(rest);
                r = /^(\d+)x(\d+)$/i.exec(a.resolution || '');
                pending = { bandwidth: parseInt(a.bandwidth, 10) || 0, width: r ? +r[1] : 0, height: r ? +r[2] : 0,
                            codecs: a.codecs || '', range: a['video-range'] || '', frameRate: a['frame-rate'] || '', uri: '' };
                info.master = true;
            } else if (/^#EXT-X-MEDIA:/.test(line)) {
                a = hlsAttrs(rest);
                info.master = true;
                if (/^audio$/i.test(a.type || '') && a.uri) info.audio.push({ uri: a.uri, language: a.language || '', name: a.name || '' });
            } else if (/^#EXT-X-MAP:/.test(line)) {
                info.map = true;
                info.mapExt = refExt(hlsAttrs(rest).uri);
            } else if (/^#EXT-X-KEY:/.test(line)) {
                a = hlsAttrs(rest);
                if (a.method && !/^none$/i.test(a.method)) info.key = a.method;
            } else if (line.charAt(0) !== '#') {
                if (pending) {
                    pending.uri = line;
                    info.variants.push(pending);
                    if (pending.height > info.maxHeight) info.maxHeight = pending.height;
                    pending = null;
                } else if (!info.master) {
                    info.segments++;
                    if (!info.segExt) info.segExt = refExt(line);
                }
            }
        });
        return info;
    }
    /* The same as lines for the debug log.  No addresses: they can carry a
     * token, and the log is posted in an issue. */
    function hlsSummary(info) {
        var v = info.version ? ' v' + info.version : '';
        if (!info.master) {
            var kind = info.map ? 'fragmented MP4' : info.segExt === 'ts' ? 'MPEG-TS'
                     : /^(aac|mp3|ac3|ec3)$/.test(info.segExt) ? 'packed audio' : 'unknown container';
            return ['HLS media playlist' + v + ': ' + info.segments + ' segments, ' + kind +
                    ' (.' + (info.segExt || '?') + (info.map ? ', EXT-X-MAP .' + (info.mapExt || '?') : ', no EXT-X-MAP') + ')' +
                    ', target ' + info.target + ' s, ' + (info.key ? 'key ' + info.key : 'not encrypted')];
        }
        var out = ['HLS master playlist' + v + ': ' + info.variants.length + ' variants' +
                   (info.maxHeight ? ', up to ' + info.maxHeight + 'p' : '') + ', ' + info.audio.length + ' audio renditions'];
        info.variants.slice(0, 12).forEach(function (x) {
            out.push('  ' + (x.width ? x.width + 'x' + x.height : 'no resolution') + ' ' + Math.round(x.bandwidth / 1000) + ' kbit/s ' +
                     (x.codecs || 'no codecs') + (x.range ? ' ' + x.range : '') + (x.frameRate ? ' ' + x.frameRate + ' fps' : ''));
        });
        return out;
    }

    /* True for the kind of HLS stream the player of a 2019 Samsung set was
     * seen to refuse at its lowest quality (issue #255): every quality is
     * HEVC, and the segments are fragmented MP4.  master is the hlsInfo of
     * the master playlist, medias those of the playlists behind it that
     * were read.  Anything not known counts as no: the app then shows its
     * general message. */
    function hlsHevcFmp4(master, medias) {
        if (!master || !master.variants || !master.variants.length) return false;
        var hevc = master.variants.every(function (v) {
            return /(^|,)\s*(hev1|hvc1|dvh1|dvhe)\./i.test(v.codecs || '');
        });
        return hevc && (medias || []).some(function (m) { return !!(m && m.map); });
    }

    /* Text as the playlist filter compares it (issues #122, #132): lower
     * case, without accents, and with the Cyrillic letters that look like
     * Latin ones read as those Latin ones.  A Russian keyboard on the TV
     * was seen typing "Белар" as Б, Latin e, л, Latin a, Latin p, which
     * matched no channel; folded, both sides spell the same.  The
     * lookalikes are the ones a layout could plausibly swap, upper case
     * included (Т, Н, М, В, К are only alike as capitals). */
    var LOOKALIKES = { 'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o',
                       'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x',
                       'і': 'i', 'ј': 'j', 'ѕ': 's' };
    function foldText(s) {
        s = String(s).toLowerCase();
        try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
        s = s.replace(/[авекмнорстухіјѕ]/g, function (c) { return LOOKALIKES[c]; });
        return s.trim();
    }

    return { parse: parse, groups: groups, isPlaylistUrl: isPlaylistUrl, resolveUrl: resolveUrl,
             foldText: foldText, hlsInfo: hlsInfo, hlsSummary: hlsSummary,
             hlsHevcFmp4: hlsHevcFmp4 };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Playlist;
