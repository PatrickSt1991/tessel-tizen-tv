/* osd-format.js — what the player's bars say about the file, worked out
 * apart from the page so it can be tested (issue #226).
 *
 * ES5 on purpose, like the rest of the app.
 */
var OsdFormat = (function () {
    'use strict';

    /* "4K", "1080p" or "720p" for a picture of this size; '' below that or
     * when the size is not known.  By width as well as height: a 2.39:1
     * film is 1920×800 and still a 1080p file. */
    function resolution(width, height) {
        var w = Number(width) || 0, h = Number(height) || 0;
        if (w >= 3800 || h >= 2000) return '4K';
        if (w >= 1900 || h >= 1000) return '1080p';
        if (w >= 1260 || h >= 700)  return '720p';
        return '';
    }

    /* How long until the end, in ms of the clock on the wall: at 2× half
     * of what is left of the file.  0 for a stream without a length. */
    function remaining(timeMs, durMs, speed) {
        var t = Number(timeMs) || 0, d = Number(durMs) || 0, s = Number(speed);
        if (!(d > 0)) return 0;
        if (!(s > 0)) s = 1;
        return Math.max(0, d - t) / s;
    }

    /* Where the playhead is, 0 to 100; 0 when the length is unknown. */
    function percent(timeMs, durMs) {
        if (!(durMs > 0)) return 0;
        return Math.max(0, Math.min(100, ((Number(timeMs) || 0) / durMs) * 100));
    }

    return { resolution: resolution, remaining: remaining, percent: percent };
})();

// Ignored by the Tizen/browser build; lets Node tests drive the module.
if (typeof module !== 'undefined' && module.exports) module.exports = OsdFormat;
