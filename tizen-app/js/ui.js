/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Focus management + view switching + toast.
 *
 * Focus model: every "focusable" widget has tabindex (or is a <button>/<input>);
 * we manage focus manually because TV WebKit's default focus + arrow-key nav is
 * unreliable.  Each view declares its focus order via DOM order of elements
 * matching the per-view selector. */

var UI = (function () {
    var currentView = null;
    var focusable = [];
    var focusIdx  = 0;

    var FOCUSABLE_SELECTOR =
        'button, input, [tabindex="0"], .tile, .ctrl, .preset, ' +
        '.browse-list li, .track-section li:not(.muted)';

    /* Where the cursor was in a view marked data-remember-focus, by view id.
     * Coming back to that view puts it there again instead of on the
     * data-focus element: Back out of Settings lands on the Settings tile,
     * not on Recently Played (issue #174). */
    var lastFocus = {};
    /* Where the cursor last was inside the view on screen.  A question
     * drawn over the view (Continue / Start over) holds the cursor when
     * the view is left, and the view then had nothing to remember: it
     * came back with the cursor where it was the time before (issue
     * #226). */
    var viewFocus = null;

    /* The remembered element when it can still take the cursor, else null. */
    function usable(el) {
        return el && el.offsetParent !== null && !el.classList.contains('hidden') ? el : null;
    }

    function showView(id) {
        if (currentView && currentView.hasAttribute && currentView.hasAttribute('data-remember-focus')) {
            var was = currentView.querySelector('.focused') ||
                      (viewFocus && currentView.contains(viewFocus) ? viewFocus : null);
            if (was) lastFocus[currentView.id] = was;
        }
        var views = document.querySelectorAll('.view');
        for (var i = 0; i < views.length; i++) views[i].classList.add('hidden');
        var v = document.getElementById(id);
        if (!v) return;
        v.classList.remove('hidden');
        currentView = v;
        // Before the cursor is placed: the home screen fills its Continue
        // watching row here, and the first card is where the cursor starts.
        for (var w = 0; w < viewWatchers.length; w++) viewWatchers[w](id);
        refreshFocusables();
        // A marked element that is hidden (the Recently Played tile with
        // the list switched off, issue #142) doesn't take the cursor.
        var marked = v.querySelectorAll('[data-focus]'), initial = null;
        for (var m = 0; m < marked.length && !initial; m++)
            if (!marked[m].classList.contains('hidden') && marked[m].offsetParent !== null) initial = marked[m];
        var target = usable(lastFocus[id]) || initial || firstWidget();
        // Nothing here can take the cursor (the player before its controls
        // come up): take it off the view just hidden, or OK would still
        // activate a row of a list that is no longer on screen (issue #178).
        if (target) focusOn(target); else clearFocus();
    }

    function clearFocus() {
        var prev = document.querySelectorAll('.focused');
        for (var p = 0; p < prev.length; p++) prev[p].classList.remove('focused');
    }

    /* The first focusable that isn't a text field.  A view that opened on
     * a field opened the on-screen keyboard with it on older firmware: the
     * playlist's filter field sits first in the browse view, so every
     * group of channels came up behind the keyboard (issue #126).  A view
     * that should start on a field says so with data-focus. */
    function firstWidget() {
        for (var i = 0; i < focusable.length; i++)
            if (focusable[i].tagName !== 'INPUT') return focusable[i];
        return null;
    }

    function refreshFocusables() {
        /* Scope focusables to whichever modal/overlay is currently visible,
         * falling back to currentView for the normal case.  Without this the
         * picker (#picker) and other body-level overlays would never appear
         * in the focusable list because currentView.querySelectorAll can't
         * reach them. */
        var picker    = document.getElementById('picker');
        var trackMenu = document.getElementById('track-menu');
        var errorOv   = document.getElementById('error-overlay');
        var moreMenu  = document.getElementById('more-menu');
        var fileInfo  = document.getElementById('file-info');

        var scope = currentView;
        if (picker    && !picker.classList.contains('hidden'))    scope = picker;
        else if (errorOv   && !errorOv.classList.contains('hidden')) scope = errorOv;
        else if (trackMenu && !trackMenu.classList.contains('hidden')) scope = trackMenu;
        else if (moreMenu  && !moreMenu.classList.contains('hidden'))  scope = moreMenu;
        // INFO is drawn over the player: Left from Close went to a button
        // of the controls under it (issue #226).
        else if (fileInfo  && !fileInfo.classList.contains('hidden'))  scope = fileInfo;

        focusable = scope
            ? Array.prototype.slice.call(scope.querySelectorAll(FOCUSABLE_SELECTOR))
            : [];
        focusable = focusable.filter(function (el) {
            return !el.classList.contains('hidden') && el.offsetParent !== null;
        });
    }

    /* Called with a view's id every time it is shown. */
    var viewWatchers = [];
    function onView(fn) { viewWatchers.push(fn); }

    /* Called with the element every time the cursor lands on one: the
     * details panel beside a folder list follows it (js/media-meta.js). */
    var focusWatchers = [];
    function onFocus(fn) { focusWatchers.push(fn); }

    function focusOn(el) {
        if (!el) return;
        // Clear .focused from everywhere, not just current focusables, so the
        // class doesn't leak across overlays.
        clearFocus();
        el.classList.add('focused');
        if (currentView && currentView.contains && currentView.contains(el)) viewFocus = el;
        for (var w = 0; w < focusWatchers.length; w++) focusWatchers[w](el);
        // Leaving a text field takes the on-screen keyboard down with it.  A
        // list row can't hold DOM focus itself, so without this the field
        // kept it (and the keyboard) while the cursor was visibly on a row,
        // and OK went to the keyboard instead of the row (issue #126).
        var active = document.activeElement;
        if (active && active !== el && active.tagName === 'INPUT') {
            try { active.blur(); } catch (e) {}
        }
        // A text field takes the cursor locked: a read-only field does not
        // raise the on-screen keyboard, whatever the firmware makes of the
        // use.keypad.without.useraction metadata.  OK unlocks it (app.js,
        // issue #174).
        if (el.tagName === 'INPUT' && active !== el) el.readOnly = true;
        // focus() scrolls the row into view by itself, to the middle in some
        // browsers, so the 'edge' scrolling below goes by where the list was.
        var list = el.parentNode;
        var scrolledTo = list ? list.scrollTop : 0;
        el.focus({ preventScroll: false });
        // A list row can't take DOM focus, so a button the cursor just left
        // kept it, and its :focus style with it: Close in the CC menu stayed
        // lit while the cursor was back on a track (issue #196).
        var still = document.activeElement;
        if (still && still !== el && still !== document.body && still.blur) {
            try { still.blur(); } catch (e) {}
        }
        focusIdx = focusable.indexOf(el);
        if (focusIdx < 0) focusIdx = 0;

        // A row of a scrolling list goes to the middle of the list, as far
        // as the list's ends allow.  Not scrollIntoView({ block: 'center' }):
        // Tizen 4.0 takes any options object as alignToTop.  With Settings →
        // Scrolling in lists on 'edge' the list waits until the cursor gets
        // to its top or bottom row instead (issue #200).
        if (list && /auto|scroll/.test(getComputedStyle(list).overflowY)) {
            var top = el.getBoundingClientRect().top - list.getBoundingClientRect().top
                    - list.clientTop + list.scrollTop;
            var edge = typeof Settings !== 'undefined' && Settings.get('listScroll') === 'edge';
            list.scrollTop = edge
                ? edgeScrollTop(top, el.offsetHeight, list.clientHeight, list.scrollHeight, scrolledTo)
                : centredScrollTop(top, el.offsetHeight, list.clientHeight, list.scrollHeight);
            return;
        }
        // Generic "scroll into view" so settings rows / picker items / etc.
        // always stay visible when navigated to.  The first row of a
        // section brings its heading along: going back up to the first
        // audio track left "Audio" scrolled out of the CC menu (issue #200).
        var show = el, head = headingOf(el), box = scrollerOf(el);
        // In the CC menu the scrolling is done here, in one step and only
        // as far as needed.  scrollIntoView animates, and on Tizen 4.0 it
        // takes the options for alignToTop, so the menu was seen bouncing
        // when the cursor wrapped round (issue #200).
        if (box && el.closest && el.closest('.track-menu')) {
            var b = box.getBoundingClientRect(), base = box.scrollTop - b.top - box.clientTop;
            box.scrollTop = nearestScrollTop((head || el).getBoundingClientRect().top + base,
                                             el.getBoundingClientRect().bottom + base,
                                             box.clientHeight, box.scrollTop);
            return;
        }
        // What a row shows under itself cannot take the cursor (the Ko-fi
        // picture, the address for the keys), so the list never scrolled
        // to it: it comes into view with its row (issue #226).
        var under = el.nextElementSibling;
        if (box && under && under.classList.contains('support-block') && under.offsetParent !== null) {
            var bb = box.getBoundingClientRect(), off = box.scrollTop - bb.top - box.clientTop;
            box.scrollTop = nearestScrollTop(el.getBoundingClientRect().top + off,
                                             under.getBoundingClientRect().bottom + off,
                                             box.clientHeight, box.scrollTop);
            return;
        }
        if (head && box && head.getBoundingClientRect().top < box.getBoundingClientRect().top) show = head;
        try { show.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {}
    }

    /* The heading right above the list el is the first row of, or null. */
    function headingOf(el) {
        var list = el.parentNode;
        var head = !el.previousElementSibling && list && list.previousElementSibling;
        return head && /^H[1-6]$/.test(head.tagName) ? head : null;
    }
    /* The nearest ancestor that scrolls, or null. */
    function scrollerOf(el) {
        for (var p = el.parentNode; p && p.nodeType === 1; p = p.parentNode)
            if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
        return null;
    }

    /* Put the cursor on row of a list just drawn (default: the first row). */
    function focusInList(list, row) {
        refreshFocusables();
        // Not on Play all / Shuffle all: those are buttons above the list
        // now, and a list starts with the cursor on its first entry.
        var first = list.firstElementChild;
        while (!row && first && first.classList && first.classList.contains('folder-play') &&
               first.nextElementSibling) first = first.nextElementSibling;
        focusOn(row || first);
    }

    /* Return the scrollTop that puts a row (offset top, height) in the
     * middle of a list view px high and content px long, clamped to the
     * scroll range. */
    function centredScrollTop(top, height, view, content) {
        var t = top + height / 2 - view / 2;
        return Math.round(Math.max(0, Math.min(t, content - view)));
    }

    /* Return the scrollTop that brings content from top to bottom (px from
     * the start of the content) into a view px high now at scrollTop,
     * moving no further than needed.  Something taller than the view shows
     * its top. */
    function nearestScrollTop(top, bottom, view, scrollTop) {
        if (top < scrollTop) return Math.max(0, Math.round(top));
        if (bottom > scrollTop + view) return Math.max(0, Math.round(Math.min(top, bottom - view)));
        return scrollTop;
    }

    /* Up or Down in a menu of count entries with the cursor on entry at:
     * the entry before or after it in the menu's own order, round to the
     * other end from the first and the last.  wrapped says it went round. */
    function menuStep(at, count, dir) {
        if (count < 1) return { index: -1, wrapped: false };
        if (at < 0) return { index: 0, wrapped: false };
        var to = at + (dir === 'up' ? -1 : 1);
        if (to < 0) return { index: count - 1, wrapped: true };
        if (to >= count) return { index: 0, wrapped: true };
        return { index: to, wrapped: false };
    }

    /* Return the scrollTop that leaves a list scrolled to `current` alone
     * while the row (offset top, height) is in view, and otherwise moves it
     * just far enough to show the row at the edge it went out by.  A row
     * more than a step away, like the file a folder opens on, is centred
     * instead: it would land on the bottom edge with nothing below it. */
    function edgeScrollTop(top, height, view, content, current) {
        var above = current - top;                       // px cut off at the top
        var below = top + height - (current + view);     // … and at the bottom
        if (above <= 0 && below <= 0) return current;
        if (Math.max(above, below) > height * 1.5)
            return centredScrollTop(top, height, view, content);
        var t = above > 0 ? top : top + height - view;
        return Math.round(Math.max(0, Math.min(t, content - view)));
    }

    /* Geometric next-element search by direction.  Returns true if focus
     * moved geometrically, false otherwise.
     *
     * A candidate has to lie wholly past the focused element's edge, not just
     * have its centre past it: a full-width field sits "left of" a button
     * below it by centre, which made Left jump from the URL field down to
     * Play (issue #115).  Among those, one that shares a row (Left/Right) or
     * column (Up/Down) with the focused element beats one that doesn't.
     *
     * At an edge, a plain list or row wraps round (last entry → first); a
     * grid, like the URL screen's buttons and chips, stops there.
     *
     * Up and Down in a menu (the pickers, the CC menu) do not go by
     * geometry at all: a menu is one column, walked in its own order.
     * When `noWrap` is set, returns false without touching focus instead —
     * useful for callers that want to scroll a container instead. */
    var EDGE_SLACK = 8;   // px two neighbours' borders/shadows may overlap by

    function moveFocus(dir, noWrap) {
        refreshFocusables();
        if (!focusable.length) return false;
        var current = document.querySelector('.focused') || focusable[focusIdx] || focusable[0];
        var cr = current.getBoundingClientRect();
        var vertical = dir === 'up' || dir === 'down';

        // Distance from the focused element's edge in `d`'s direction to the
        // near edge of r; negative when r isn't past it.
        function gapTowards(d, r) {
            switch (d) {
                case 'up':    return cr.top - r.bottom;
                case 'down':  return r.top - cr.bottom;
                case 'left':  return cr.left - r.right;
                default:      return r.left - cr.right;
            }
        }
        // How far r sits off the focused element's row/column: 0 when they
        // overlap across the direction of travel.
        function offAxis(r) {
            return vertical
                ? Math.max(0, r.left - cr.right, cr.left - r.right)
                : Math.max(0, r.top - cr.bottom, cr.top - r.bottom);
        }
        function centreOffset(r) {
            return vertical
                ? Math.abs((r.left + r.right) / 2 - (cr.left + cr.right) / 2)
                : Math.abs((r.top + r.bottom) / 2 - (cr.top + cr.bottom) / 2);
        }

        // A menu is one column whatever the widths, so Up and Down walk it
        // in its own order and go round at the ends.  By geometry a row
        // scrolled out of the list still had a place on the page: Up from
        // Cancel landed on the last row in view, not the last of the list,
        // and Down from it halfway down the languages (issue #200).
        var menu = vertical && current.closest ? current.closest('.picker, .track-menu') : null;
        if (menu) {
            // Only what is in the menu: INFO is drawn over the player, whose
            // controls are in the list as well.
            var rows = focusable.filter(function (el) { return menu.contains(el); });
            var step = menuStep(rows.indexOf(current), rows.length, dir);
            if (step.wrapped && noWrap) return false;
            var to = rows[step.index];
            if (to && to !== current) focusOn(to);
            return !step.wrapped;
        }

        var best = null, bestScore = Infinity;
        for (var i = 0; i < focusable.length; i++) {
            var el = focusable[i]; if (el === current) continue;
            var r = el.getBoundingClientRect();
            var gap = gapTowards(dir, r);
            if (gap < -EDGE_SLACK) continue;
            var off = offAxis(r);
            var score = (off > 0 ? 1e6 : 0) + Math.max(0, gap) + off * 2 + centreOffset(r) * 0.5;
            if (score < bestScore) { bestScore = score; best = el; }
        }

        if (best) { focusOn(best); return true; }
        if (noWrap) return false;

        // Wrap to the far end, but only in a plain list or row: every element
        // has to straddle the focused one's centre line.  (Overlapping isn't
        // enough — everything overlaps a full-width field.)
        var back = { up: 'down', down: 'up', left: 'right', right: 'left' }[dir];
        var mid = vertical ? (cr.left + cr.right) / 2 : (cr.top + cr.bottom) / 2;
        var wrap = null, wrapGap = -Infinity;
        for (var j = 0; j < focusable.length; j++) {
            var w = focusable[j]; if (w === current) continue;
            var wr = w.getBoundingClientRect();
            if (vertical ? (wr.left > mid || wr.right < mid) : (wr.top > mid || wr.bottom < mid)) return false;
            var g = gapTowards(back, wr);
            if (g > wrapGap) { wrapGap = g; wrap = w; }
        }
        if (wrap) focusOn(wrap);
        return false;
    }

    function activateFocused() {
        /* Look anywhere — picker / track menu / error overlay live outside
         * the current view but still own focus when visible. */
        var el = document.querySelector('.focused');
        if (!el) return false;
        if (el.tagName === 'INPUT') return false;
        el.click();
        return true;
    }

    /* Move focus to the previous/next focusable in DOM order, cycling.
     * Used by the player OSD: Up/Down should walk through the row of round
     * controls regardless of geometry (they're side-by-side, so moveFocus()'s
     * directional search wouldn't find them on Up/Down). */
    function moveFocusCyclic(delta) {
        refreshFocusables();
        if (!focusable.length) return;
        var current = document.querySelector('.focused') ||
                      focusable[focusIdx] || focusable[0];
        var i = focusable.indexOf(current);
        if (i < 0) i = 0;
        var next = focusable[(i + delta + focusable.length) % focusable.length];
        focusOn(next);
    }

    /* Toast: brief on-screen message. */
    var toastTimer = null;
    function toast(msg) {
        var t = document.getElementById('toast');
        t.textContent = msg;
        t.classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.classList.add('hidden'); }, 2000);
    }

    /* A picker (the pop-up list of choices) is on screen.  The browsers'
     * own Back handlers leave Back to the app then, which closes it,
     * instead of going a folder up underneath it. */
    function pickerOpen() {
        var p = document.getElementById('picker');
        return !!p && !p.classList.contains('hidden');
    }

    return {
        pickerOpen:        pickerOpen,
        showView:          showView,
        focusOn:           focusOn,
        onFocus:           onFocus,
        onView:            onView,
        focusInList:       focusInList,
        centredScrollTop:  centredScrollTop,
        edgeScrollTop:     edgeScrollTop,
        nearestScrollTop:  nearestScrollTop,
        menuStep:          menuStep,
        moveFocus:         moveFocus,
        moveFocusCyclic:   moveFocusCyclic,
        activateFocused:   activateFocused,
        refreshFocusables: refreshFocusables,
        toast:             toast,
        get currentView() { return currentView; }
    };
})();

// Ignored by the Tizen/browser build; lets Node tests require these helpers.
if (typeof module !== 'undefined' && module.exports) module.exports = UI;
