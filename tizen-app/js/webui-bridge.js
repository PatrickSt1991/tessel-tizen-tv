/* webui-bridge.js — the TV's end of the web remote (service/webui.js).
 *
 * The phone page cannot play anything itself and cannot reach the TV's
 * AVPlay, so it queues a command in the service; this polls that queue while
 * the setting is on, runs what it finds, and reports back what is playing so
 * the page can draw the progress bar.
 *
 * Off by default: nothing polls, nothing is exposed, /webui answers 403 to a
 * phone until the setting is turned on and a key has been minted.
 *
 * ES5 on purpose, like the rest of the app. */
var WebUI = (function () {
    'use strict';

    var POLL_MS = 1200;
    var KEY_SETTING = 'webuiKey';

    var timer = null;
    var running = false;
    var lastError = '';

    function log(m) { if (typeof Debug !== 'undefined' && Debug.net) Debug.net('[webui] ' + m); }

    function base() {
        if (typeof SMB !== 'undefined' && SMB.getBase) {
            try { return SMB.getBase(); } catch (e) {}
        }
        return 'http://127.0.0.1:8127';
    }
    function enabled() {
        try { return !!Settings.get('webuiEnabled'); } catch (e) { return false; }
    }
    function key() {
        try { return Settings.get(KEY_SETTING) || ''; } catch (e) { return ''; }
    }
    /* Four digits, because it is typed into a phone or a TV browser by hand.
     * The service counts wrong keys and shuts the door after a burst of them,
     * which is what a short code needs (service/webui.js). */
    function genKey() {
        var n = 0;
        for (var i = 0; i < 4; i++) n = n * 10 + Math.floor(Math.random() * 10);
        return ('000' + n).slice(-4);
    }

    function getJson(path, cb) {
        var x = new XMLHttpRequest();
        try { x.open('GET', base() + path, true); } catch (e) { return cb(e); }
        x.timeout = 4000;
        x.onreadystatechange = function () {
            if (x.readyState !== 4) return;
            var d = null;
            try { d = JSON.parse(x.responseText); } catch (e) {}
            cb(x.status === 200 ? null : new Error('HTTP ' + x.status), d);
        };
        try { x.send(); } catch (e2) { cb(e2); }
    }
    function postJson(path, body, cb) {
        var x = new XMLHttpRequest();
        try { x.open('POST', base() + path, true); } catch (e) { return cb && cb(e); }
        x.timeout = 4000;
        x.setRequestHeader('Content-Type', 'application/json');
        x.onreadystatechange = function () {
            if (x.readyState !== 4) return;
            var d = null;
            try { d = JSON.parse(x.responseText); } catch (e) {}
            if (cb) cb(x.status === 200 ? null : new Error('HTTP ' + x.status), d);
        };
        try { x.send(JSON.stringify(body || {})); } catch (e2) { if (cb) cb(e2); }
    }

    /* ── what the remote may ask for ───────────────────────────────── */

    function titleOf(path) {
        var s = String(path || '').split('?')[0].split('/');
        return decodeURIComponent(s[s.length - 1] || '') || path;
    }

    function playUrl(arg) {
        var url = arg && arg.url;
        if (!url || typeof window.VlcApp === 'undefined') return;
        window.VlcApp.play('url', [{ uri: url, title: (arg.title || titleOf(url)) }], 0);
    }
    function playSmb(arg) {
        if (!arg || !arg.path || typeof SMB === 'undefined' || typeof window.VlcApp === 'undefined') return;
        SMB.ensureConnected(arg.srv || '', function (err) {
            if (err) { if (typeof UI !== 'undefined') UI.toast(err.message); return; }
            var uri = SMB.streamUrl(arg.path, arg.srv || '');
            window.VlcApp.play('smb', [{ uri: uri, title: arg.title || titleOf(arg.path) }], 0);
        });
    }
    function playDav(arg) {
        if (!arg || !arg.path || typeof WebDAV === 'undefined' || typeof window.VlcApp === 'undefined') return;
        WebDAV.ensureConnected(arg.srv || '', function (err) {
            if (err) { if (typeof UI !== 'undefined') UI.toast(err.message); return; }
            var uri = WebDAV.streamUrl(arg.path, arg.srv || '');
            window.VlcApp.play('webdav', [{ uri: uri, title: arg.title || titleOf(arg.path) }], 0);
        });
    }

    function run(cmd) {
        var arg = cmd.arg;
        log('cmd ' + cmd.cmd);
        switch (cmd.cmd) {
            case 'play':      playUrl(arg); break;
            case 'play-smb':  playSmb(arg); break;
            case 'play-dav':  playDav(arg); break;
            case 'toggle':    if (typeof Player !== 'undefined') Player.togglePause(); break;
            case 'pause':     if (typeof Player !== 'undefined') Player.pause(); break;
            case 'resume':    if (typeof Player !== 'undefined') Player.play(); break;
            case 'stop':      if (typeof Player !== 'undefined') Player.stop(); break;
            case 'seek':      if (typeof Player !== 'undefined') Player.seekRel(Number(arg) || 0); break;
            case 'home':      if (window.VlcApp) window.VlcApp.home(); break;
            case 'settings':  if (window.VlcApp) window.VlcApp.openSettings(); break;
            case 'toast':     if (typeof UI !== 'undefined') UI.toast(String(arg || '')); break;
        }
    }

    function report() {
        var title = '';
        var el = document.getElementById('osd-title');
        if (el) title = el.textContent || '';
        postJson('/webui/api/report', {
            state:    typeof Player !== 'undefined' ? Player.state() : 'NONE',
            title:    title,
            position: typeof Player !== 'undefined' ? Player.currentTime() : 0,
            duration: typeof Player !== 'undefined' ? Player.duration() : 0
        });
    }

    function tick() {
        if (!enabled() || !key()) { stop(); return; }
        getJson('/webui/api/poll', function (err, d) {
            if (!err && d && d.commands) d.commands.forEach(run);
            report();
            if (running) timer = setTimeout(tick, POLL_MS);
        });
    }

    /* ── public ────────────────────────────────────────────────────── */

    function start() {
        if (running) return;
        running = true;
        tick();
    }
    function stop() {
        running = false;
        if (timer) { clearTimeout(timer); timer = null; }
    }

    /* An update replaces the app, but the service the TV started earlier keeps
     * running with the routes of the build before it: /webui is not one of them
     * and the page would answer 404 for no visible reason.  The service lists
     * what it can do at /smb/ping, so ask there first.  cb(true) when the
     * service that answers is this build's; cb(false) when it is an older one;
     * cb(null) when nothing answers at all (then starting it is worth a try). */
    function supports(cb) {
        getJson('/smb/ping', function (err, d) {
            if (err || !d || !d.ok) return cb(null);
            var f = d.features;
            if (!f || typeof f.length !== 'number') return cb(false);   // before 1.50: no list at all
            cb(f.indexOf('webui') >= 0);
        });
    }
    function staleError() {
        var m = 'The TV is still running its previous background service.';
        if (typeof I18n !== 'undefined') m = I18n.t('webui.staleService');
        return new Error(m);
    }

    /* Nothing answers on the port: the same launch-and-wait the shares use
     * brings the service up (it starts on the TV's own request, no key needed). */
    function ensureService(cb) {
        if (typeof SMB === 'undefined' || !SMB.ensureService) return cb(null);
        try { SMB.ensureService(function (err) { cb(err || null); }); }
        catch (e) { cb(e); }
    }

    /* Mint a key and tell the service to accept it, then start answering.
     * cb(err, urls). */
    function arm(cb) {
        supports(function (ok) {
            if (ok === false) { if (cb) cb(staleError()); return; }
            if (ok === true) return mint(cb);
            ensureService(function (err) {
                if (err) { if (cb) cb(err); return; }
                supports(function (now) {
                    if (now === false) { if (cb) cb(staleError()); return; }
                    mint(cb);
                });
            });
        });
    }
    function mint(cb) {
        postKey(genKey(), true, cb);
    }
    /* Hand the service a key.  remember false keeps the one already in Settings,
     * so the links shown in Settings survive a restart of the app. */
    function postKey(k, remember, cb) {
        postJson('/webui/api/arm', { key: k }, function (err, d) {
            if (err) { if (cb) cb(err); return; }
            if (remember) Settings.set(KEY_SETTING, k);
            Settings.set('webuiEnabled', true);
            start();
            if (cb) cb(null, (d && d.urls) || []);
        });
    }

    /* Turn it off: nothing more is answered, and the key is dropped so the
     * links that were handed out stop working. */
    function disable() {
        Settings.set('webuiEnabled', false);
        Settings.set(KEY_SETTING, '');
        stop();
    }

    /* The address the phone opens, without the code: typing four digits beats
     * typing a key into a TV remote, so the code is shown on its own and the
     * page asks for it (service/webui-page.js). */
    function links() {
        if (!key()) return [];
        var out = [];
        if (typeof SMB !== 'undefined' && SMB.getBase) {
            try {
                var b = SMB.getBase();
                if (b && b.indexOf('127.0.0.1') < 0) out.push(b + '/webui');
            } catch (e) {}
        }
        out.push('http://127.0.0.1:8127/webui');
        return out;
    }

    function init() {
        if (!enabled()) return;
        if (typeof NetworkAccess !== 'undefined' && NetworkAccess.level() === 'none') return;
        // A key from a build before the four-digit code is not one this service
        // would accept: arm() checks the service first, then makes a new one.
        if (!/^[0-9]{4}$/.test(key())) { arm(function () {}); return; }
        // The service may have been replaced since the key was minted: it starts
        // empty, so arm again rather than polling a queue nobody fills.
        supports(function (ok) {
            // An older service still answers: nothing to arm, the page 404s
            // until the TV restarts and Settings will say so.
            if (ok === false) return;
            if (ok === true) return postKey(key(), false, function () {});
            ensureService(function (err) {
                if (err) { start(); return; }        // let tick() keep trying
                postKey(key(), false, function () {});
            });
        });
    }

    return { init: init, arm: arm, disable: disable, enabled: enabled, start: start,
             stop: stop, links: links, key: key };
})();

// Ignored by the Tizen/browser build; lets Node tests require these helpers.
if (typeof module !== 'undefined' && module.exports) module.exports = WebUI;
