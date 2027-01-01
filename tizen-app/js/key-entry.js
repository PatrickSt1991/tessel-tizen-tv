/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* key-entry.js: the TMDB and OpenSubtitles keys typed on a phone or PC
 * instead of with the remote (issue #226).
 *
 * The background service puts a small page on the home network for as long
 * as Settings asks for it (service.js, "API keys typed on a phone or PC").
 * The TV shows its address, as a QR code too, and six digits; the page takes
 * a key only with those digits.  What was sent is fetched from the service
 * here, over the port that answers this TV alone.  Nothing goes through the
 * internet: not the key, not the code.
 *
 * ES5 + XMLHttpRequest, like the rest of the app. */
var KeyEntry = (function () {
    'use strict';

    var TIMEOUT_MS = 8000;

    function base() {
        return (typeof SMB !== 'undefined' && SMB.serviceBase) ? SMB.serviceBase() : 'http://127.0.0.1:8127';
    }
    /* Six digits, not guessed from the clock where the TV can do better. */
    function newCode() {
        var n;
        try {
            var a = new Uint32Array(1);
            window.crypto.getRandomValues(a);
            n = a[0] % 1000000;
        } catch (e) { n = Math.floor(Math.random() * 1000000); }
        return ('000000' + n).slice(-6);
    }
    /* cb(err, body): the service's JSON answer. */
    function ask(method, path, body, cb) {
        var x;
        try {
            x = new XMLHttpRequest();
            x.open(method, base() + path, true);
        } catch (e) { cb(e); return; }
        x.timeout = TIMEOUT_MS;
        if (body) x.setRequestHeader('Content-Type', 'application/json');
        x.onload = function () {
            var json = null;
            try { json = JSON.parse(x.responseText); } catch (e) {}
            if (x.status >= 200 && x.status < 300 && json && json.ok) cb(null, json);
            // A service from before 1.68.0 has no such page.
            else cb(new Error((json && json.error) || ('HTTP ' + x.status)));
        };
        x.onerror   = function () { cb(new Error('service unreachable')); };
        x.ontimeout = function () { cb(new Error('service timed out')); };
        x.send(body ? JSON.stringify(body) : null);
    }

    /* The page's address with the code in it, for the QR code: scanned,
     * the page opens with the code filled in. */
    function withCode(url, code) { return url + '?c=' + code; }

    /* Put the page up.  texts: what the page says, in the app's language.
     * cb(err, { url, code }). */
    function open(texts, cb) {
        if (typeof SMB === 'undefined' || !SMB.ensureService) { cb(new Error('no background service')); return; }
        SMB.ensureService(function (err) {
            if (err) { cb(err); return; }
            var code = newCode();
            ask('POST', '/keys/open', { code: code, texts: texts || {} }, function (e, body) {
                if (e) { cb(e); return; }
                cb(null, { url: body.url, code: code });
            });
        });
    }
    /* cb(err, { open, ended, keys }): keys is { tmdb, osub } once, when
     * something was sent since the last poll; ended says why the page is
     * gone ('time', 'wrong', 'error'). */
    function poll(cb) { ask('GET', '/keys/poll', null, cb); }
    function close() { ask('POST', '/keys/close', {}, function () {}); }

    return { open: open, poll: poll, close: close, withCode: withCode, newCode: newCode };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = KeyEntry;
