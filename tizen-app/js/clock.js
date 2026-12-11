/* clock.js — the time of day, on the home screen and in the player's top
 * bar (issue #227).
 *
 * Every element with class "clock" shows it.  12 or 24 hours follows the
 * TV's own setting where Tizen tells us, and the language's habit elsewhere.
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

    /* Tizen's time format reads "h:m:s ap" on a 12-hour TV and "H:m:s" on a
     * 24-hour one.  Off a TV, ask the language. */
    function usesTwelveHour(tizenApi, language) {
        try {
            if (tizenApi && tizenApi.time && tizenApi.time.getTimeFormat)
                return /ap/i.test(String(tizenApi.time.getTimeFormat()));
        } catch (e) {}
        try {
            return new Intl.DateTimeFormat(language || undefined, { hour: 'numeric' })
                .resolvedOptions().hour12 === true;
        } catch (e2) {}
        return false;
    }

    /* Milliseconds until the minute turns over, and a little past it so the
     * new minute is certainly there. */
    function untilNextMinute(date) {
        return 60000 - (date.getSeconds() * 1000 + date.getMilliseconds()) + 50;
    }

    function tick() {
        var now = new Date();
        var twelve = usesTwelveHour(typeof tizen !== 'undefined' ? tizen : null,
                                    typeof navigator !== 'undefined' ? navigator.language : '');
        var text = format(now, twelve);
        var els = document.querySelectorAll('.clock');
        for (var i = 0; i < els.length; i++)
            if (els[i].textContent !== text) els[i].textContent = text;
        timer = setTimeout(tick, untilNextMinute(now));
    }

    function start() {
        if (timer) clearTimeout(timer);
        tick();
    }

    return {
        format: format,
        usesTwelveHour: usesTwelveHour,
        untilNextMinute: untilNextMinute,
        start: start
    };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = Clock;
