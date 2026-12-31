/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Debug telemetry — every line goes to the browser console, and optionally
 * to a PC listener as well.
 *
 * The console is the one that needs no setup: Apps2Samsung → Installed apps →
 * Debug puts the app in debug mode and opens chrome://inspect, and inspecting
 * it from there gives a real DevTools console with these lines in it, live,
 * filterable, on any machine that can reach the TV.  Nothing to configure,
 * nothing to keep running, and it works even when the network path to a
 * listener doesn't.  Lines are tagged [vlctv] so they're one filter away from
 * whatever else the WebView is saying.
 *
 * The HTTP POSTs are still there for capturing a session without DevTools
 * attached.  That half is configured under Settings → Debug logging,
 * persisted in localStorage, and ships DISABLED — the console output does
 * not depend on it.
 *
 * The last MAX_LINES lines are also kept in memory, so Settings → Debug
 * logging → Save debug log to USB can write out what happened after the
 * fact, with no listener running (issue #126; backup.js does the writing).
 *
 * That memory goes when the app does, so a crash left nothing to send in
 * (issue #273).  The newest lines are therefore also written to
 * localStorage as they are logged, and a session that did not end by being
 * closed or put in the background is kept at the next start: Settings →
 * Debug logging then offers to save it.
 */

var Debug = (function () {
    var CFG_KEY = 'vlctv_debug_v1';
    var startTs = Date.now();
    var seq     = 0;

    function loadCfg() {
        try {
            var c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
            return { enabled: !!c.enabled, host: c.host || '', port: c.port || 9999 };
        } catch (e) {
            return { enabled: false, host: '', port: 9999 };
        }
    }
    var cfg = loadCfg();

    var MAX_LINES = 2000;        // ~200 KB at most; hours at the usual rate
    var lines     = [];
    var dropped   = 0;
    var startedAt = new Date();

    /* ── The log that outlives a crash ─────────────────────────────────
     *
     * Written line by line and at once: an app that hangs never reaches a
     * timer again, and the lines just before are the ones that matter.
     * A session keeps its newest KEEP_CHUNKS chunks of KEEP_CHUNK_LINES
     * lines.
     *
     * Four slots.  A session writes into one; at the next start it is kept
     * if it ended unexpectedly, and the new session takes a free slot.  A
     * session that ended as it should is written over.  The last
     * KEEP_CRASHES sessions that ended unexpectedly stay there to be saved:
     * with one, a second crash, or a session the TV ended without a word,
     * took the place of the crash that was being asked about (issue #273).
     *
     * Where it is written matters.  localStorage looks written at once,
     * but the browser engine puts it on disk later: five seconds after the
     * first change, and then at most once a minute.  An app the TV ends
     * loses everything since, which is how the log of a crash a minute and
     * a half into a session ended at its fifth second (issue #273).  So on
     * a TV the lines go to files in the app's own folder, one line added
     * at a time, and localStorage is only what is left where there is no
     * such folder. */
    var KEEP_KEY         = 'vlctv_debuglog_v1';
    var KEEP_FILE        = 'wgt-private/tessel-debuglog';
    var KEEP_CHUNK_LINES = 50;
    var KEEP_CHUNKS      = 12;
    var KEEP_LINE_CHARS  = 600;
    var KEEP_SLOTS       = ['a', 'b', 'c', 'd'];
    var KEEP_CRASHES     = 3;

    var keep = { on: false, store: null, slot: 'a', meta: null, chunk: 0, buf: [] };
    var crashed = [];            // { started, lines } of the sessions that ended unexpectedly, oldest first

    function chunkKey(slot, n) { return KEEP_KEY + '_' + slot + '_' + n; }
    function wipeSlot(slot) {
        var prefix = KEEP_KEY + '_' + slot + '_', gone = [];
        for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k && k.indexOf(prefix) === 0) gone.push(k);
        }
        for (var g = 0; g < gone.length; g++) localStorage.removeItem(gone[g]);
    }
    /* Both stores: readMeta / writeMeta, wipe(slot) before a session takes
     * it, empty(slot, n) before chunk n is begun, write(slot, n, lines)
     * after a line was added to it, read(slot, n) → its lines. */
    function localStore() {
        return {
            name: 'localStorage',
            readMeta:  function () { return JSON.parse(localStorage.getItem(KEEP_KEY) || 'null'); },
            writeMeta: function (m) { localStorage.setItem(KEEP_KEY, JSON.stringify(m)); },
            wipe:      wipeSlot,
            empty:     function (slot, n) { localStorage.removeItem(chunkKey(slot, n)); },
            write:     function (slot, n, buf) { localStorage.setItem(chunkKey(slot, n), JSON.stringify(buf)); },
            read:      function (slot, n) { return JSON.parse(localStorage.getItem(chunkKey(slot, n)) || '[]'); }
        };
    }
    /* A file is opened, written and closed for every line: what is closed
     * is with the system, and stays when the app is ended.  A session's
     * chunks go round over KEEP_CHUNKS + 1 files, so nothing needs
     * deleting: a chunk empties its file as it begins. */
    function fileStore() {
        var fs = tizen.filesystem;
        function put(path, mode, text) {
            var h = fs.openFile(path, mode);
            try { h.writeString(text); } finally { h.close(); }
        }
        function get(path) {
            var h = fs.openFile(path, 'r');
            try { return h.readString(); } finally { h.close(); }
        }
        function chunkPath(slot, n) { return KEEP_FILE + '-' + slot + '-' + (n % (KEEP_CHUNKS + 1)) + '.txt'; }
        return {
            name: 'file',
            readMeta:  function () { try { return JSON.parse(get(KEEP_FILE + '.json')); } catch (e) { return null; } },
            writeMeta: function (m) { put(KEEP_FILE + '.json', 'w', JSON.stringify(m)); },
            wipe:      function () {},
            empty:     function (slot, n) { put(chunkPath(slot, n), 'w', ''); },
            write:     function (slot, n, buf) {
                put(chunkPath(slot, n), 'a', buf[buf.length - 1].replace(/[\r\n]+/g, ' ') + '\n');
            },
            read:      function (slot, n) {
                var text = get(chunkPath(slot, n));
                return text ? text.split('\n').filter(function (l) { return l !== ''; }) : [];
            }
        };
    }
    /* The files where they can be written and read back, which is tried
     * rather than assumed. */
    function pickStore() {
        try {
            if (typeof tizen !== 'undefined' && tizen.filesystem &&
                typeof tizen.filesystem.openFile === 'function') {
                var files = fileStore();
                var meta = files.readMeta();
                files.writeMeta(meta && typeof meta === 'object' ? meta : {});
                if (files.readMeta()) {
                    // What an earlier version left in localStorage.
                    try { wipeSlot('a'); wipeSlot('b'); localStorage.removeItem(KEEP_KEY); } catch (e) {}
                    return files;
                }
            }
        } catch (e) {}
        return localStore();
    }
    function writeMeta() { keep.store.writeMeta(keep.meta); }
    function readSlot(slot, info) {
        var out = [];
        for (var n = info.first || 0; n <= (info.last || 0); n++) {
            var part;
            try { part = keep.store.read(slot, n) || []; } catch (e) { part = []; }
            for (var i = 0; i < part.length; i++) out.push(String(part[i]));
        }
        return out;
    }
    function startKeeping() {
        try {
            keep.store = pickStore();
            var meta = null;
            try { meta = keep.store.readMeta(); } catch (e) {}
            if (!meta || typeof meta !== 'object') meta = {};
            var cur = KEEP_SLOTS.indexOf(meta.cur) >= 0 ? meta.cur : 'a';
            // Newest first.  meta.crash is how a version with one slot for it wrote it.
            var listed = Array.isArray(meta.crashes) ? meta.crashes : (meta.crash ? [meta.crash] : []);
            var last = meta[cur];
            if (last && !last.clean) listed = [cur].concat(listed);
            var held = [];
            for (var c = 0; c < listed.length && held.length < KEEP_CRASHES; c++) {
                var s = listed[c];
                if (KEEP_SLOTS.indexOf(s) < 0 || held.indexOf(s) >= 0 || !meta[s]) continue;
                if (s === cur && (!last || last.clean)) continue;
                var kept = readSlot(s, meta[s]);
                if (!kept.length) continue;
                held.push(s);
                crashed.unshift({ started: meta[s].started || '', lines: kept });
            }
            var slot = KEEP_SLOTS.filter(function (x) { return held.indexOf(x) < 0; })[0];
            keep.store.wipe(slot);
            keep.meta = { cur: slot, crashes: held };
            for (var h = 0; h < held.length; h++) keep.meta[held[h]] = meta[held[h]];
            keep.meta[slot] = { started: startedAt.toISOString(), clean: false, first: 0, last: 0 };
            keep.slot = slot;
            keep.store.empty(slot, 0);
            writeMeta();
            keep.on = true;
        } catch (e) {
            keep.on = false;     // nowhere to write, or it is full: the log stays in memory only
        }
    }
    function keepLine(line) {
        if (!keep.on) return;
        try {
            if (keep.buf.length >= KEEP_CHUNK_LINES) {
                keep.buf = [];
                keep.chunk++;
                var info = keep.meta[keep.slot];
                keep.store.empty(keep.slot, keep.chunk);
                info.last = keep.chunk;
                if (keep.chunk - info.first >= KEEP_CHUNKS) {
                    keep.store.empty(keep.slot, info.first);
                    info.first++;
                }
                writeMeta();
            }
            keep.buf.push(line.length > KEEP_LINE_CHARS ? line.slice(0, KEEP_LINE_CHARS) + '…' : line);
            keep.store.write(keep.slot, keep.chunk, keep.buf);
        } catch (e) {
            keep.on = false;
        }
    }
    /* Whether the session, were it to end now, ended as it should: closed
     * by the viewer, or in the background, where the TV may end it at any
     * moment.  False again once it is back on screen. */
    function endsCleanly(clean) {
        if (!keep.on || keep.meta[keep.slot].clean === !!clean) return;
        keep.meta[keep.slot].clean = !!clean;
        try { writeMeta(); } catch (e) {}
    }
    startKeeping();

    /* Whether the POST half has somewhere to go.  The console half is always
     * on: it costs nothing when no inspector is attached, and having to go
     * and enable something before the interesting thing happens again is
     * exactly what makes a bug hard to catch. */
    function active() { return cfg.enabled && !!cfg.host; }
    function url()    { return 'http://' + cfg.host + ':' + cfg.port + '/'; }

    function ts() {
        var t = (Date.now() - startTs) / 1000;
        return '[' + t.toFixed(3) + ']';
    }

    function send(tag, msg) {
        seq++;
        var payload = ts() + ' #' + seq + ' [' + tag + '] ' +
                      (typeof msg === 'string' ? msg : JSON.stringify(msg));

        lines.push(payload);
        keepLine(payload);
        // Trim in chunks rather than a shift per line once the buffer is full.
        if (lines.length > MAX_LINES + 200) {
            dropped += lines.length - MAX_LINES;
            lines.splice(0, lines.length - MAX_LINES);
        }

        /* DevTools first, so a line still lands there when the POST path is
         * off or the listener has gone away.  console.error for the tags that
         * mean something went wrong, so they keep DevTools' red styling and
         * its error filter. */
        try {
            var out = (tag === 'ERROR' || tag === 'WARN' ||
                       tag === 'JSERR' || tag === 'JSREJECT')
                ? console.error : console.log;
            out.call(console, '[vlctv]' + payload);
        } catch (e) {}

        if (!active()) return;
        var dest = url();
        if (typeof NetworkAccess !== 'undefined' && !NetworkAccess.allows(dest)) return;
        try {
            var x = new XMLHttpRequest();
            x.open('POST', dest, true);
            x.setRequestHeader('Content-Type', 'text/plain');
            x.send(payload);
        } catch (e) {
            try {
                var img = new Image();
                img.src = dest + '?msg=' + encodeURIComponent(payload) + '&_=' + Date.now();
            } catch (e2) {}
        }
    }

    /* Convenience helpers — every "category" gets its own short tag */
    function info (m) { send('INFO',   m); }
    function warn (m) { send('WARN',   m); }
    function error(m) { send('ERROR',  m); }
    function view (m) { send('VIEW',   m); }
    function action(m){ send('ACTION', m); }
    function player(m){ send('PLAYER', m); }
    function browse(m){ send('BROWSE', m); }
    function key   (m){ send('KEY',    m); }
    /* What the app asks of the internet and of its own service: tmdb.js,
     * online-subs.js, url-drop.js and server.js.  They called this before
     * it existed, so none of their lines were written (issue #226). */
    function net   (m){ send('NET',    m); }

    /* Update + persist the endpoint config (called by the settings form). */
    function configure(c) {
        cfg = {
            enabled: !!(c && c.enabled),
            host: (c && c.host) ? String(c.host).trim() : '',
            port: (c && parseInt(c.port, 10)) || 9999
        };
        try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
    }
    function getConfig() { return { enabled: cfg.enabled, host: cfg.host, port: cfg.port }; }

    /* The log so far as one text: a header with what `info` says about the
     * build and the TV, then the lines as they went to the console, oldest
     * first.  The timestamps are seconds since the app started, which the
     * header gives as a clock time. */
    function exportText(info) {
        var head = ['Tessel debug log',
                    'exported: ' + new Date().toISOString(),
                    'started:  ' + startedAt.toISOString() + ' (line timestamps count seconds from then)'];
        for (var k in info) if (info[k]) head.push(k + ': ' + info[k]);
        head.push('lines: ' + lines.length + (dropped ? ' (' + dropped + ' earlier lines dropped)' : ''));
        return head.join('\n') + '\n\n' + lines.join('\n') + '\n';
    }
    function lineCount() { return lines.length; }

    /* How much memory is left, for a line in the log: the TV's own count
     * and the script heap.  An app the TV ends for want of memory leaves
     * nothing else behind to tell (issue #273).  '' where neither is told. */
    function memory() {
        var parts = [], mb = 1048576;
        try {
            var free = tizen.systeminfo.getAvailableMemory(), all = tizen.systeminfo.getTotalMemory();
            if (free >= 0) parts.push('free ' + Math.round(free / mb) + (all > 0 ? ' of ' + Math.round(all / mb) : '') + ' MB');
        } catch (e) {}
        try {
            var heap = performance.memory.usedJSHeapSize;
            if (heap > 0) parts.push('heap ' + Math.round(heap / mb) + ' MB');
        } catch (e) {}
        return parts.length ? 'mem ' + parts.join(', ') : '';
    }

    /* The sessions that ended unexpectedly, if any are kept: when the
     * newest started (ISO), how many lines and sessions there are, and
     * their last lines as a text like exportText's, oldest session first
     * so that the text ends on the newest crash. */
    function crashLog() {
        if (!crashed.length) return null;
        var total = 0;
        for (var i = 0; i < crashed.length; i++) total += crashed[i].lines.length;
        return { started: crashed[crashed.length - 1].started, lines: total, sessions: crashed.length };
    }
    function exportCrashText(info) {
        if (!crashed.length) return '';
        var k, newest = crashed[crashed.length - 1];
        if (crashed.length === 1) {
            var head = ['Tessel debug log of a session that ended unexpectedly',
                        'exported: ' + new Date().toISOString(),
                        'started:  ' + newest.started + ' (line timestamps count seconds from then)'];
            for (k in info) if (info[k]) head.push(k + ': ' + info[k]);
            head.push('lines: ' + newest.lines.length + ' (the last ones before it ended)');
            return head.join('\n') + '\n\n' + newest.lines.join('\n') + '\n';
        }
        var top = ['Tessel debug log of the last ' + crashed.length + ' sessions that ended unexpectedly, oldest first',
                   'exported: ' + new Date().toISOString()];
        for (k in info) if (info[k]) top.push(k + ': ' + info[k]);
        var out = top.join('\n') + '\n';
        for (var i = 0; i < crashed.length; i++) {
            out += '\n=== session started ' + crashed[i].started + ' (line timestamps count seconds from then), ' +
                   crashed[i].lines.length + ' lines, the last ones before it ended ===\n\n' +
                   crashed[i].lines.join('\n') + '\n';
        }
        return out;
    }

    /* debug.js loads before i18n.js; the form is wired once the page has
     * parsed, when I18n is there — except in the Node tests. */
    function tr(key, english) { return (typeof I18n !== 'undefined') ? I18n.t(key) : english; }

    /* Wire the Settings form (toggle + IP + port + Save). */
    function wireForm() {
        var save = document.getElementById('dbg-save');
        if (!save) return;
        var hostEl = document.getElementById('dbg-host');
        var portEl = document.getElementById('dbg-port');
        var enBtn  = document.getElementById('dbg-enabled');
        var enVal  = document.getElementById('dbg-enabled-val');
        if (hostEl) hostEl.value = cfg.host || '';
        if (portEl) portEl.value = cfg.port || 9999;
        var enState = cfg.enabled;
        function paint() { if (enVal) enVal.textContent = enState ? tr('common.on', 'On') : tr('common.off', 'Off'); }
        paint();
        if (enBtn) enBtn.addEventListener('click', function () { enState = !enState; paint(); });
        save.addEventListener('click', function () {
            configure({ enabled: enState,
                        host: hostEl ? hostEl.value : '',
                        port: portEl ? portEl.value : 9999 });
            if (typeof UI !== 'undefined' && UI.toast) UI.toast(tr('dbg.saved', 'Debug settings saved'));
            if (active()) send('INFO', 'debug logging enabled from settings → ' + url());
        });
    }
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', wireForm);
    else
        wireForm();

    /* Capture unhandled JS errors automatically */
    window.addEventListener('error', function (ev) {
        send('JSERR',
             (ev.message || '?') + ' @ ' + (ev.filename || '?') + ':' + ev.lineno);
    });
    window.addEventListener('unhandledrejection', function (ev) {
        send('JSREJECT',
             ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason));
    });

    /* In the background the TV ends the app when it wants the memory, and
     * that is no crash. */
    try {
        document.addEventListener('visibilitychange', function () { endsCleanly(!!document.hidden); });
        window.addEventListener('pagehide',     function () { endsCleanly(true); });
        window.addEventListener('beforeunload', function () { endsCleanly(true); });
    } catch (e) {}

    /* Boot banner — confirms the app loaded + the build it's from (only sent
     * when logging is enabled and an endpoint is set). */
    send('BOOT',
         'Tessel starting; UA=' + navigator.userAgent +
         '; href=' + location.href +
         '; log kept in ' + (keep.on ? keep.store.name : 'memory only') +
         (typeof DurableStore !== 'undefined' ? '; ' + DurableStore.status() : ''));

    return {
        send: send,
        info: info, warn: warn, error: error,
        view: view, action: action,
        player: player, browse: browse, key: key, net: net,
        configure: configure, getConfig: getConfig,
        exportText: exportText, lineCount: lineCount, memory: memory,
        crashLog: crashLog, exportCrashText: exportCrashText, endsCleanly: endsCleanly,
        get enabled() { return cfg.enabled; }
    };
})();

// Ignored by the Tizen/browser build; lets Node tests check what goes where.
if (typeof module !== 'undefined' && module.exports) module.exports = Debug;
