/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* drive-service.js — a USB drive read through the background service
 * (issue #237).
 *
 * On an S95B an ext4 disk is listed by tizen.filesystem, but listFiles on it
 * never answers.  The service's Node fs reads the same mount, so the folder
 * is listed by the service instead, and its files are read and played over
 * the service's loopback port.  What comes back stands in for a Tizen File
 * where the rest of the app looks at one: name, fullPath, isDirectory,
 * isFile, fileSize, modified, parent, toURI() and listFiles(); viaService
 * marks it.  Its toURI() is an http URL, so the player, the subtitle reader
 * and readHead take it the way they take a file off a share. */
var DriveService = (function () {
    'use strict';

    var MOUNTS = '/opt/media/';
    // Drives whose folders go to the service straight away: 'quiet' where the
    // web layer went quiet and the service answered, 'fs' where the service
    // said beforehand that the drive is one the TV's file API hangs on.
    var viaService = {};
    // What the service said each drive is ('ext4', 'vfat', '' for unknown).
    var fsOf = {};
    // File systems the TV's listFiles never answers for (issue #237).
    var TV_CANT_LIST = /^ext[234]$/;
    // How long opening a folder waits to hear what the drive is.  The service
    // is started when the drives are listed, so it is usually there already.
    var ROUTE_WAIT_MS = 3000, FS_ANSWER_MS = 1500;
    // The service: '' not asked for yet, 'starting', 'up', 'down'.
    var service = '', waiting = [];
    function dbg(m) { if (typeof Debug !== 'undefined') Debug.browse(m); }

    function bare(p) { return String(p || '').replace(/^file:\/\//, '').replace(/\/+$/, ''); }
    /* '/opt/media/USBDriveA1' for anything on that drive, '' otherwise. */
    function driveRoot(p) {
        var s = bare(p);
        if (s.indexOf(MOUNTS) !== 0) return '';
        var name = s.slice(MOUNTS.length).split('/')[0];
        return name ? MOUNTS + name : '';
    }
    function handles(p) { return !!driveRoot(p); }
    function remember(p) { var r = driveRoot(p); if (r) viaService[r] = 'quiet'; }
    function known(p) { var r = driveRoot(p); return !!r && !!viaService[r]; }

    function base() {
        return (typeof SMB !== 'undefined' && SMB.serviceBase) ? SMB.serviceBase() : 'http://127.0.0.1:8127';
    }
    function fileUrl(path) { return base() + '/local/file?path=' + encodeURIComponent(path); }

    function entry(path, isDir, size, mtime) {
        var name = path.slice(path.lastIndexOf('/') + 1);
        var f = {
            viaService:  true,
            name:        name,
            fullPath:    path,
            path:        path.slice(0, path.length - name.length),
            isDirectory: !!isDir,
            isFile:      !isDir,
            fileSize:    isDir ? undefined : size,
            modified:    mtime ? new Date(mtime) : undefined,
            toURI:       function () { return isDir ? 'file://' + path : fileUrl(path); },
            listFiles:   function (ok, fail) { list(path, ok, fail); }
        };
        // Not above the top of the drive: Back goes to the list of drives there.
        var up = path.slice(0, path.lastIndexOf('/'));
        Object.defineProperty(f, 'parent', {
            enumerable: false,
            get: function () { return handles(up) && up !== MOUNTS.slice(0, -1) ? dir(up) : null; }
        });
        return f;
    }
    function dir(path) { return entry(bare(path), true); }

    function getJson(url, cb, timeoutMs) {
        var x = new XMLHttpRequest();
        x.open('GET', url, true);
        x.timeout = timeoutMs || 30000;
        x.onload = function () {
            var body = null;
            try { body = JSON.parse(x.responseText); } catch (e) {}
            if (x.status >= 200 && x.status < 300 && body && body.ok) cb(null, body);
            else cb(new Error((body && body.error) || ('HTTP ' + x.status)));
        };
        x.onerror   = function () { cb(new Error('service unreachable')); };
        x.ontimeout = function () { cb(new Error('service timed out')); };
        x.send();
    }

    function list(path, ok, fail) {
        path = bare(path);
        function failed(e) { if (typeof fail === 'function') fail(e); }
        if (!handles(path)) { failed(new Error('not a USB drive path')); return; }
        ready(function (err) {
            if (err) { failed(err); return; }
            getJson(base() + '/local/list?path=' + encodeURIComponent(path), function (e, body) {
                if (e) { failed(e); return; }
                ok((body.entries || []).map(function (x) {
                    return entry(path + '/' + x.name, x.dir, x.size, x.mtime);
                }));
            });
        });
    }

    /* A URL fileUrl() made, on any of the service's addresses. */
    function isFileUrl(u) {
        return /^http:\/\/(?:127\.0\.0\.1|localhost|\d+\.\d+\.\d+\.\d+):8127\/local\/file\?/.test(String(u || ''));
    }
    /* The drive path a fileUrl() names, '' for any other URL. */
    function pathOf(u) {
        if (!isFileUrl(u)) return '';
        var m = /[?&]path=([^&#]*)/.exec(String(u));
        var p = '';
        try { p = m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
        return handles(p) ? bare(p) : '';
    }
    /* cb(err) once the service answers, or can't be started.  One start at
     * a time: a second caller waits for the first one's answer. */
    function ready(cb) {
        if (typeof SMB === 'undefined' || !SMB.ensureService) { cb(new Error('no background service')); return; }
        waiting.push(cb);
        if (service === 'starting') return;
        service = 'starting';
        SMB.ensureService(function (err) {
            service = err ? 'down' : 'up';
            var all = waiting; waiting = [];
            all.forEach(function (w) { w(err || null); });
        });
    }

    /* Called when the list of drives shows a USB drive: the service is
     * started then, before any folder on the drive is asked of the TV.
     * Starting it takes calls into the TV, and those must not come after a
     * listFiles that hangs.  What was learned about the drives by asking is
     * asked again: another disk may be in the port now. */
    function prepare() {
        fsOf = {};
        Object.keys(viaService).forEach(function (r) { if (viaService[r] === 'fs') delete viaService[r]; });
        if (service !== 'starting') service = '';
        ready(function (err) { dbg('service for USB drives: ' + (err ? 'not started (' + err.message + ')' : 'up')); });
    }

    /* Who lists the folder at path: cb('service') or cb('tv').  The service
     * is asked what the drive is first; the TV gets it when that isn't one
     * of TV_CANT_LIST, or when the service doesn't say in time.  cb runs
     * at once where nothing has to be asked. */
    function route(path, cb) {
        var root = driveRoot(path);
        if (!root) { cb('tv'); return; }
        if (viaService[root]) { cb('service'); return; }
        if (fsOf[root] !== undefined || service === 'down') { cb('tv'); return; }
        if (typeof SMB === 'undefined' || !SMB.ensureService) { cb('tv'); return; }
        var done = false;
        var late = setTimeout(function () { dbg('  no word on what ' + root + ' is: the TV lists it'); finish('tv'); }, ROUTE_WAIT_MS);
        function finish(via) { if (done) return; done = true; clearTimeout(late); cb(via); }
        ready(function (err) {
            if (err) { finish('tv'); return; }
            getJson(base() + '/local/fs?path=' + encodeURIComponent(root), function (e, body) {
                // A service from before 1.52.2 has no /local/fs: not asked again.
                fsOf[root] = (!e && body && body.fs) || '';
                dbg('  ' + root + ' is ' + (fsOf[root] || 'unknown' + (e ? ' (' + e.message + ')' : '')));
                if (TV_CANT_LIST.test(fsOf[root])) viaService[root] = 'fs';
                finish(viaService[root] ? 'service' : 'tv');
            }, FS_ANSWER_MS);
        });
    }

    return {
        isFileUrl: isFileUrl,
        pathOf:   pathOf,
        ready:    ready,
        prepare:  prepare,
        route:    route,
        handles:  handles,
        known:    known,
        remember: remember,
        dir:      dir,
        list:     list
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = DriveService;
