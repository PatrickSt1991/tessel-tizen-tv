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
    // Drives where the web layer went quiet and the service answered: their
    // folders go to the service straight away from then on.
    var viaService = {};

    function bare(p) { return String(p || '').replace(/^file:\/\//, '').replace(/\/+$/, ''); }
    /* '/opt/media/USBDriveA1' for anything on that drive, '' otherwise. */
    function driveRoot(p) {
        var s = bare(p);
        if (s.indexOf(MOUNTS) !== 0) return '';
        var name = s.slice(MOUNTS.length).split('/')[0];
        return name ? MOUNTS + name : '';
    }
    function handles(p) { return !!driveRoot(p); }
    function remember(p) { var r = driveRoot(p); if (r) viaService[r] = true; }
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

    function getJson(url, cb) {
        var x = new XMLHttpRequest();
        x.open('GET', url, true);
        x.timeout = 30000;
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
        if (typeof SMB === 'undefined' || !SMB.ensureService) { failed(new Error('no background service')); return; }
        SMB.ensureService(function (err) {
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
    function ready(cb) {
        if (typeof SMB === 'undefined' || !SMB.ensureService) { cb(new Error('no background service')); return; }
        SMB.ensureService(function (err) { cb(err || null); });
    }

    return {
        isFileUrl: isFileUrl,
        pathOf:   pathOf,
        ready:    ready,
        handles:  handles,
        known:    known,
        remember: remember,
        dir:      dir,
        list:     list
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = DriveService;
