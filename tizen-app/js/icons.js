/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* icons.js — one set of outline icons, drawn as inline SVG (issue #226).
 *
 * The app used four kinds of icon side by side: Unicode glyphs (★ ♥ ⚙),
 * words (URL, USB, LAN), colour emoji (📁 🎬 🔀) and media symbols.  Emoji
 * look different on every Tizen version, and some sets have none at all.
 * These are drawn by the page itself, in the colour of the text around
 * them, so they are the same everywhere and follow the focus style.
 *
 * The shapes are from Lucide (https://lucide.dev), ISC licence:
 *   Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022
 *   as part of Feather (MIT).  All other copyright (c) for Lucide are held
 *   by Lucide Contributors 2022.
 *   Permission to use, copy, modify, and/or distribute this software for
 *   any purpose with or without fee is hereby granted, provided that the
 *   above copyright notice and this permission notice appear in all copies.
 *
 * Markup asks for one with data-icon="name".  The lists are built in half a
 * dozen modules that each put a glyph in <span class="icon">; watch() swaps
 * those glyphs for the drawing as the rows arrive, so none of the modules
 * (or their tests, which read the rows as text) had to learn the set.
 *
 * ES5 on purpose, like the rest of the app.
 */
var Icons = (function () {
    'use strict';

    var SHAPES = {
        'folder':       '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
        'film':         '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
        'music':        '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
        'image':        '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
        'file':         '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
        'file-text':    '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
        'list':         '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
        'server':       '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/>',
        'hard-drive':   '<path d="M22 12H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M6 16h.01"/><path d="M10 16h.01"/>',
        'globe':        '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
        'heart':        '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
        'star':         '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>',
        'clock':        '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
        'sliders':      '<path d="M21 4h-7"/><path d="M10 4H3"/><path d="M21 12h-9"/><path d="M8 12H3"/><path d="M21 20h-5"/><path d="M12 20H3"/><path d="M14 2v4"/><path d="M8 10v4"/><path d="M16 18v4"/>',
        'check':        '<path d="M20 6 9 17l-5-5"/>',
        'info':         '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
        'alert':        '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
        'more':         '<path d="M5 12h.01"/><path d="M12 12h.01"/><path d="M19 12h.01"/>',
        'up-level':     '<path d="M9 14 4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
        'back-10':      '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
        'refresh':      '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
        'search':       '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        'plus':         '<path d="M5 12h14"/><path d="M12 5v14"/>',
        'play':         '<path d="M6 3l14 9-14 9V3z"/>',
        'pause':        '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
        'shuffle':      '<path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/>',
        'chevron-right': '<path d="m9 18 6-6-6-6"/>',
        'skip-back':    '<path d="M19 20 9 12l10-8v16z"/><path d="M5 19V5"/>',
        'skip-forward': '<path d="m5 4 10 8-10 8V4z"/><path d="M19 5v14"/>',
        'rewind':       '<path d="M11 19l-9-7 9-7v14z"/><path d="M22 19l-9-7 9-7v14z"/>',
        'fast-forward': '<path d="M13 19l9-7-9-7v14z"/><path d="M2 19l9-7-9-7v14z"/>',
        'repeat':       '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
        'stop':         '<rect width="14" height="14" x="5" y="5" rx="2"/>',
        'captions':     '<rect width="18" height="14" x="3" y="5" rx="2" ry="2"/><path d="M7 15h4"/><path d="M15 15h2"/><path d="M7 11h2"/><path d="M13 11h4"/>',
        'gauge':        '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
        'aspect':       '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
        'smartphone':   '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>'
    };

    /* The glyphs the list modules use, and the drawing that replaces each. */
    var GLYPHS = {
        '📁': 'folder', '🎬': 'film', '🎵': 'music', '📷': 'image', '📄': 'file-text',
        '📋': 'list', '▫': 'file', '💾': 'hard-drive', '★': 'star', '♥': 'heart',
        '✓': 'check', '↩': 'up-level', '↻': 'refresh', '🔍': 'search', '+': 'plus',
        '!': 'alert', 'i': 'info', '…': 'more', '▶': 'play', '🔀': 'shuffle'
    };

    /* Which elements hold a glyph that stands for an icon. */
    var SLOTS = '.icon, .glyph, .fav-mark, .saved-mark';

    function has(name) { return Object.prototype.hasOwnProperty.call(SHAPES, name); }
    function forGlyph(glyph) {
        var g = String(glyph || '').replace(/^\s+|\s+$/g, '');
        return Object.prototype.hasOwnProperty.call(GLYPHS, g) ? GLYPHS[g] : null;
    }

    /* The markup of one icon; '' for a name that is not in the set. */
    function svg(name) {
        if (!has(name)) return '';
        return '<svg class="ic ic-' + name + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
               'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
               'aria-hidden="true" focusable="false">' + SHAPES[name] + '</svg>';
    }

    function node(name) {
        var box = document.createElement('span');
        box.innerHTML = svg(name);
        return box.firstChild;
    }

    /* Put the drawing where el has a glyph or asks for one by name.  The
     * glyph is the element's first child; a picture a row gets later (a
     * channel logo, a film's thumbnail) comes after it and stays. */
    function fill(el) {
        var asked = el.getAttribute('data-icon');
        if (asked) {
            if (has(asked) && !el.firstChild) el.appendChild(node(asked));
            return;
        }
        var first = el.firstChild;
        if (!first || first.nodeType !== 3) return;
        var name = forGlyph(first.nodeValue);
        if (name) el.replaceChild(node(name), first);
    }

    function decorate(root) {
        if (!root || !root.querySelectorAll) return;
        if (root.matches && root.matches(SLOTS + ', [data-icon]')) fill(root);
        var els = root.querySelectorAll(SLOTS + ', [data-icon]');
        for (var i = 0; i < els.length; i++) fill(els[i]);
    }

    /* Keep a list decorated as its rows come and go. */
    function watch(list) {
        if (!list) return;
        decorate(list);
        if (typeof MutationObserver === 'undefined') return;
        new MutationObserver(function (changes) {
            for (var c = 0; c < changes.length; c++) {
                var added = changes[c].addedNodes;
                for (var a = 0; a < added.length; a++) {
                    var n = added[a];
                    if (n.nodeType === 1) decorate(n);
                    // A glyph written into a slot that already existed.
                    else if (n.nodeType === 3 && n.parentNode && n.parentNode.matches &&
                             n.parentNode.matches(SLOTS)) fill(n.parentNode);
                }
            }
        }).observe(list, { childList: true, subtree: true });
    }

    return {
        svg: svg,
        has: has,
        forGlyph: forGlyph,
        names: function () { return Object.keys(SHAPES); },
        glyphs: function () { return Object.keys(GLYPHS); },
        decorate: decorate,
        watch: watch
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Icons;
