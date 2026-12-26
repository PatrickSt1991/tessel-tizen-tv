/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* hls-ways.js: the ways to play an HLS stream from the web, and which one
 * to try next when the TV refuses it (issue #255).
 *
 *   direct       the TV's own player (AVPlay) on the address itself
 *   server       the paired transcode server reads the stream and hands the
 *                TV the same video and audio as MPEG-TS, which AVPlay takes:
 *                full quality, 2160p included
 *   mse          the TV's browser engine, with HLS.js (hls-fallback.js): no
 *                server needed, Full HD at most on the older sets
 *   server-h264  the server re-encodes the video to H.264, 1080p at most:
 *                for a TV that takes the stream in no other form
 *
 * They are tried in that order, the server ones only with a server that
 * knows web streams.  The way that played is remembered per host, so the
 * next channel from the same source starts there instead of failing its way
 * down the list again; a remembered way that stops working is forgotten.
 *
 * This file only decides.  app.js opens what it says, player.js plays it.
 *
 * ES5 on purpose, like the rest of the app. */

var HlsWays = (function () {
    'use strict';

    var KEY = 'vlctv_hls_ways_v1';
    var ORDER = ['direct', 'server', 'mse', 'server-h264'];
    var MAX_HOSTS = 40;         // remembered hosts, oldest dropped first
    var MAX_REOPENS = 2;        // of a way that played and then broke off

    /* An http(s) address whose path ends in .m3u8 (or .m3u). */
    function isWebHls(uri) {
        var s = String(uri || '');
        if (!/^https?:\/\//i.test(s)) return false;
        return /\.m3u8?$/i.test(s.split(/[?#]/)[0]);
    }
    function hostOf(uri) {
        var m = /^https?:\/\/([^\/?#]+)/i.exec(String(uri || ''));
        return m ? m[1].replace(/^[^@]*@/, '').toLowerCase() : '';
    }

    function create(storage) {
        function load() {
            var v = null;
            try { v = JSON.parse((storage && storage.getItem(KEY)) || '[]'); } catch (e) {}
            if (!Array.isArray(v)) return [];
            return v.filter(function (e) {
                return e && typeof e.host === 'string' && e.host && ORDER.indexOf(e.way) > 0;
            });
        }
        function save(list) {
            try { storage && storage.setItem(KEY, JSON.stringify(list.slice(-MAX_HOSTS))); } catch (e) {}
        }
        function remembered(host) {
            var list = load();
            for (var i = 0; i < list.length; i++) if (list[i].host === host) return list[i].way;
            return '';
        }
        function forget(host) {
            var list = load(), kept = list.filter(function (e) { return e.host !== host; });
            if (kept.length !== list.length) save(kept);
        }
        function remember(host, way) {
            if (!host || ORDER.indexOf(way) <= 0) return;
            if (remembered(host) === way) return;
            var kept = load().filter(function (e) { return e.host !== host; });
            kept.push({ host: host, way: way });
            save(kept);
        }

        /* The chain for one address, or null when it is not a web HLS
         * stream (ours to leave alone).  canServer: a paired transcode
         * server that plays web streams. */
        function begin(uri, canServer) {
            if (!isWebHls(uri)) return null;
            var ways = ORDER.filter(function (w) { return canServer || w.indexOf('server') !== 0; });
            var host = hostOf(uri);
            var start = remembered(host);
            if (ways.indexOf(start) < 0) start = ways[0];
            return { uri: uri, host: host, ways: ways, way: start, tried: {}, directError: '',
                     reopens: 0, pending: false, noted: false };
        }

        /* The way in use failed with `text`; played says whether it had
         * shown anything.  Answers one of
         *   null             not ours: handle the error as any other
         *   { ignore: true } an echo of the way before, already dealt with
         *   { next: way }    open the address again this way
         *   { reopen: way }  it played and broke off: once more the same way
         *   { give: text }   nothing left; text is the error to show
         */
        function failed(chain, text, played) {
            if (!chain) return null;
            if (chain.pending) return { ignore: true };
            text = String(text || '');
            var way = chain.way;
            if (played) {
                // A stream that was playing: a connection, not a refusal.
                // The TV's own player has its own handling for that.
                if (way === 'direct') return null;
                if (chain.reopens >= MAX_REOPENS) return { give: text };
                chain.reopens++;
                chain.pending = true;
                return { reopen: way };
            }
            // Directly, only a refusal of the stream itself moves on: a wrong
            // address or a dead network fails every other way just the same.
            if (way === 'direct' && !/NOT_SUPPORTED/i.test(text)) return null;
            if (way === 'direct') chain.directError = text;
            chain.tried[way] = true;
            if (remembered(chain.host) === way) forget(chain.host);
            for (var i = 0; i < chain.ways.length; i++) {
                if (!chain.tried[chain.ways[i]]) {
                    chain.way = chain.ways[i];
                    chain.reopens = 0;
                    chain.pending = true;
                    return { next: chain.way };
                }
            }
            // The refusal of the TV's own player says most about the stream.
            return { give: chain.directError || text };
        }

        /* app.js has handed the chain's way to the player. */
        function opened(chain) { if (chain) chain.pending = false; }

        /* The way in use is showing the stream. */
        function played(chain) {
            if (!chain || chain.noted) return;
            chain.noted = true;
            if (chain.way === 'direct') forget(chain.host);
            else remember(chain.host, chain.way);
        }

        return { begin: begin, failed: failed, opened: opened, played: played,
                 remembered: remembered, forget: forget };
    }

    var api = create(typeof localStorage !== 'undefined' ? localStorage : null);
    api.create = create;
    api.isWebHls = isWebHls;
    api.hostOf = hostOf;
    api.ORDER = ORDER;
    api.KEY = KEY;
    return api;
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = HlsWays;
