/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* breadcrumb.js — where a list is, as "Servers › Synology › Video" instead
 * of the raw path (issue #226).
 *
 * Each list module writes its path into #browse-path as it always did: a
 * Windows share as \\nas\Media\Video, a USB folder as
 * /opt/media/USBDriveA1/Films, a WebDAV folder as a URL.  format() turns
 * any of those into the same trail; app.js shows that in place of the path.
 *
 * ES5 on purpose, like the rest of the app.
 */
var Breadcrumb = (function () {
    'use strict';

    var SEP = ' \u203a ';       // ›

    /* Where Tizen mounts things, which says nothing to the person reading. */
    var MOUNTS = [['opt', 'usr', 'home', 'owner', 'media'], ['opt', 'usr', 'media'], ['opt', 'media']];

    function decode(part) {
        try { return decodeURIComponent(part); } catch (e) { return part; }
    }

    /* The parts of a path, outermost first.  [] for text that is no path:
     * a message such as "Connecting…" has no slash in it. */
    function parts(path) {
        var s = String(path === null || path === undefined ? '' : path).replace(/^\s+|\s+$/g, '');
        if (!/[\\/]/.test(s)) return [];
        var url = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
        if (url) s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[?#].*$/, '');
        var out = s.split(/[\\/]+/).filter(function (p) { return p !== ''; });
        if (url) out = out.map(decode);
        for (var m = 0; m < MOUNTS.length; m++) {
            var mount = MOUNTS[m], hit = out.length >= mount.length;
            for (var i = 0; hit && i < mount.length; i++) hit = out[i] === mount[i];
            if (hit) { out = out.slice(mount.length); break; }
        }
        return out;
    }

    /* The trail above a list titled `title`.  The folder the list is of is
     * the title already, so it is left off the end.  Text that is no path
     * comes back as it is. */
    function format(path, title) {
        var s = String(path === null || path === undefined ? '' : path).replace(/^\s+|\s+$/g, '');
        if (!/[\\/]/.test(s)) return s;
        var p = parts(s);
        if (p.length && title && p[p.length - 1] === String(title).replace(/^\s+|\s+$/g, '')) p.pop();
        return p.join(SEP);
    }

    return { parts: parts, format: format, SEP: SEP };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Breadcrumb;
