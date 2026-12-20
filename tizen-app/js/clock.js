/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* clock.js — the time of day, on the home screen and in the player's top
 * bar (issue #227).
 *
 * Every element with class "clock" shows it.  12 or 24 hours is the habit
 * of the app's language, unless Settings → Time format says which.
 *
 * Not tizen.time.getTimeFormat(): it gives the pattern of the system's
 * locale, not what the TV's own clock shows, and a set with German menus
 * and a 24-hour clock answered with a 12-hour pattern (issue #226).  What
 * it says is written to the debug log once, for the next report.
 *
 * One timer, set to fire as the minute turns over.
 *
 * ES5 on purpose, like the rest of the app.
 */
var Clock = (function () {
    'use strict';

    var timer = null;

    function two(n) { return (n < 10 ? '0' : '') + n; }

    /* "20:15", or "8:15 PM" on a 12-hour clock. */
    function format(date, twelveHour) {
        var h = date.getHours(), m = two(date.getMinutes());
        if (!twelveHour) return two(h) + ':' + m;
        return (h % 12 || 12) + ':' + m + (h < 12 ? ' AM' : ' PM');
    }

    /* The locale to ask: the app's language, in the system's variant of
     * it when they are the same language ("en" and "en-GB" → "en-GB",
     * where the clock has 24 hours). */
    function localeFor(appLanguage, systemLanguage) {
        var app = String(appLanguage || ''), sys = String(systemLanguage || '');
        if (!app) return sys;
        if (sys && sys.split('-')[0].toLowerCase() === app.split('-')[0].toLowerCase() &&
            sys.length > app.length) return sys;
        return app;
    }

    /* mode: '12', '24', or anything else for the language's habit. */
    function usesTwelveHour(mode, language) {
        if (mode === '12') return true;
        if (mode === '24') return false;
        try {
            return new Intl.DateTimeFormat(language || undefined, { hour: 'numeric' })
                .resolvedOptions().hour12 === true;
        } catch (e) {}
        return false;
    }

    /* As the app is set up right now. */
    function twelveHour() {
        var mode = typeof Settings !== 'undefined' ? Settings.get('timeFormat') : 'auto';
        return usesTwelveHour(mode, localeFor(typeof I18n !== 'undefined' ? I18n.current() : '',
                                              typeof navigator !== 'undefined' ? navigator.language : ''));
    }
    function now(date) { return format(date || new Date(), twelveHour()); }

    /* Milliseconds until the minute turns over, and a little past it so the
     * new minute is certainly there. */
    function untilNextMinute(date) {
        return 60000 - (date.getSeconds() * 1000 + date.getMilliseconds()) + 50;
    }

    function draw() {
        var text = now();
        var els = document.querySelectorAll('.clock');
        for (var i = 0; i < els.length; i++)
            if (els[i].textContent !== text) els[i].textContent = text;
    }
    function tick() {
        draw();
        timer = setTimeout(tick, untilNextMinute(new Date()));
    }

    function logWhatTheTvSays() {
        if (typeof Debug === 'undefined' || !Debug.send) return;
        var tv = '(no tizen.time)';
        try { if (typeof tizen !== 'undefined' && tizen.time) tv = JSON.stringify(tizen.time.getTimeFormat()); }
        catch (e) { tv = 'error: ' + e.message; }
        Debug.send('CLOCK', 'tizen time format ' + tv +
                   ', system language ' + (typeof navigator !== 'undefined' ? navigator.language : '?') +
                   ', app language ' + (typeof I18n !== 'undefined' ? I18n.current() : '?') +
                   ', setting ' + (typeof Settings !== 'undefined' ? Settings.get('timeFormat') : '?') +
                   ' → ' + (twelveHour() ? '12 h' : '24 h'));
    }

    function start() {
        if (timer) clearTimeout(timer);
        logWhatTheTvSays();
        tick();
    }

    return {
        format: format,
        localeFor: localeFor,
        usesTwelveHour: usesTwelveHour,
        twelveHour: twelveHour,
        now: now,
        untilNextMinute: untilNextMinute,
        redraw: draw,        // the setting changed
        start: start
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Clock;
