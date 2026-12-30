/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Player wrapper — AVPlay first, HTML5 as fallback for local files.
 *
 * Backend selection:
 *   - All URLs (local + network) try Samsung AVPlay first.  AVPlay sees
 *     embedded audio + subtitle tracks in MKV / MP4 / TS / etc., supports
 *     HLS / DASH / RTSP, and uses the same hardware decoder.
 *   - For local files, we wire a fallback callback into avOpen().  If
 *     AVPlay can't open the file, prepareAsync rejects, the runtime
 *     listener fires onerror, or AVPlay reports PLAYING but never decodes
 *     a frame within 8 s, we silently swap to the HTML5 <video> element
 *     and replay from there.  Net result: every file that worked in HTML5
 *     before still works (just with an 8 s delay when AVPlay can't handle
 *     it), and any container AVPlay can decode gains track-switching for
 *     free.
 *   - Path normalization: AVPlay rejects `file://` URIs and wants a raw
 *     absolute filesystem path, percent-decoded.  Handled by avplayUrl().
 */

var Player = (function () {

    /* ── Backend dispatch ──────────────────────────────────────────────── */
    var BACKEND_NONE   = 'none';
    var BACKEND_AVPLAY = 'avplay';
    var BACKEND_HTML5  = 'html5';
    var backend = BACKEND_NONE;

    function isLocalUrl(url) {
        return /^file:\/\//.test(url) || /^\//.test(url);
    }
    function isMkvUrl(url) {
        var lower = String(url || '').toLowerCase().split('?')[0];
        return /\.mkv$/.test(lower);
    }
    /* Try AVPlay first for everything.  Local files get a fallback to
     * HTML5 wired up in open() so we degrade gracefully on containers
     * AVPlay can't decode. */
    function pickBackend(url) {
        return BACKEND_AVPLAY;
    }

    /* AVPlay on Tizen 5.0 rejects `file://` URIs — it wants a raw
     * absolute filesystem path, percent-decoded.  Network URLs pass
     * through untouched.  Browser.js currently hands us paths via
     * Tizen's File.toURI(), which yields `file:///opt/media/...`, so
     * we normalize here in one place. */
    function avplayUrl(url) {
        var s = String(url || '');
        if (s.indexOf('file://') === 0) {
            s = s.slice(7);
            try { s = decodeURIComponent(s); } catch (e) {}
        }
        return s;
    }

    /* ── Listener fanout ───────────────────────────────────────────────── */
    var listeners = {
        onstatechange:  null,
        onerror:        null,
        onbuffering:    null,
        onprogress:     null,
        oncomplete:     null,
        onsubsupdated:  null,   // fired when extracted-from-MP4 subs land in
                                // playerSubtitles after open() — lets the CC
                                // menu re-render if it's currently visible
        onsubnotice:    null,   // user-facing subtitle message (a track being
                                // read out of the container, or one that
                                // couldn't be) — app.js toasts it
        oninfoupdated:  null    // describe() has more to say: the container
                                // header or the first video frame was read
    };
    function setListener(name, fn) { if (name in listeners) listeners[name] = fn; }
    function emit(name) {
        if (listeners[name]) listeners[name].apply(null, [].slice.call(arguments, 1));
    }

    /* ── AVPlay backend ────────────────────────────────────────────────── */
    var avplay = null;
    function av() {
        if (avplay) return avplay;
        if (typeof webapis !== 'undefined' && webapis.avplay) {
            avplay = webapis.avplay;
            logAvplayApi();
        }
        return avplay;
    }

    /* One-time inventory of the geometry calls the firmware actually has.
     * settings.js explains why there are only three aspect modes: AVPlay's
     * documented surface can position the picture but never crop or magnify
     * it.  If some set turns out to expose a call that can, this line in the
     * log is the only place it would show up. */
    var avplayApiLogged = false;
    function logAvplayApi() {
        if (avplayApiLogged || typeof Debug === 'undefined') return;
        avplayApiLogged = true;
        var probes = ['setVideoRoi', 'setCropArea', 'setZoom', 'setScaling', 'setPictureSize'];
        var found  = [];
        for (var i = 0; i < probes.length; i++) {
            try { if (typeof avplay[probes[i]] === 'function') found.push(probes[i]); }
            catch (e) {}
        }
        Debug.player('avplay crop/zoom API: ' + (found.join(' ') || 'none (display rect only)'));
    }

    /* Frame shape AVPlay reports for the video that's open, against the
     * panel's own — the pair that says whether a display method has anything
     * left to do.  Falling back to the panel's shape makes the answer "no"
     * rather than a wrong guess. */
    function avFrameAspect() {
        try {
            var info = av().getCurrentStreamInfo();
            for (var i = 0; info && i < info.length; i++) {
                if (info[i].type !== 'VIDEO') continue;
                var p = parseAvExtraInfo(info[i].extra_info);
                if (p.width > 0 && p.height > 0) return p.width / p.height;
            }
        } catch (e) {}
        return screenAspect();
    }
    function screenAspect() {
        var w = window.innerWidth  || screen.width  || 1920;
        var h = window.innerHeight || screen.height || 1080;
        return (h > 0) ? w / h : 16 / 9;
    }

    /* The user's aspect choice, resolved from Settings each time so a change
     * from the OSD or the settings view takes effect on the next apply
     * without the player caching a stale mode. */
    function aspect() {
        if (typeof AspectRatio === 'undefined')
            return { av: 'PLAYER_DISPLAY_MODE_LETTER_BOX', fit: 'contain' };
        return AspectRatio.current();
    }

    /* What the current choice actually does to this file.  app.js turns it
     * into the toast, so a mode that cannot change anything says so instead
     * of looking broken. */
    function describeAspect() {
        var mode  = (typeof AspectRatio !== 'undefined') ? AspectRatio.current() : null;
        var frame = avFrameAspect();
        var panel = screenAspect();
        return {
            code:      mode ? mode.code : 'fit',
            frameDar:  frame,
            screenDar: panel,
            /* LETTER_BOX, CROPPED_FULL and FULL_SCREEN all resolve to the
             * same picture once the frame matches the panel — there is
             * nothing left to letterbox, crop or stretch.  Most rips are
             * 16:9 on a 16:9 TV and land here, which is why cycling the
             * modes on one looks like nothing is working: any black bars on
             * such a file are inside the frames, and settings.js explains
             * why nothing in AVPlay can crop those. */
            noop: Math.abs(frame - panel) < 0.01
        };
    }

    /* The video plane fills the screen; #player-object's CSS box already
     * matches it, which is what Samsung's guide asks for ("if you use
     * setDisplayRect() to change the media display area size or position
     * during media playback, the object element style attribute must also be
     * changed correspondingly").  Nothing here ever moves it off that box —
     * a rect that starts off-screen is what a zoom would need, and AVPlay
     * rejects those. */
    function avSetDisplayRect() {
        var w = window.innerWidth  || screen.width  || 1920;
        var h = window.innerHeight || screen.height || 1080;
        try {
            av().setDisplayRect(0, 0, w, h);
            if (typeof Debug !== 'undefined') Debug.player('AV setDisplayRect ' + w + 'x' + h);
        } catch (e) {
            if (typeof Debug !== 'undefined') Debug.warn('AV setDisplayRect: ' + e.message);
        }
    }
    function avSetDisplayMethod() {
        var mode = aspect();
        try {
            av().setDisplayMethod(mode.av);
            if (typeof Debug !== 'undefined') Debug.player('AV setDisplayMethod ' + mode.av);
        } catch (e) {
            if (typeof Debug !== 'undefined')
                Debug.warn('AV setDisplayMethod ' + mode.av + ': ' + e.message);
            // CROPPED_FULL / FULL_SCREEN aren't on every firmware — letterbox
            // is, and it's the mode the app shipped with.
            try { av().setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e2) {}
        }
    }

    /* HTML5 backend equivalent: object-fit does the same three jobs the
     * AVPlay display methods do. */
    function h5ApplyAspect() {
        var v = h5el();
        if (!v) return;
        try { v.style.objectFit = aspect().fit; } catch (e) {}
    }

    /* Push the current aspect mode onto whichever backend is live. */
    function applyAspect() {
        if (backend === BACKEND_AVPLAY)     { avSetDisplayRect(); avSetDisplayMethod(); }
        else if (backend === BACKEND_HTML5) { h5ApplyAspect(); }
        assFitRect();
    }

    /* All external subtitles (SRT / VTT / ASS / SSA / SMI / TXT) are painted by the
     * JS time-poller into #subtitle-overlay, never through AVPlay's native
     * setExternalSubtitlePath.  The native path can't render ASS on this
     * firmware and carried a mid-file seek bug; the poller handles every
     * format, never moves the playhead, and lets the user's appearance
     * settings apply.  currentExternalSub tracks which file is active so the
     * CC menu can mark it and "Off" can clear it. */
    var currentExternalSub = null;

    /* External-subtitle switch that does NOT touch playback
     * state — this is the fix for the sub-switch flicker (issue #4).
     *
     * AVPlay's setExternalSubtitlePath() seeks to mid-file when called during
     * PLAYING/PAUSED on Tizen 5.0; the old workaround detected that jump and
     * seeked back, and that seek-and-restore WAS the visible flicker.  Here we
     * skip the native call entirely and render cues with the JS time-poller
     * (reads getCurrentTime and paints the overlay), so the playhead never
     * moves.  AVPlay's own (broken) renderer is silenced so only our overlay
     * shows.  Visually identical to the native path — same #subtitle-overlay —
     * minus the jump. */
    function applyExternalSubtitleLive(sub) {
        if (!sub) return false;
        try { av().setSilentSubtitle(true); } catch (e) {}
        startExternalSubtitle(sub);
        currentExternalSub = sub;
        return true;
    }

    /* Pick the best external subtitle for a given language preference, used
     * to pre-apply at file open before play() — the only point at which
     * setExternalSubtitlePath doesn't cause the seek bug.  '' (Auto) takes
     * the sidecar the folder offers — Film.txt, or Film.pl.txt on a Polish
     * TV — by the rule in LanguageList.pickAutoSubtitle (issue #165); tracks
     * read out of the container are not sidecars and stay with the
     * embedded-default rule in app.js. */
    function pickBestExternalSubtitle(prefLang, among) {
        if (prefLang === 'off' || !playerSubtitles.length) return null;
        if (!prefLang) {
            if (typeof LanguageList === 'undefined' || !LanguageList.pickAutoSubtitle) return null;
            var sidecars = playerSubtitles.filter(function (s) { return !s._extracted; });
            return LanguageList.pickAutoSubtitle(sidecars, uiLanguage());
        }
        var want = prefLang.toLowerCase();
        var list = among || playerSubtitles;
        var best = null;
        var bestScore = 0;
        for (var i = 0; i < list.length; i++) {
            var s = list[i];
            // Same scorer the CC menu and the audio picker use: language tag,
            // ISO 639-2 spelling, English name or endonym (settings.js).
            var sc = (typeof LanguageList !== 'undefined')
                   ? LanguageList.matchScore(want, s.lang, s.name)
                   : ((s.lang || '').toLowerCase() === want ? 100 : 0);
            if (sc > bestScore) { bestScore = sc; best = s; }
        }
        return best;
    }

    /* The subtitle the settings ask for: the preferred language, else the
     * second choice when one is set (issue #241). */
    function pickPreferredExternalSubtitle() {
        if (typeof Settings === 'undefined') return null;
        var pref = Settings.get('subtitleLang');
        var sub  = null;
        // Subtitle files first, in the order applySubtitlePreferences in
        // app.js keeps: a file in the preferred language, then Film.srt
        // with no language in its name, and only then everything, the
        // tracks read out of the container included.  Scoring those
        // together with the files let an MP4's own Polish track start
        // ahead of an untagged Film.srt, and app.js then switched to the file.
        if (pref && pref !== 'off' && Settings.get('subtitleFiles') === 'first' &&
            typeof LanguageList !== 'undefined' && LanguageList.untaggedSidecar) {
            var files = playerSubtitles.filter(function (s) { return !s._extracted; });
            sub = pickBestExternalSubtitle(pref, files) || LanguageList.untaggedSidecar(files);
        }
        if (!sub) sub = pickBestExternalSubtitle(pref);
        var second = Settings.get('subtitleLang2');
        if (!sub && pref && pref !== 'off' && second && second !== 'off' && second !== pref)
            sub = pickBestExternalSubtitle(second);
        return sub;
    }

    function uiLanguage() {
        return (typeof I18n !== 'undefined' && I18n.current) ? I18n.current() : '';
    }

    /* AVPlay subtitle painter — three paths feed into the same overlay:
     *
     *   1. AVPlay's onsubtitlechange callback (used for embedded subs).  On
     *      some Tizen 5.0 firmwares this fires only for the first cue at
     *      track-select time, so we don't rely on it for external SRTs.
     *
     *   2. Time-based polling against parsed external SRT/VTT/ASS cues.
     *      When an external subtitle is selected, we parse the file once,
     *      store cues, and a 250 ms interval checks Player.currentTime()
     *      and paints the matching cue.  Bullet-proof against AVPlay's
     *      callback quirks.
     *
     *   3. HTML5 <track> rendering when the HTML5 backend is active —
     *      handled in h5Open.
     */
    var subClearTimer = null;
    /* The safety timer below runs on the wall clock, the cue on the
     * playhead.  While paused the two part ways and the line on screen was
     * wiped a few seconds into the pause (issue #174), so pause() holds the
     * timer with what was left of it and play() starts it again. */
    var subClearAt   = 0;      // wall-clock time the running timer fires
    var subClearLeft = 0;      // ms left on a timer held by pause(), else 0
    function armSubtitleClear(ms) {
        clearTimeout(subClearTimer);
        subClearLeft  = 0;
        subClearAt    = Date.now() + ms;
        subClearTimer = setTimeout(hideSubtitleText, ms);
    }
    function cancelSubtitleClear() {
        clearTimeout(subClearTimer);
        subClearTimer = null;
        subClearLeft  = 0;
    }
    function holdSubtitleClear() {
        if (subClearTimer === null) return;
        clearTimeout(subClearTimer);
        subClearTimer = null;
        subClearLeft  = Math.max(1, subClearAt - Date.now());
    }
    function resumeSubtitleClear() {
        if (subClearLeft) armSubtitleClear(subClearLeft);
    }
    /* A seek while paused leaves the held line behind: take it down. */
    function dropHeldSubtitle() {
        if (subClearLeft) hideSubtitleText();
    }
    var extCues = null;            // parsed external cues [{start, end, text}]
    var extPollTimer = null;
    var extLastSig = null;         // signature of the last painted active-cue set
    var lastCues = null;           // last cue list handed to renderCues (for restyle)
    /* Gate for AVPlay's native onsubtitlechange callback.  Default false so
     * the firmware's stray "first cue of the default-selected embedded TEXT
     * track" fire at file-open doesn't flash on screen when the user has
     * subs off or has picked an external sub.  Flipped to true only when
     * an embed:N entry goes through setSubtitleTrack — the CC menu, or the
     * 'Auto (file default)' preference adopting the track AVPlay opened on
     * — and back to false on "off" / external / new file.  It is also what
     * getTracks() reports as active: AVPlay keeps naming a "current" TEXT
     * track even while silenced, so its word alone would mark a track as
     * showing when nothing is painted (issue #73). */
    var avNativeSubsAllowed = false;
    function subEl() { return document.getElementById('subtitle-overlay'); }
    /* `runs` is optional and only ever set by the ASS path: a list of
     * {text, colour, bold, italic, underline, strikeout} spans produced by
     * AssStyle.  When present the cue is painted as nested <span>s so
     * per-word colours survive; when absent (SRT/VTT/SMI, or ASS whose
     * styling is all no-ops) the original single-textContent path runs
     * unchanged. */
    function showSubtitleText(text, durationMs, runs) {
        var el = subEl();
        if (!el) {
            if (typeof Debug !== 'undefined') Debug.warn('showSubtitleText: #subtitle-overlay not found');
            return;
        }
        /* The native (embedded-track) and onevent paths deliver one cue with
         * no position of its own — paint it as a single default-banded cue
         * and keep the firmware-duration safety timer below.  The external
         * poller calls renderCues() directly for its (possibly overlapping)
         * set and relies on its own re-poll to clear, so no timer there. */
        var painted = renderCues([{ text: text, runs: runs || null,
                                    band: null, halign: null }]);
        if (!painted) { hideSubtitleText(); return; }

        /* AVPlay's `duration` parameter is inconsistent between firmwares
         * and delivery paths:
         *   - embedded TEXT track via setSelectTrack: microseconds
         *     (3500 ms cue → 3500000)
         *   - external SRT via setExternalSubtitlePath:  milliseconds
         *     (3500 ms cue → 3500)
         * Heuristic: a value below 100,000 is millisecond-units (a 100-second
         * cue is already extreme), a value ≥ 100,000 must be microseconds.
         * 0 means 'show until next cue' — AVPlay reliably sends a follow-up
         * blank cue (text=" ", dur=0) to clear between cues, but we still
         * add a safety timer in case the last cue at end-of-stream never
         * gets one. */
        var d = 0;
        if (typeof durationMs === 'number' && durationMs > 0) {
            d = durationMs >= 100000 ? Math.round(durationMs / 1000) : durationMs;
        }
        if (d <= 0 || d > 30000) d = 8000;   // safety net + upper bound
        armSubtitleClear(d);
    }

    /* Paint a set of simultaneously-active cues into the overlay's three
     * vertical bands.  Each cue: {text, runs, band, halign}.  A null band
     * follows the user's subtitlePosition setting, so an unpositioned line
     * lands exactly where it always did, while a \an-positioned sign goes to
     * its own band instead of clobbering (or being clobbered by) the
     * dialogue.  Cues sharing a band stack vertically.  Returns true when at
     * least one cue was painted.  textContent (never innerHTML) keeps subtitle
     * files — untrusted input off the network — injection-safe. */
    function renderCues(cues) {
        var el = subEl();
        if (!el) return false;
        cancelSubtitleClear();                // a fresh paint cancels any stale timer
        var bands = ensureBands(el);
        bands.top.textContent = '';
        bands.middle.textContent = '';
        bands.bottom.textContent = '';

        var def = defaultBand();
        var painted = 0;
        for (var i = 0; i < (cues ? cues.length : 0); i++) {
            var c = cues[i] || {};
            var hasRuns = !!(c.runs && c.runs.length);
            var text = hasRuns ? null : cleanCueText(c.text);
            if (!hasRuns && !text) continue;

            /* An SRT line can carry an ASS position tag too ({\an8} for a
             * sign at the top is common in anime releases).  Nothing parsed
             * it on the way here, so read it now rather than strip it and
             * stack the sign on the dialogue (issue #174). */
            var bandName = c.band, halign = c.halign;
            if (!bandName && !hasRuns) {
                var tagPos = inlineTagPosition(c.text);
                bandName = tagPos.band;
                if (!halign) halign = tagPos.halign;
            }

            var band = bands[bandName || def] || bands.bottom;
            var line = document.createElement('span');
            line.className = 'sub-line';
            if (halign && halign !== 'center') {
                line.style.textAlign = halign;
                line.style.alignSelf = halign === 'left' ? 'flex-start' : 'flex-end';
            }
            if (hasRuns) paintRuns(line, c.runs);
            else         line.textContent = text;
            band.appendChild(line);
            painted++;
        }

        if (painted) { lastCues = cues; el.classList.remove('hidden'); }
        else         { lastCues = null; el.classList.add('hidden'); }
        return painted > 0;
    }

    /* The overlay fills the video area and hosts three absolutely-positioned
     * bands (top / middle / bottom), built lazily and reused.  Any legacy
     * direct .sub-line child from an older build is cleared on first build. */
    function ensureBands(el) {
        if (!el.querySelector('.sub-band-top')) {
            el.textContent = '';
            el.appendChild(makeBand('top'));
            el.appendChild(makeBand('middle'));
            el.appendChild(makeBand('bottom'));
        }
        return {
            top:    el.querySelector('.sub-band-top'),
            middle: el.querySelector('.sub-band-middle'),
            bottom: el.querySelector('.sub-band-bottom')
        };
    }
    function makeBand(name) {
        var d = document.createElement('div');
        d.className = 'sub-band sub-band-' + name;
        return d;
    }
    /* Which band an unpositioned cue uses — the user's position preference. */
    function defaultBand() {
        var p = 'bottom';
        try {
            if (typeof Settings !== 'undefined') p = Settings.get('subtitlePosition') || 'bottom';
        } catch (e) {}
        return (p === 'top' || p === 'middle') ? p : 'bottom';
    }
    /* {band, halign} from an {\anN} / {\aN} tag inside a cue's text, both
     * null when there is none. */
    function inlineTagPosition(text) {
        var none = { band: null, halign: null };
        if (typeof text !== 'string' || text.indexOf('{\\a') < 0) return none;
        if (typeof AssStyle === 'undefined' || !AssStyle.resolvePosition) return none;
        return AssStyle.resolvePosition(text, null);
    }
    function cleanCueText(text) {
        return String(text == null ? '' : text)
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/\{\\[^}]*\}/g, '')                 // ASS override tags
            .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
            .trim();
    }
    /* Re-render the last painted cues — called when a live subtitle setting
     * (position) changes so an on-screen cue moves at once instead of waiting
     * for the next cue. */
    function repaintSubtitles() {
        var el = subEl();
        if (!el || el.classList.contains('hidden') || !lastCues) return;
        renderCues(lastCues);
    }
    /* Build one <span> per styled run inside the .sub-line wrapper.
     * textContent (never innerHTML) keeps subtitle files — untrusted input
     * off the network — from injecting markup, and the wrapper keeps the
     * optional background box hugging the text.  Newlines inside a run
     * still break correctly: .sub-line is `white-space: pre-line`, which
     * the spans inherit. */
    function paintRuns(line, runs) {
        line.textContent = '';
        for (var i = 0; i < runs.length; i++) {
            var r = runs[i];
            var sp = document.createElement('span');
            sp.textContent = r.text;
            if (r.colour) sp.style.color      = r.colour;
            if (r.bold)   sp.style.fontWeight = 'bold';
            if (r.italic) sp.style.fontStyle  = 'italic';
            if (r.underline || r.strikeout) {
                var deco = [];
                if (r.underline) deco.push('underline');
                if (r.strikeout) deco.push('line-through');
                sp.style.textDecoration = deco.join(' ');
            }
            line.appendChild(sp);
        }
    }

    function hideSubtitleText() {
        cancelSubtitleClear();
        lastCues = null;
        var el = subEl();
        if (!el) return;
        var bands = el.querySelectorAll('.sub-band');
        if (bands.length) {
            for (var i = 0; i < bands.length; i++) bands[i].textContent = '';
        } else {
            el.textContent = '';
        }
        el.classList.add('hidden');
    }

    /* ── External subtitle file (time-based, backend-agnostic) ──────────
     *
     * Parses an SRT/VTT/ASS/TXT file into [{start, end, text}] cues, then sets
     * up a 250 ms interval that checks Player.currentTime() and paints the
     * matching cue.  Works on AVPlay even when its own subtitle callback
     * is unreliable. */
    function startExternalSubtitle(sub) {
        stopExternalSubtitle();
        if (assWanted(sub)) { startAssRender(sub); return; }
        // Incremental embedded tracks publish one stable cue array up front.
        // Keep that reference so the poller automatically sees cues appended
        // by the background scanner without rewriting a growing SRT file.
        if (sub && Array.isArray(sub.cues)) {
            extCues = sub.cues;
            extLastSig = null;
            extPollTimer = setInterval(extPoll, 250);
            return;
        }
        if (!sub || typeof Browser === 'undefined' || !Browser.readSubtitleText) return;
        Browser.readSubtitleText(sub, function (err, text) {
            if (err) {
                if (typeof Debug !== 'undefined') Debug.error('external sub load: ' + (err.message || err));
                return;
            }
            switch (sub.ext) {
                case 'vtt':                 extCues = parseVttCues(text); break;
                case 'srt':                 extCues = parseSrtCues(text); break;
                case 'ass':
                case 'ssa':                 extCues = parseAssCues(text); break;
                case 'smi':
                case 'sami':                extCues = parseVttCues(smiToVtt(text)); break;
                case 'txt':
                default:                    extCues = parseTxtCues(text); break;
            }
            if (typeof Debug !== 'undefined') Debug.player('external sub loaded: ' + extCues.length + ' cues');
            extLastSig = null;
            extPollTimer = setInterval(extPoll, 250);
        });
    }
    function stopExternalSubtitle() {
        clearInterval(extPollTimer);
        extPollTimer = null;
        assSub = null;
        if (typeof AssRender !== 'undefined') AssRender.stop();
        extCues = null;
        extLastSig = null;
        hideSubtitleText();
    }
    /* ── ASS drawn by libass (issue #241) ───────────────────────────────
     *
     * With Settings → Subtitles → ASS subtitles on "Full typesetting", an
     * .ass / .ssa file or an ASS track of an MKV is not turned into cues for
     * the overlay: AssRender draws the script itself on a canvas over the
     * picture, positions, fonts and effects included.  The same 250 ms tick
     * that paints cues tells it the time instead.  If it can't be started on
     * this TV the track goes back to the overlay, with a notice. */
    var assSub = null;             // the subtitle AssRender is showing
    var assSentLines = 0, assSentAt = 0;
    var assCjk = false, assCjkSeen = 0;   // Japanese text among the lines, and how many were looked at
    var assRectNow = null, assTicks = 0;
    var containerLayout = null;    // the open MKV's layout, for its fonts
    var containerFonts  = null;    // those fonts once read; [] when it has none
    var containerFontsToken = 0;
    var containerFontsAskedAt = -1; // when a takeover first had to wait for them; -1 when none has
    var containerFontsWaiter = null;   // a takeover that is waiting for them
    var FONT_WAIT_MS = 4000;       // how long a takeover waits for the file's fonts
    var ASS_RESEND_MS = 2000;      // an MKV track still being read: its text is sent again this often
    var ASS_FIRST_RESEND_MS = 500; // and the first time sooner: it may have started on a handful of lines

    /* ── Holding the start for a typeset track (issue #241) ─────────────
     *
     * An ASS track is read out of the file while the film already plays, so
     * a film that opens on a screen full of signs shows the TV's plain
     * lines until the fonts and first lines are in: a moment from a fast
     * disk, seconds from a USB hard disk.  With the setting on the film is
     * paused at its start for that time, as Kodi waits before it plays.
     * Never longer than SUB_HOLD_MAX_MS, and anything the viewer does ends
     * it.  The app is not told the film is paused: it shows its loading
     * circle, and the play button stays what it was. */
    var SUB_HOLD_MAX_MS   = 10000;
    var SUB_HOLD_START_MS = 15000;      // only at the start of a film, not on a track picked later
    var subHoldTimer = null;
    function beginSubHold() {
        if (subHoldTimer || backend !== BACKEND_AVPLAY) return;
        if (typeof Settings === 'undefined' || Settings.get('subtitleAssHold') !== true) return;
        try {
            if (av().getState() !== 'PLAYING' || av().getCurrentTime() > SUB_HOLD_START_MS) return;
            av().pause();
        } catch (e) { return; }
        subHoldTimer = setTimeout(function () { endSubHold('they took too long'); }, SUB_HOLD_MAX_MS);
        emit('onbuffering', true);
        if (typeof Debug !== 'undefined') Debug.player('ASS: the film waits for its subtitles');
    }
    /* stay: leave the film as it is (the viewer paused it, or it is being closed). */
    function endSubHold(why, stay) {
        if (!subHoldTimer) return;
        clearTimeout(subHoldTimer);
        subHoldTimer = null;
        emit('onbuffering', false);
        if (!stay) { try { if (av().getState() === 'PAUSED') av().play(); } catch (e) {} }
        if (typeof Debug !== 'undefined') Debug.player('ASS: the film goes on (' + why + ')');
    }

    function assWanted(sub) {
        if (!sub || typeof AssRender === 'undefined' || !AssRender.wanted()) return false;
        if (sub._ass) return !!sub._ass.header;
        return !Array.isArray(sub.cues) && (sub.ext === 'ass' || sub.ext === 'ssa');
    }
    /* Where the picture is: the script is laid out on the video frame. */
    function assRect() {
        var w = window.innerWidth  || screen.width  || 1920;
        var h = window.innerHeight || screen.height || 1080;
        var frame = 0, fill = false;
        if (backend === BACKEND_AVPLAY) {
            frame = avFrameAspect();
            fill = aspect().av !== 'PLAYER_DISPLAY_MODE_LETTER_BOX';
        } else if (backend === BACKEND_HTML5) {
            var v = h5el();
            if (v && v.videoWidth > 0 && v.videoHeight > 0) frame = v.videoWidth / v.videoHeight;
            fill = aspect().fit !== 'contain';
        }
        return AssRender.videoRect(frame, w, h, fill);
    }
    function startAssRender(sub) {
        assSub = sub;
        function fallBack(why) {
            if (assSub !== sub) return;
            if (typeof Debug !== 'undefined') Debug.warn('ASS full typesetting failed (' + why + '), painting the track the simple way');
            emit('onsubnotice', I18n.t('subs.assFullFailed'));
            endSubHold('full typesetting failed');
            startExternalSubtitle(sub);        // AssRender.wanted() is false from here on
        }
        function begin(text) {
            if (assSub !== sub) return;
            hideSubtitleText();
            assRectNow = assRect();
            assTicks = 0;
            AssRender.start({
                content: text,
                rect:    assRectNow,
                fonts:   (containerFonts || []).map(function (f) { return f.data; }),
                onReady: function () { if (assSub === sub) endSubHold('subtitles ready'); }
            }, fallBack);
            if (typeof Debug !== 'undefined')
                Debug.player('ASS full typesetting: ' + (sub.name || sub.ext) + ', ' + text.length + ' chars, ' +
                             (containerFonts ? containerFonts.length : 0) + ' font(s) from the file');
            loadContainerFonts();
            extPollTimer = setInterval(assPoll, 250);
            assPoll();
        }
        if (sub._ass) {
            assCjk = false; assCjkSeen = 0;
            assJapaneseCameIn(sub);
            assSentLines = sub._ass.lines.length;
            assSentAt = Date.now() - (sub.status === 'extracting' ? ASS_RESEND_MS - ASS_FIRST_RESEND_MS : 0);
            begin(AssRender.buildAss(sub._ass.header, sub._ass.lines));
            return;
        }
        if (typeof Browser === 'undefined' || !Browser.readSubtitleText) return;
        Browser.readSubtitleText(sub, function (err, text) {
            if (assSub !== sub) return;
            if (err) {
                if (typeof Debug !== 'undefined') Debug.error('external sub load: ' + (err.message || err));
                return;
            }
            begin(text);
        });
    }
    /* Whether the lines read since the last look are the first with
     * Japanese in them.  The renderer picks its fallback font from the text
     * it is started with, and a track taken over on its first few lines
     * may have none yet: kana and kanji then stood as boxes until the next
     * resend, up to two seconds later (issue #241).  Such lines are sent
     * on at once instead. */
    function assJapaneseCameIn(sub) {
        if (assCjk || !sub._ass || !AssRender.hasCjk) return false;
        var lines = sub._ass.lines;
        if (assCjkSeen > lines.length) assCjkSeen = 0;      // the read started over
        for (var i = assCjkSeen; i < lines.length && !assCjk; i++)
            assCjk = AssRender.hasCjk(lines[i].raw);
        assCjkSeen = lines.length;
        return assCjk;
    }
    function assPoll() {
        var sub = assSub;
        if (!sub || typeof AssRender === 'undefined') return;
        var t = 0, paused = false;
        if (backend === BACKEND_AVPLAY) {
            try { t = av().getCurrentTime() / 1000; paused = av().getState() !== 'PLAYING'; } catch (e) {}
        } else if (backend === BACKEND_HTML5) {
            t = h5el().currentTime || 0;
            paused = !!h5el().paused;
        }
        // A track that is still being read out of the MKV: what has come in since.
        if (sub._ass && sub._ass.lines.length !== assSentLines &&
            (assJapaneseCameIn(sub) || Date.now() - assSentAt >= ASS_RESEND_MS)) {
            assSentLines = sub._ass.lines.length;
            assSentAt = Date.now();
            AssRender.setContent(AssRender.buildAss(sub._ass.header, sub._ass.lines));
        }
        AssRender.sync(t, paused, currentSpeed);
        // The picture's shape is only known once the stream is: looked at
        // again every two seconds, and after a change of aspect mode.
        if (++assTicks % 8 === 0) assFitRect();
    }
    function assFitRect() {
        if (!assSub || typeof AssRender === 'undefined') return;
        var r = assRect(), o = assRectNow;
        if (o && o.x === r.x && o.y === r.y && o.w === r.w && o.h === r.h) return;
        assRectNow = r;
        AssRender.setRect(r);
    }
    /* The fonts the open MKV carries, read once per file and handed to the
     * renderer, also when they arrive after it started.
     *
     * The read begins with the header, not with the renderer: a file with
     * an ASS track is about to need them, and read only once the renderer
     * was up they came in two to seven seconds late from a USB hard disk.
     * Until then every sign stood in the fallback font, and the picture of
     * the subtitles froze while a dozen fonts were added one by one
     * (issue #241). */
    function containerFontsWanted() {
        if (assSub) return true;
        if (typeof AssRender === 'undefined' || !AssRender.wanted()) return false;
        return containerTracks.some(function (t) {
            return MkvSubs.isSubtitleTrack(t) && /ASS|SSA/.test(t.codec || '');
        });
    }
    /* A read that is still going and may yet be in time: the renderer is
     * better started with the fonts than given them afterwards.
     *
     * The wait counts from the first time a takeover asks, not from when
     * the read began.  The read begins with the header, and a USB hard disk
     * that is busy opening the film can take eight seconds over that: the
     * wait was over before there was a line to draw, and the renderer
     * started without the fonts two seconds before they came (issue #241). */
    function containerFontsOnTheWay() {
        if (containerFonts || !containerLayout || containerFontsToken !== lastContainerListToken) return false;
        if (containerFontsAskedAt < 0) containerFontsAskedAt = Date.now();
        return Date.now() - containerFontsAskedAt < FONT_WAIT_MS;
    }
    function loadContainerFonts() {
        if (!containerLayout || !subsSource) return;
        if (containerFonts || containerFontsToken === lastContainerListToken) return;
        if (typeof MkvSubs === 'undefined' || !MkvSubs.readFonts) return;
        if (!containerFontsWanted()) return;
        var token = containerFontsToken = lastContainerListToken;
        containerFontsAskedAt = -1;
        MkvSubs.readFonts(subsSource.file || subsSource.uri, containerLayout, function (err, fonts) {
            if (token !== lastContainerListToken) return;      // another file opened
            containerFonts = fonts || [];
            var waiter = containerFontsWaiter;
            containerFontsWaiter = null;
            if (typeof Debug !== 'undefined')
                Debug.player('MKV fonts: ' + containerFonts.length + ' read' +
                             (err ? ' (' + (err.message || err) + ')' : '') +
                             (containerFonts.length ? ': ' + containerFonts.map(function (f) { return f.name; }).join(', ') : ''));
            if (assSub && containerFonts.length)
                AssRender.addFonts(containerFonts.map(function (f) { return f.data; }));
            if (waiter) waiter();
        });
    }
    /* The setting changed while a track is showing: show it the other way. */
    function refreshSubtitleRenderer() {
        var sub = currentExternalSub;
        if (!sub) return;
        if (assWanted(sub) !== (assSub === sub)) startExternalSubtitle(sub);
    }

    var extPollDebugCount = 0;
    function extPoll() {
        if (!extCues || !extCues.length) return;
        var t = 0;
        if (backend === BACKEND_AVPLAY) {
            try { t = av().getCurrentTime() / 1000; } catch (e) {}
        } else if (backend === BACKEND_HTML5) {
            t = h5el().currentTime || 0;
        }
        // Collect EVERY cue active at t, not just the first — overlapping
        // Dialogue lines (e.g. a \an8 sign over bottom dialogue) must all
        // show rather than the earlier-starting one winning and the rest
        // being dropped.  Cues are start-sorted, so stop once one starts
        // after t; a scan is fine since N is small.
        var active = [];
        for (var i = 0; i < extCues.length; i++) {
            if (extCues[i].start > t) break;
            if (t < extCues[i].end) active.push(i);
        }
        var sig = active.join(',');
        // Heartbeat every ~5 s so we can confirm the poll is alive even
        // when the active set isn't changing.
        extPollDebugCount++;
        if (typeof Debug !== 'undefined' && (extPollDebugCount % 20) === 1) {
            Debug.player('extPoll alive t=' + t.toFixed(2) + 's active=[' + sig +
                         '] cues=' + extCues.length);
        }
        if (sig === extLastSig) return;
        extLastSig = sig;
        if (typeof Debug !== 'undefined')
            Debug.player('extPoll active change → [' + sig + ']');
        if (!active.length) { hideSubtitleText(); return; }
        var cues = [];
        for (var j = 0; j < active.length; j++) cues.push(extCues[active[j]]);
        renderCues(cues);
    }

    /* SRT/VTT timecode line, e.g. "00:01:02,500 --> 00:01:05,000" (both ,
     * and . decimals accepted).  VTT also allows a 2-field "MM:SS.mmm" form
     * with no hours, so the hours group is optional. */
    var TIMECODE_RE =
        /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;

    function tcToSecs(h, m, s, frac) {
        // frac is the raw decimal digits — normalise to milliseconds.
        var f = String(frac || '0');
        while (f.length < 3) f += '0';
        f = f.slice(0, 3);
        return (+h || 0) * 3600 + (+m || 0) * 60 + (+s || 0) + (+f) / 1000;
    }

    function parseSrtCues(srt) {
        var out = [];
        // Strip a leading UTF-8 BOM and CRs, then split into blank-line-
        // separated blocks.  We scan each block for the timecode line rather
        // than assuming it's the first/second line, so an optional numeric
        // index, a VTT cue identifier, a stray leading blank line, or a NOTE
        // block don't throw the parse off (the old code dropped the first
        // cue whenever a blank line led the block).
        var clean = String(srt || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
        var blocks = clean.split(/\n\n+/);
        for (var i = 0; i < blocks.length; i++) {
            var lines = blocks[i].split('\n');
            var tcIdx = -1, m = null;
            for (var j = 0; j < lines.length; j++) {
                m = TIMECODE_RE.exec(lines[j]);
                if (m) { tcIdx = j; break; }
            }
            if (tcIdx < 0) continue;
            var start = tcToSecs(m[1], m[2], m[3], m[4]);
            var end   = tcToSecs(m[5], m[6], m[7], m[8]);
            var text  = lines.slice(tcIdx + 1).join('\n').trim();
            if (text && end > start) out.push({ start: start, end: end, text: text });
        }
        return out;
    }
    function parseVttCues(vtt) {
        // Strip the WEBVTT header line then treat the body like SRT —
        // parseSrtCues handles the rest (blank lines, cue ids, dot/comma).
        var body = String(vtt || '').replace(/^\uFEFF/, '').replace(/^WEBVTT[^\n]*\n/, '');
        return parseSrtCues(body);
    }

    /* Plain-text subtitle formats that ship as .txt (issue #165).  Polish,
     * Czech and Hungarian subtitle sites hand out three line-based formats
     * the Samsung player reads natively and an SRT parser does not:
     *
     *   MicroDVD   {120}{180}Line one|Line two      frame numbers
     *   MPL2       [12][18]Line one|/Line two       tenths of a second
     *   TMPlayer   00:00:05:Line one|Line two       whole seconds, no end
     *
     * The format is sniffed by which shape most lines take, so an .srt that
     * was merely renamed to .txt still parses as SRT.  A "|" is the line
     * break in all three; MicroDVD style tags ({y:i}, {c:$0000ff}) and the
     * MPL2 italics slash at the start of a line are dropped.
     *
     * MicroDVD counts frames, so the cue times depend on the video's frame
     * rate, which nothing on this side of AVPlay reports.  A file may carry
     * it as a first line of {1}{1}25 (or {0}{0}23.976); otherwise 23.976 is
     * assumed, the rate of nearly every film and web release.  A 25 fps
     * (PAL) file without the header drifts 4% behind, a minute after 25
     * minutes.  TMPlayer has no end time, and MicroDVD / MPL2 may leave it
     * blank: such a line stays up until the next one, at most four seconds. */
    var MICRODVD_RE = /^\{(\d+)\}\{(\d*)\}(.*)$/;
    var MPL2_RE     = /^\[(\d+)\]\[(\d*)\](.*)$/;
    var TMPLAYER_RE = /^(\d{1,2}):(\d{2}):(\d{2})(?:,(\d))?[:=](.*)$/;
    var MICRODVD_DEFAULT_FPS = 23.976;
    var OPEN_END_SECS = 4;

    function parseTxtCues(text) {
        var lines = String(text || '').replace(/^﻿/, '').replace(/\r/g, '').split('\n');
        var micro = 0, mpl = 0, tm = 0, srt = 0;
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i];
            if (MICRODVD_RE.test(l))      micro++;
            else if (MPL2_RE.test(l))     mpl++;
            else if (TMPLAYER_RE.test(l)) tm++;
            else if (TIMECODE_RE.test(l)) srt++;
        }
        var best = Math.max(micro, mpl, tm, srt);
        if (!best) return [];
        if (best === srt)   return parseSrtCues(text);
        if (best === micro) return parseMicroDvd(lines);
        if (best === mpl)   return parseMpl2(lines);
        return parseTmPlayer(lines);
    }
    function txtCueText(s) {
        return s.replace(/\{[a-zA-Z]:[^}]*\}/g, '')
                .split('|')
                .map(function (p) { return p.replace(/^\s*\//, '').trim(); })
                .join('\n')
                .trim();
    }
    function parseMicroDvd(lines) {
        var out = [], fps = MICRODVD_DEFAULT_FPS;
        for (var i = 0; i < lines.length; i++) {
            var m = MICRODVD_RE.exec(lines[i]);
            if (!m) continue;
            var a = parseInt(m[1], 10), b = m[2] === '' ? null : parseInt(m[2], 10);
            // {1}{1}25 or {0}{0}23.976: the frame rate, not a cue.
            if (a <= 1 && (b === null || b <= 1) && /^\s*\d+(\.\d+)?\s*$/.test(m[3])) {
                var f = parseFloat(m[3]);
                if (f > 0) fps = f;
                continue;
            }
            out.push({ start: a / fps, end: b === null ? null : b / fps, text: txtCueText(m[3]) });
        }
        return closeOpenEnds(out);
    }
    function parseMpl2(lines) {
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var m = MPL2_RE.exec(lines[i]);
            if (!m) continue;
            out.push({ start: parseInt(m[1], 10) / 10,
                       end:   m[2] === '' ? null : parseInt(m[2], 10) / 10,
                       text:  txtCueText(m[3]) });
        }
        return closeOpenEnds(out);
    }
    function parseTmPlayer(lines) {
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var m = TMPLAYER_RE.exec(lines[i]);
            if (!m) continue;
            var start = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
            var text  = txtCueText(m[5]);
            // The multi-line variant repeats the time with ,1 ,2 ... per line.
            var last = out[out.length - 1];
            if (m[4] && last && last.start === start) {
                last.text = (last.text + '\n' + text).trim();
                continue;
            }
            out.push({ start: start, end: null, text: text });
        }
        return closeOpenEnds(out);
    }
    /* Start-sort (the poller stops at the first cue past the playhead) and
     * give every open-ended cue the next cue's start, capped. */
    function closeOpenEnds(cues) {
        for (var i = 0; i < cues.length; i++) cues[i]._i = i;
        cues.sort(function (a, b) { return (a.start - b.start) || (a._i - b._i); });
        var out = [];
        for (var j = 0; j < cues.length; j++) {
            var c = cues[j];
            if (c.end == null) {
                c.end = c.start + OPEN_END_SECS;
                for (var k = j + 1; k < cues.length; k++) {
                    if (cues[k].start > c.start) { c.end = Math.min(c.end, cues[k].start); break; }
                }
            }
            delete c._i;
            if (c.text && c.end > c.start) out.push(c);
        }
        return out;
    }
    /* Cues back to a WebVTT string, for the HTML5 <track> path. */
    function cuesToVtt(cues) {
        var out = ['WEBVTT', ''];
        for (var i = 0; i < cues.length; i++) {
            out.push(msToVttTime(Math.round(cues[i].start * 1000)) + ' --> ' +
                     msToVttTime(Math.round(cues[i].end * 1000)));
            out.push(cues[i].text);
            out.push('');
        }
        return out.join('\n');
    }

    /* ASS / SSA → cues, parsed DIRECTLY into [{start,end,text}] rather than
     * round-tripping through a VTT string (the old path lost the first cue
     * and was brittle).  AVPlay's native renderer can't draw ASS on this
     * firmware, so every ASS subtitle is painted through this poller path.
     *
     * Dialogue line:  Dialogue: Layer,Start,End,Style,Name,ML,MR,MV,Effect,Text
     * Times are H:MM:SS.cc (centiseconds).  \N / \n line breaks and \h
     * hard-spaces are normalised; override tags that affect *appearance*
     * (\c colour, \b, \i, \u, \s) become a `runs` list the overlay paints
     * as spans, and the rest (\an8, \pos, karaoke, drawings) are dropped. */
    function parseAssCues(ass) {
        var out = [];
        var lines = String(ass || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
        var fmt = null;
        var inEvents = false;
        /* [V4+ Styles] gives each cue its default colour and weight; inline
         * {\c&H..&} overrides are layered on top per cue below. */
        var assStyles = (typeof AssStyle !== 'undefined') ? AssStyle.forFile(ass) : null;

        for (var i = 0; i < lines.length; i++) {
            var l = lines[i].trim();
            if (l.charAt(0) === '[' && l.charAt(l.length - 1) === ']') {
                inEvents = (l.toLowerCase() === '[events]');
                continue;
            }
            if (!inEvents) continue;

            if (l.toLowerCase().indexOf('format:') === 0) {
                fmt = l.substring(7).split(',').map(function (s) { return s.trim().toLowerCase(); });
                continue;
            }
            if (l.toLowerCase().indexOf('dialogue:') !== 0) continue;
            if (!fmt) fmt = ['layer','start','end','style','name','marginl','marginr','marginv','effect','text'];

            // Split into fmt.length-1 comma fields; the remainder is the Text
            // field (which itself may contain commas).
            var rest = l.substring(9).trim();
            var parts = [];
            var idx = 0;
            for (var k = 0; k < fmt.length - 1; k++) {
                var comma = rest.indexOf(',', idx);
                if (comma < 0) break;
                parts.push(rest.substring(idx, comma));
                idx = comma + 1;
            }
            parts.push(rest.substring(idx));

            var sI = fmt.indexOf('start'), eI = fmt.indexOf('end'), tI = fmt.indexOf('text');
            if (sI < 0 || eI < 0 || tI < 0) continue;

            var start = assTimeToSecs(parts[sI]);
            var end   = assTimeToSecs(parts[eI]);
            if (start == null || end == null || end <= start) continue;

            var stI     = fmt.indexOf('style');
            var styleNm = stI >= 0 ? parts[stI] : '';
            var rawText = parts[tI] || '';

            var text, runs = null;
            if (assStyles) {
                runs = assStyles.runs(rawText, styleNm);
                text = AssStyle.plainText(runs);
                // Nothing to draw differently → keep the cheap paint path.
                if (AssStyle.isPlain(runs)) runs = null;
            } else {
                text = rawText
                    .replace(/\{[^}]*\}/g, '')   // {\b1}, {\an8}, drawing tags …
                    .replace(/\\N/gi, '\n')      // hard + soft line breaks
                    .replace(/\\h/gi, ' ')       // hard space
                    .replace(/<[^>]+>/g, '')     // stray HTML
                    .trim();
            }

            /* Position the cue into a band (top / middle / bottom) from its
             * \an/\a override or non-default style Alignment; a plain
             * bottom-default line gets band null so it still follows the
             * user's subtitlePosition setting.  See AssStyle.resolvePosition. */
            var pos = (typeof AssStyle !== 'undefined' && AssStyle.resolvePosition)
                ? AssStyle.resolvePosition(rawText,
                      (assStyles && assStyles.table) ? assStyles.table.get(styleNm) : null)
                : { band: null, halign: null };

            if (text) out.push({ start: start, end: end, text: text, runs: runs,
                                 band: pos.band, halign: pos.halign });
        }
        // ASS dialogue lines aren't required to be in chronological order;
        // the poller's scan assumes sorted cues, so sort by start.
        out.sort(function (a, b) { return a.start - b.start; });
        return out;
    }
    function assTimeToSecs(t) {
        var m = /^\s*(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*$/.exec(String(t || ''));
        if (!m) return null;
        return tcToSecs(m[1], m[2], m[3], m[4]);
    }

    var avPollTimer = null;
    var avLastDebugT = 0, avLastDebugPos = 0;
    var avStuckChecks = 0;          // consecutive 500ms polls with no advance
    var AV_STUCK_THRESHOLD = 10;    // 10 × 500ms = 5s of frozen PLAYING → bail
                                    // (was 8s; reduced since AVPlay tries every
                                    //  local file now, not just MKV)
    /* Buffering state: AVPlay fires onbufferingstart when its read pipe
     * underflows and onbufferingcomplete when it has enough data again.
     * Tracking these lets the stuck-at-t=0 watchdog distinguish a real
     * codec stall (no buffering events ever) from a slow source that's
     * legitimately filling its buffer (buffering events keep arriving). */
    var avBufferingActive = false;
    var avLastBufferingMs = 0;
    function avNoteBuffering(active) {
        avBufferingActive  = !!active;
        avLastBufferingMs  = Date.now();
        if (active) avStuckChecks = 0;     // reset stall-counter
    }
    function isBuffering() { return avBufferingActive; }
    function lastBufferingMs() { return avLastBufferingMs; }
    function avStartPolling(onFallback) {
        avStopPolling();
        avLastDebugT = 0; avLastDebugPos = 0; avStuckChecks = 0;
        var fallbackFired = false;
        avPollTimer = setInterval(function () {
            try {
                var s = av().getState();
                var t = av().getCurrentTime();
                var d = av().getDuration();
                emit('onprogress', { state: s, time: t, duration: d });
                var now = Date.now();
                if (typeof Debug !== 'undefined' && now - avLastDebugT > 5000) {
                    var stuck = (s === 'PLAYING' && t === avLastDebugPos) ?
                        (avBufferingActive ? ' (BUFFERING)' : ' (NOT ADVANCING — unsupported codec)') : '';
                    var mem = Debug.memory ? Debug.memory() : '';
                    Debug.player('AV progress state=' + s + ' time=' + t + 'ms dur=' + d + 'ms' + stuck +
                                 (mem ? ' ' + mem : ''));
                    avLastDebugT = now; avLastDebugPos = t;
                }
                /* Watchdog: AVPlay sometimes reports PLAYING for a local
                 * file but never actually decodes a frame.  After ~5 s of
                 * t==0 while state=PLAYING, give up and let the caller
                 * fall back to the HTML5 backend.
                 *
                 * Skip the stall-counter when AVPlay is buffering or has
                 * been buffering within the last 3 s — a slow source
                 * legitimately stays at t=0 while filling the buffer and
                 * we don't want to mis-blame it as a codec failure. */
                var bufferingRecent = avBufferingActive || (now - avLastBufferingMs) < 3000;
                if (onFallback && !fallbackFired && s === 'PLAYING' && t === 0 && !bufferingRecent) {
                    avStuckChecks++;
                    if (avStuckChecks >= AV_STUCK_THRESHOLD) {
                        fallbackFired = true;
                        if (typeof Debug !== 'undefined')
                            Debug.error('AV stuck at t=0 for ' + (AV_STUCK_THRESHOLD*500) + 'ms — falling back');
                        avStopPolling();
                        onFallback('no decode progress');
                    }
                } else if (t > 0 || bufferingRecent) {
                    avStuckChecks = 0;
                }
            } catch (e) {}
        }, 500);
    }
    function avStopPolling() {
        if (avPollTimer) { clearInterval(avPollTimer); avPollTimer = null; }
    }

    /* A stream that changes quality as it goes (HLS, DASH, Smooth) and has
     * 2160p in it needs the TV's UHD decoder, and AVPlay has to be told
     * before prepare (issue #255).  From Tizen 5.0 that is ADAPTIVE_INFO
     * with FIXED_MAX_RESOLUTION; SET_MODE_4K, the older way, is deprecated
     * there, so each is tried in the order that fits the TV.
     *
     * Whether to ask: the app passes on what the manifest lists when it
     * read it (hintStream).  A manifest that stops at 1080p needs nothing.
     * One that goes above it is asked for unless the TV says it has no UHD
     * panel; the panel question may be refused (it wants a privilege the
     * app does not hold), which counts as not known.  With no manifest read,
     * only a TV that says it has a UHD panel is asked.  Every outcome goes
     * to the debug log: the first fix was silent when it did nothing. */
    var streamHint = null;          // { url, maxHeight } of the manifest the app read last
    function hintStream(url, hint) { streamHint = hint ? { url: url, maxHeight: hint.maxHeight || 0 } : null; }
    function tizenMajor() {
        var m = /Tizen (\d+)/.exec(typeof navigator !== 'undefined' && navigator.userAgent || '');
        return m ? +m[1] : 0;
    }
    function avAskUhdDecoder(url) {
        var type = sniffStreamType(url);
        if (type !== 'HLS' && type !== 'DASH' && type !== 'SMOOTH') {
            /* A web stream through the transcode server (issue #255) is HLS
             * behind an address that does not look like it.  The app says
             * how tall it is; without that word it is left alone, as ever. */
            if (!(streamHint && streamHint.url === url && streamHint.maxHeight > 0)) return;
            type = 'HLS';
        }
        function note(s) { if (typeof Debug !== 'undefined') Debug.player('AV UHD decoder ' + s); }
        var top = streamHint && streamHint.url === url ? streamHint.maxHeight : 0;
        var listed = top ? 'manifest up to ' + top + 'p' : 'manifest not read';
        if (top && top <= 1080) { note('not asked (' + type + ', ' + listed + ')'); return; }
        var panel;
        try { panel = webapis.productinfo.isUdPanelSupported() ? 'yes' : 'no'; }
        catch (e) { panel = 'not known: ' + (e && (e.name || e.message) || e); }
        var why = type + ', ' + listed + ', UHD panel ' + panel;
        if (panel === 'no' || (!top && panel !== 'yes')) { note('not asked (' + why + ')'); return; }
        var ways = [['ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840X2160'], ['SET_MODE_4K', 'TRUE']];
        if (tizenMajor() < 5) ways.reverse();
        for (var i = 0; i < ways.length; i++) {
            try {
                av().setStreamingProperty(ways[i][0], ways[i][1]);
                note('asked with ' + ways[i][0] + ' (' + why + ')');
                return;
            } catch (e2) {
                note(ways[i][0] + ' refused: ' + (e2 && (e2.message || e2.name) || e2));
            }
        }
    }

    /* How much of a file that comes over the network AVPlay has read
     * before it plays, and before it plays on after running dry (issue
     * #226: large 4K remuxes over the network).  Only when Settings →
     * Playback → Network buffer names a number of seconds; otherwise the
     * TV's own amount stands.  AVPlay takes it between open and prepare.
     * Each outcome goes to the debug log. */
    function avSetNetworkBuffer(path) {
        var sec = typeof Settings !== 'undefined' ? parseInt(Settings.get('networkBuffer'), 10) : 0;
        if (!(sec > 0) || !/^https?:\/\//i.test(path)) return;
        ['PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_FOR_RESUME'].forEach(function (when) {
            try {
                av().setBufferingParam(when, 'PLAYER_BUFFER_SIZE_IN_SECOND', sec);
                if (typeof Debug !== 'undefined') Debug.player('AV buffer ' + when + ' = ' + sec + ' s');
            } catch (e) {
                if (typeof Debug !== 'undefined')
                    Debug.player('AV buffer ' + when + ' refused: ' + (e && (e.message || e.name) || e));
            }
        });
    }

    /* onFallback gets a refusal in place of the error listener.  With
     * errorsOnly the no-progress watchdog stays out of it: a live stream
     * that is slow to start is not one the TV cannot play. */
    function avOpen(url, onFallback, errorsOnly) {
        var onStuck = errorsOnly ? null : onFallback;
        if (!av()) {
            if (onFallback) { onFallback('AVPlay API not available'); return; }
            emit('onerror', 'AVPlay API not available'); return;
        }
        var path = avplayUrl(url);
        if (typeof Debug !== 'undefined') Debug.player('AV open path=' + path);

        try { av().close(); } catch (e) {}
        try {
            av().open(path);
            if (typeof Debug !== 'undefined') Debug.player('AV open() returned');
        } catch (e) {
            if (typeof Debug !== 'undefined') Debug.error('AV open() threw: ' + (e.message || e));
            if (onFallback) { onFallback('open: ' + (e.message || e)); return; }
            emit('onerror', 'AVPlay open(): ' + (e.message || e));
            return;
        }
        avAskUhdDecoder(url);
        avSetNetworkBuffer(path);
        var subListener = function (duration, text, type, attr) {
            if (typeof Debug !== 'undefined')
                Debug.player('SUB cb dur=' + duration + ' type=' + type +
                             ' text=' + JSON.stringify(text || '').slice(0, 80) +
                             ' allowed=' + avNativeSubsAllowed);
            /* AVPlay fires this callback for embedded TEXT tracks selected
             * via setSelectTrack.  It ALSO fires one stray cue at file open
             * for whatever embedded TEXT track is the default-selected one,
             * even after setSilentSubtitle(true) — Tizen 5.0 firmware bug.
             * Only paint when the user has actually picked an embedded sub
             * via the CC menu; otherwise this would briefly flash the file's
             * default embedded language even when the user wants subs off
             * or has picked an external sub. */
            if (!avNativeSubsAllowed) return;
            showSubtitleText(text, duration);
        };

        try {
            av().setListener({
                onbufferingstart:    function () { avNoteBuffering(true);  emit('onbuffering', true);  },
                onbufferingcomplete: function () { avNoteBuffering(false); emit('onbuffering', false); },
                onstreamcompleted:   function () { emit('oncomplete'); },
                onerror:             function (e) {
                    if (onFallback) { onFallback('runtime: ' + (e && e.message || e)); return; }
                    emit('onerror', e);
                },
                onerrormsg:          function (c, m) {
                    if (onFallback) { onFallback('runtime: ' + (m || c)); return; }
                    emit('onerror', m || c);
                },
                onsubtitlechange: subListener,
                /* Some firmwares use the alternate name "onSubtitleEvent". */
                onSubtitleEvent:  subListener,
                /* Some firmwares deliver text subs through onevent with
                 * eventType === 'PLAYER_MSG_FRAGMENT_INFO' or 'SUBTITLE'. */
                onevent: function (eventType, eventData) {
                    if (typeof Debug !== 'undefined')
                        Debug.player('AV onevent ' + eventType + ' ' +
                                     (typeof eventData === 'string' ? eventData.slice(0, 80) :
                                      JSON.stringify(eventData || '').slice(0, 80)));
                    if (/sub/i.test(String(eventType)) && eventData) {
                        showSubtitleText(eventData, 5000);
                    }
                }
            });
        } catch (e) {}

        /* Also assign the subtitle callback directly on the av object — some
         * older Samsung TV firmwares require this older pattern in addition
         * to setListener. Harmless if the firmware ignores it. */
        try { av().onsubtitlechange = subListener; } catch (e) {}
        try { av().onSubtitleEvent  = subListener; } catch (e) {}

        try {
            av().prepareAsync(
                function () {
                    avSetDisplayRect();
                    avSetDisplayMethod();

                    /* Pre-apply the preferred external subtitle BEFORE play()
                     * through the JS time-poller, NOT AVPlay's native
                     * setExternalSubtitlePath.  The native renderer can't draw
                     * ASS/SSA on this firmware (and carried the mid-file seek
                     * bug); the poller paints every format into
                     * #subtitle-overlay, so it both fixes ASS and lets the
                     * user's size/font/position settings apply.  Keep AVPlay's
                     * own renderer silent so only our overlay shows.  (The CC
                     * menu and applyLanguagePreferences use the same path
                     * mid-playback.) */
                    applyAvSubtitleLanguageHintsToExtractedMp4();
                    var sub = pickPreferredExternalSubtitle();
                    if (sub) applyExternalSubtitleLive(sub);

                    try { av().play(); } catch (e) {}
                    avStartPolling(onStuck);
                    emit('onstatechange', 'playing');
                },
                function (err) {
                    var msg = err && err.message ? err.message : err;
                    if (typeof Debug !== 'undefined') Debug.error('AV prepareAsync failed: ' + msg);
                    if (onFallback) { onFallback('prepare: ' + msg); return; }
                    emit('onerror', 'prepare failed: ' + msg);
                }
            );
        } catch (e) {
            try { av().prepare(); av().play(); avStartPolling(onStuck); emit('onstatechange', 'playing'); }
            catch (e2) {
                if (typeof Debug !== 'undefined') Debug.error('AV prepare() threw: ' + (e2.message || e2));
                if (onFallback) { onFallback('prepare: ' + (e2.message || e2)); return; }
                emit('onerror', 'prepare failed: ' + (e2.message || e2));
            }
        }
    }

    /* ── HTML5 backend ────────────────────────────────────────────────── */
    var h5 = null;
    function h5el() {
        if (!h5) h5 = document.getElementById('html5-video');
        return h5;
    }
    var h5OpenWatchdog = null;
    var playerSubtitles = [];   // sibling subtitle files, regardless of backend

    /* Every subtitle track the container itself declares, read straight out
     * of the MKV header.  This exists because AVPlay's getTotalTrackInfo()
     * truncates its return array: a file holding 1 video + 1 audio + 40
     * subtitle tracks comes back with 32 entries, so the last ten subtitle
     * tracks are never offered.  The header costs ~130 KB to read however
     * big the movie is, and it is the list the CC menu counts. */
    var containerSubTracks     = [];
    var containerTracks        = [];   // every track the MKV header lists (describe())
    var mp4Tracks              = [];   // every track the MP4 moov lists (describe())
    var frameHdr               = '';   // what HdrSei.scan() found in the first video frame
    var frameHdrToken          = 0;
    var lastContainerListToken = 0;

    /* Which container an embedded-subtitle extractor exists for — 'MP4',
     * 'MKV' or null — judged from the URL's path and from every query
     * value: the SMB proxy and the transcode server both carry the real
     * filename in a parameter, so the path's extension alone misses them. */
    function embeddedSubContainer(url) {
        var u = String(url || '').split('#')[0];
        var q = u.indexOf('?');
        var names = [q < 0 ? u : u.slice(0, q)];
        if (q >= 0) {
            var params = u.slice(q + 1).split('&');
            for (var i = 0; i < params.length; i++) {
                var eq  = params[i].indexOf('=');
                var val = eq < 0 ? params[i] : params[i].slice(eq + 1);
                try { val = decodeURIComponent(val); } catch (e) {}
                names.push(val);
            }
        }
        for (var n = 0; n < names.length; n++) {
            var lower = names[n].toLowerCase();
            if (/\.(mp4|m4v|mov)$/.test(lower)) return 'MP4';
            if (/\.(mkv|webm)$/.test(lower))    return 'MKV';
        }
        if (sniffedContainer && sniffedContainer.uri === String(url || '')) return sniffedContainer.label;
        return null;
    }
    function looksLikeMatroska(url) { return embeddedSubContainer(url) === 'MKV'; }

    /* An address that does not name its file: a download link made of a
     * token, a link through a proxy (issue #280).  Nothing above can tell
     * what is behind it, so an MKV there had no track list and none of its
     * ASS tracks while the same film at an address ending in .mkv had them
     * all.  The first bytes say what it is; the two scans open() made for
     * nothing then run again.  Only for a plain http(s) file: a playlist
     * or a manifest names itself, and a file on a drive has its name. */
    var sniffedContainer    = null;     // { uri, label } for the file that's open
    var containerSniffToken = 0;
    function sniffUnnamedContainer(uri, file) {
        sniffedContainer = null;
        var token = ++containerSniffToken;
        if (file || embeddedSubContainer(uri)) return;
        if (!/^https?:/i.test(String(uri || '')) || sniffStreamType(uri) !== 'PROGRESSIVE') return;
        if (typeof MkvSubs === 'undefined' || !MkvSubs.sniffContainer) return;
        MkvSubs.sniffContainer(uri, function (label) {
            if (token !== containerSniffToken || !label) return;    // another file opened
            sniffedContainer = { uri: String(uri), label: label };
            if (typeof Debug !== 'undefined')
                Debug.player('the address does not name its file; its first bytes say ' + label);
            extractAndAppendEmbeddedSubs(uri, null);
            listContainerSubTracks(uri, null);
        });
    }

    /* What the first video frame says about HDR, for describe(): the
     * header can't tell HDR10+ from HDR10, and says nothing at all in a
     * file muxed without colour information (issue #200).  One short read
     * once the header is in; arg is the MKV layout or the MP4 track list. */
    function readFrameHdr(container, source, arg) {
        frameHdr = '';
        if (typeof HdrSei === 'undefined' || !container.readFirstVideoFrame) return;
        var token = ++frameHdrToken;
        try {
            container.readFirstVideoFrame(source, arg, function (err, bytes, nalLengthSize) {
                if (token !== frameHdrToken || err || !bytes) return;
                frameHdr = HdrSei.scan(bytes, nalLengthSize);
                if (typeof Debug !== 'undefined') Debug.player('first frame HDR: ' + (frameHdr || 'nothing declared'));
                if (frameHdr) emit('oninfoupdated');
            });
        } catch (e) {}
    }

    function listContainerSubTracks(uri, file) {
        ++frameHdrToken; frameHdr = '';
        containerSubTracks = [];
        containerTracks = [];
        containerLayout = null;
        containerFonts = null;
        containerFontsWaiter = null;
        var token = ++lastContainerListToken;
        if (!looksLikeMatroska(uri)) return;
        if (typeof MkvSubs === 'undefined' || !MkvSubs.listTracks) return;

        MkvSubs.listTracks(file || uri, function (err, tracks, layout) {
            if (token !== lastContainerListToken) return;   // another file opened
            if (err) {
                if (typeof Debug !== 'undefined')
                    Debug.warn('MKV header track list: ' + (err.message || err));
                loadMkvWholeIfNeeded(null);
                return;
            }
            containerTracks = tracks;
            containerLayout = layout || null;
            loadContainerFonts();          // an ASS file next to the video may be showing already
            emit('oninfoupdated');
            readFrameHdr(MkvSubs, file || uri, layout);
            containerSubTracks = tracks.filter(MkvSubs.isSubtitleTrack);
            if (typeof Debug !== 'undefined')
                Debug.player('MKV header declares ' + containerSubTracks.length +
                             ' subtitle track(s)' +
                             (layout && layout.size > 0 ? ', file ' + Math.round(layout.size / 1048576) + ' MB' : ''));
            emit('onsubsupdated');      // re-render the CC menu if it's open
            loadMkvWholeIfNeeded(layout);
        });
    }

    /* Bitmap subs (PGS, VobSub) hold pictures, not text: nothing in this
     * player can paint them, so a track carrying them is only selectable if
     * AVPlay itself will render it. */
    function containerSubExtractable(t) {
        return (typeof MkvSubs !== 'undefined' && MkvSubs.isTextSubtitleTrack)
            ? MkvSubs.isTextSubtitleTrack(t) : false;
    }

    /* Label for a track read out of the MKV header: the muxer's own name
     * ('SDH', 'Latin America'), the language tag, and whichever flags tell
     * two same-language tracks apart.  Bare: the "(embedded)" tag and the
     * ⚠ mark are added when the row is shown (embeddedRowName). */
    /* A language tag as it is shown: in capitals, and "ger" and "deu"
     * written the same way (js/osd-format.js, issue #226). */
    function langTag(lang) {
        return typeof OsdFormat !== 'undefined' ? OsdFormat.langCode(lang) : String(lang || '').toUpperCase();
    }

    function containerSubLabel(t) {
        var tag  = langTag(t.lang);
        var bits = [];
        if (t.name) bits.push(t.name);
        if (t.hearingImpaired && !/sdh|hearing/i.test(t.name || '')) bits.push('SDH');
        if (t.forced          && !/forced/i.test(t.name || ''))      bits.push('forced');
        if (!bits.length && t.lang && typeof LanguageList !== 'undefined') {
            /* Only worth adding when LanguageList actually knows the code —
             * otherwise nameFor() hands the code straight back and the row
             * would read '[CZE] cze'. */
            var human = LanguageList.nameFor(t.lang.split('-')[0]);
            if (human && human.toLowerCase() !== t.lang.toLowerCase()) bits.push(human);
        }
        return ((tag ? '[' + tag + '] ' : '') + bits.join(' · ')).replace(/\s+$/, '');
    }

    /* Two tracks can carry the same language and no distinguishing metadata —
     * a muxer that names one 'SDH' and only flags the other hearing-impaired
     * produces two identical rows.  Fall back to the container's track number
     * so the menu never offers the same label twice.  Works on the bare
     * baseName, before any tag or status is put around it. */
    function disambiguateLabels(rows, tracks) {
        var seen = {};
        var i;
        for (i = 0; i < rows.length; i++)
            seen[rows[i].baseName] = (seen[rows[i].baseName] || 0) + 1;
        for (i = 0; i < rows.length; i++) {
            if (seen[rows[i].baseName] < 2) continue;
            var num = tracks[i] && tracks[i].number;
            if (num) rows[i].baseName += ' · track ' + num;
        }
    }

    /* ── Subtitle labels ─────────────────────────────────────────────
     *
     * A track's state (still scanning, being extracted, cut short) is kept
     * in fields on its entry, never in its name, and put into words only
     * here, when the menu is built.  The name therefore stays what the
     * track is called — safe to match a language preference against — and
     * the status follows the UI language without anything having to parse
     * a label back apart.
     *
     *   status    'scanning' | 'extracting' | 'partial' | null
     *   progress  extraction percentage, for 'extracting'
     *   _ordinal  set on tracks named "Embedded subtitle N (MP4)", whose
     *             status reads inside the brackets */
    function subEntryName(e) {
        if (e._ordinal) {
            var key = e.status === 'scanning' ? 'subs.embeddedScanning'
                    : e.status === 'partial'  ? 'subs.embeddedPartial'
                    : 'subs.embedded';
            return I18n.t(key, e._ordinal, e._containerLabel);
        }
        // A file from the folder's Subs folder says so: "Subs/English.srt".
        var name = e._onDemand ? I18n.t('subs.embeddedTag', e.name) : (e.dir ? e.dir + '/' : '') + e.name;
        if (e.status === 'extracting') return I18n.t('subs.extracting', name, e.progress || 0);
        if (e.status === 'partial')    return I18n.t('subs.partial', name, e.cues.length);
        return name;
    }

    /* An embedded row the player hasn't read anything out of.  The ⚠ marks
     * a track nothing can reach: AVPlay never listed it, so it can't select
     * it, and its subs are bitmaps, so we can't extract them either.  Text
     * tracks past AVPlay's list are fine — they get read out of the
     * container on demand. */
    function embeddedRowName(row) {
        var name = I18n.t('subs.embeddedTag', row.baseName);
        return (row.beyondAvplay && !row.extractable) ? name + ' ⚠' : name;
    }
    /* ── Tracks AVPlay lists but cannot select ────────────────────────
     *
     * getTotalTrackInfo() stops at 32 entries, and setSelectTrack('TEXT', n)
     * only works for the tracks it returned: hand the firmware an index it
     * never advertised and the previous track simply keeps rendering, which
     * is what picking Vietnamese out of the tail of a 40-track file looks
     * like.  MkvSubs.extractTrack() reads that one track's text out of the
     * container through the cue index and the existing poller paints it —
     * the same path a sibling .srt takes, so it is the one path on this
     * firmware that is known to work.
     *
     * Entries made this way are marked _onDemand: they belong to an embedded
     * row in the CC menu rather than getting a row of their own, and they
     * must not count as "we extracted this file's subs" — that would hide
     * the embedded list the rest of the tracks live on. */
    var subsSource            = null;   // { uri, file } for the file that's open
    var activeTrackExtraction = null;
    var activeTrackEntry      = null;
    var trackExtractToken     = 0;
    /* True while the read in flight is the quiet one behind a track the
     * TV's own decoder is painting (see extractContainerTrack). */
    var activeTrackBackground = false;

    function cancelTrackExtraction(reason) {
        endSubHold('the read was stopped: ' + reason);
        clearTimeout(nativeSubVerifyTimer);
        ++trackExtractToken;
        activeTrackBackground = false;
        if (activeTrackExtraction && activeTrackExtraction.cancel) {
            activeTrackExtraction.cancel(reason);
        }
        /* Whatever it had got to stays usable, but it must stop claiming to
         * be still reading — and an entry with nothing in it is just a dead
         * row in the menu. */
        if (activeTrackEntry) {
            if (activeTrackEntry.cues && activeTrackEntry.cues.length) {
                activeTrackEntry.status = 'partial';
            } else {
                dropOnDemandEntry(activeTrackEntry);
            }
        }
        activeTrackExtraction = null;
        activeTrackEntry      = null;
    }

    function containerTrackNumbered(num) {
        for (var i = 0; i < containerTracks.length; i++)
            if (containerTracks[i] && containerTracks[i].number === num) return containerTracks[i];
        return null;
    }
    function onDemandEntryFor(trackNumber) {
        if (!(trackNumber > 0)) return null;
        for (var i = 0; i < playerSubtitles.length; i++) {
            if (playerSubtitles[i] && playerSubtitles[i]._mkvTrack === trackNumber)
                return playerSubtitles[i];
        }
        return null;
    }

    function dropOnDemandEntry(entry) {
        for (var i = 0; i < playerSubtitles.length; i++) {
            if (playerSubtitles[i] === entry) { playerSubtitles.splice(i, 1); break; }
        }
        h5Subtitles = playerSubtitles;
    }

    /* Which TEXT track AVPlay says it is rendering right now.  -1 when it
     * won't say, which is not the same as "none" and must not be read as a
     * failed selection. */
    function avActiveTextIndex() {
        try {
            var cur = av().getCurrentStreamInfo();
            for (var i = 0; cur && i < cur.length; i++) {
                if (cur[i].type === 'TEXT' || cur[i].type === 'SUBTITLE') return cur[i].index;
            }
        } catch (e) {}
        return -1;
    }

    /* setSelectTrack can return without complaint and still leave the old
     * track on screen — accepting a call and acting on it are different
     * things here, and this is the shape the bug takes for a user who picks
     * a language and watches the previous one carry on.  Give the firmware a
     * moment, then check what it actually selected and read the track out of
     * the container ourselves if it didn't move. */
    var nativeSubVerifyTimer = null;
    function verifyNativeSubSelection(row, wantIdx) {
        clearTimeout(nativeSubVerifyTimer);
        if (!row || !(row.mkvTrack > 0)) return;
        nativeSubVerifyTimer = setTimeout(function () {
            // Moved on since: an external sub, or subs off.
            if (currentExternalSub || !avNativeSubsAllowed) return;
            var got = avActiveTextIndex();
            if (got < 0 || got === wantIdx) return;
            if (typeof Debug !== 'undefined')
                Debug.warn('embedded sub: asked for TEXT ' + wantIdx + ', firmware still on ' +
                           got + ' — reading track ' + row.mkvTrack + ' out of the container');
            var how = extractContainerTrack(row);
            if (how) emit('onsubsupdated');
        }, 600);
    }

    /* Extraction failures the user can do something about (pick another
     * track, plug the drive in directly) read better than the parser's own
     * wording, which goes to the log. */
    function subExtractReason(err) {
        var m = (err && err.message) || String(err || 'unknown error');
        if (/no cue index|no block positions|no entries for track/.test(m))
            return I18n.t('subs.noIndex');
        if (/only text subtitles/.test(m))
            return I18n.t('subs.imageBased');
        return m.length > 80 ? m.slice(0, 77) + '…' : m;
    }

    /* Returns 'cached' when the track was already extracted, 'extracting'
     * when a read has just started, or null when this file can't supply it.
     *
     * `background` is the quiet variant for a track the TV's decoder is
     * already painting.  That decoder hands over one line at a time and
     * blanks the screen before each: a sign at the top and the dialogue
     * under it replace each other, and lines that overlap a long sign
     * arrive late, after it has ended (issue #174).  The poller shows every
     * line that is due, so the track is read out of the container behind
     * the decoder's back and takes over once all of it is in.  Until then,
     * and if the read fails, the decoder carries on: nothing is announced
     * and nothing is taken off screen.
     *
     * An ASS track that libass is to draw does not wait for all of it: the
     * decoder shows a typeset script as plain lines, and a file that opens
     * on a screen full of signs showed them that way for the seconds the
     * read took (issue #241).  The read starts at the playhead and the
     * renderer takes a script that is still coming in, so it takes over
     * with the first lines.  Should the read then fail, the decoder gets
     * the track back. */
    function extractContainerTrack(row, background) {
        var num = row && row.mkvTrack;
        if (!(num > 0)) return null;
        if (row.extractable === false) return null;   // bitmap subs: no text to read

        var existing = onDemandEntryFor(num);
        /* Already read once: nothing to do but point the poller at it. */
        if (existing && existing.status !== 'partial') {
            avNativeSubsAllowed = false;
            applyExternalSubtitleLive(existing);
            return 'cached';
        }
        if (typeof MkvSubs === 'undefined' || !MkvSubs.extractTrack || !subsSource) return null;

        var base  = row.baseName || I18n.t('subs.numbered', num);
        var entry;
        if (background && existing) return null;    // a half-read one: leave it be
        if (existing) {
            /* Abandoned half-read when another track was picked.  Start it
             * over — into the same array, which the poller already holds —
             * rather than leaving the gaps in place. */
            entry = existing;
            entry.cues.length = 0;
            if (entry._ass) entry._ass.lines.length = 0;
        } else {
            entry = {
                name:            base,
                lang:            row.lang || '',
                ext:             'srt',
                cues:            [],
                _extracted:      true,
                _onDemand:       true,
                _incremental:    true,
                _containerLabel: 'MKV',
                _mkvTrack:       num,
                _cueCount:       0
            };
            /* An ASS track keeps its script as well, for the renderer that
             * draws it whole (issue #241). */
            var declared = containerTrackNumbered(num);
            if (declared && declared.priv && /ASS|SSA/.test(declared.codec || ''))
                entry._ass = { header: String(declared.priv), lines: [] };
            /* A background read stays out of the list until it is whole:
             * an entry in the list is what the CC menu shows as the track. */
            if (!background) {
                playerSubtitles.push(entry);
                h5Subtitles = playerSubtitles;
            }
        }
        entry.status   = 'extracting';
        entry.progress = 0;

        if (!background) {
            /* Selected before a single cue has arrived: the poller holds this
             * array and paints whatever lands in it, so the track starts
             * showing while the rest of the file is still being read. */
            avNativeSubsAllowed = false;
            applyExternalSubtitleLive(entry);
            emit('onsubsupdated');
            emit('onsubnotice', I18n.t('subs.reading', base));
        }

        cancelTrackExtraction('another track picked');
        var token    = ++trackExtractToken;
        var lastEmit = 0;
        activeTrackEntry      = background ? null : entry;
        activeTrackBackground = !!background;

        /* The quiet read's track goes on screen in the decoder's place. */
        function takeOver() {
            playerSubtitles.push(entry);
            h5Subtitles = playerSubtitles;
            avNativeSubsAllowed = false;
            hideSubtitleText();
            applyExternalSubtitleLive(entry);
            emit('onsubsupdated');
        }
        var early = false;      // a quiet read that took over before it was whole
        var readOver = false, cuesTotal = 0;
        /* libass takes a track over from the decoder with the first lines
         * read, but not ahead of the file's fonts while those are on their
         * way: the decoder's plain lines for a moment longer beat signs in
         * the wrong font. */
        function takeOverEarly() {
            if (token !== trackExtractToken || !background || early) return;
            if (readOver) return;
            // Nothing on screen depends on it yet, unless libass is to draw it.
            if (!assWanted(entry) || currentExternalSub || !avNativeSubsAllowed) return;
            if (containerFontsOnTheWay()) { containerFontsWaiter = takeOverEarly; return; }
            early = true;
            /* From here on it is a read like one the viewer asked
             * for: picking another track leaves it marked partial. */
            activeTrackEntry      = entry;
            activeTrackBackground = false;
            takeOver();
            if (typeof Debug !== 'undefined')
                Debug.player('embedded sub: track ' + num + ' is ASS, full typesetting takes over ' +
                             'while it is read (' + entry.cues.length + ' of ' + cuesTotal + ' cues so far)');
        }

        activeTrackExtraction = MkvSubs.extractTrack(subsSource.file || subsSource.uri, num, {
            cues:      entry.cues,
            ass:       entry._ass || null,
            startAtMs: currentTime(),      // ms, same as the poller reads
            onCues: function (have, total) {
                if (token !== trackExtractToken) return;
                if (background && !early) {
                    cuesTotal = total;
                    takeOverEarly();
                    if (!early) return;
                }
                entry._cueCount = have;
                entry.progress  = total ? Math.round(have * 100 / total) : 0;
                /* The CC menu re-renders on this event and takes focus with
                 * it, so it fires at a pace a user can live with. */
                var now = Date.now();
                if (now - lastEmit < 3000) return;
                lastEmit = now;
                emit('onsubsupdated');
            }
        }, function (err, res) {
            if (token !== trackExtractToken) return;
            readOver = true;
            /* Read to the end, or not at all: if the renderer is not up or
             * on its way by now, there is nothing to wait for. */
            if (err || !assSub) setTimeout(function () { if (!assSub) endSubHold('the track is not drawn by the renderer'); }, 0);
            activeTrackExtraction = null;
            activeTrackEntry      = null;
            entry._cueCount       = entry.cues.length;

            var expected = (res && res.expected) || 0;
            /* How much of the track was read is counted in lines, not in
             * cues: a typeset script is full of signs that are only a
             * drawing, which make no cue.  Counted in cues, a One Pace
             * episode read whole came to 1962 of 4466 and was handed back
             * to the decoder ten seconds in (issue #241). */
            var got = (res && res.read >= 0) ? res.read : entry.cues.length;
            if (early) {
                if (err || got < expected * 0.9) {
                    /* A script with holes in it: the decoder still has the
                     * track selected, and gets it back. */
                    dropOnDemandEntry(entry);
                    if (currentExternalSub === entry) {
                        stopExternalSubtitle();
                        currentExternalSub = null;
                        avNativeSubsAllowed = true;
                        try { av().setSilentSubtitle(false); } catch (e) {}
                    }
                    emit('onsubsupdated');
                    if (typeof Debug !== 'undefined')
                        Debug.warn('embedded sub: track ' + num + ' not readable from the container (' +
                                   (err ? (err.message || err) : got + ' of ' + expected + ' lines') +
                                   '), back to the TV decoder');
                    return;
                }
                entry.status = null;
                emit('onsubsupdated');
                if (typeof Debug !== 'undefined')
                    Debug.player('embedded sub: track ' + num + ' read from the container (' +
                                 entry.cues.length + ' cues)');
                return;
            }
            if (background) {
                activeTrackBackground = false;
                /* Only a whole track is worth swapping to: the decoder's
                 * one-at-a-time lines beat a track with holes in it. */
                if (err || !entry.cues.length || got < expected * 0.9) {
                    if (typeof Debug !== 'undefined')
                        Debug.player('embedded sub: track ' + num + ' not readable from the ' +
                                     'container (' + (err ? (err.message || err)
                                         : got + ' of ' + expected + ' lines') +
                                     '), staying on the TV decoder');
                    return;
                }
                // Moved on since: subs off, or a sidecar picked.
                if (currentExternalSub || !avNativeSubsAllowed) {
                    if (typeof Debug !== 'undefined')
                        Debug.player('embedded sub: track ' + num + ' read, not taking over (' +
                                     (currentExternalSub ? 'a subtitle file is showing' : 'subtitles off') + ')');
                    return;
                }
                entry.status = null;
                takeOver();
                if (typeof Debug !== 'undefined')
                    Debug.player('embedded sub: track ' + num + ' read from the container (' +
                                 entry.cues.length + ' cues), painting it here from now on');
                return;
            }

            if (err && !entry.cues.length) {
                /* Nothing to paint: take the entry back out rather than
                 * leaving a selected track that shows nothing, and put the
                 * reason on screen. */
                dropOnDemandEntry(entry);
                if (currentExternalSub === entry) {
                    stopExternalSubtitle();
                    currentExternalSub = null;
                }
                emit('onsubsupdated');
                emit('onsubnotice', I18n.t('subs.cantRead', base, subExtractReason(err)));
                return;
            }
            entry.status = err ? 'partial' : null;
            emit('onsubsupdated');
            if (typeof Debug !== 'undefined')
                Debug.player('on-demand sub track ' + num + ': ' + entry.cues.length + ' cues' +
                             (err ? ' (incomplete: ' + (err.message || err) + ')' : ''));
        });
        if (background && assWanted(entry)) beginSubHold();
        return 'extracting';
    }

    /* Legacy alias — older code paths used h5Subtitles directly */
    var h5Subtitles = playerSubtitles;
    function h5DurationMs(v) {
        var d = v && v.duration;
        return d && isFinite(d) ? d * 1000 : 0;     // a live stream has none
    }
    function h5Open(url, opts) {
        var v = h5el();
        var viaHls = !!(opts && opts._hls);         // HLS.js hands the element its pieces
        v.style.display = 'block';
        h5ApplyAspect();
        // playerSubtitles is set in open() for both backends; keep alias
        h5Subtitles = playerSubtitles;

        while (v.firstChild) v.removeChild(v.firstChild);
        var lower = String(url).toLowerCase().split('?')[0];
        var isMkv = /\.mkv$/.test(lower);
        var sourceType = null;
        if (isMkv || /\.webm$/.test(lower))                    sourceType = 'video/webm';
        else if (/\.mp4$/.test(lower) || /\.m4v$/.test(lower)) sourceType = 'video/mp4';
        else if (/\.mov$/.test(lower))                         sourceType = 'video/mp4';
        else if (/\.ogg$/.test(lower) || /\.ogv$/.test(lower)) sourceType = 'video/ogg';

        if (viaHls) {
            sourceType = null;
        } else if (sourceType) {
            var source = document.createElement('source');
            source.src = url;
            source.type = sourceType;
            v.appendChild(source);
            if (typeof Debug !== 'undefined') Debug.player('H5 source url=' + url + ' type=' + sourceType);
        } else {
            v.src = url;
        }

        /* HTML5 <video> on Tizen 5.0 chromium silently swallows unsupported
         * formats — no `error` event, no `loadedmetadata`, just hangs.  Bail
         * out after 6s with a clear message instead of waiting for the global
         * watchdog. */
        clearTimeout(h5OpenWatchdog);
        h5OpenWatchdog = viaHls ? null : setTimeout(function () {
            if (!v.duration || v.duration === 0 || isNaN(v.duration)) {
                if (typeof Debug !== 'undefined')
                    Debug.error('H5 timeout: no metadata after 6s' + (isMkv ? ' (MKV)' : ''));
                if (isMkv) {
                    emit('onerror', 'MKV not supported by this TV');
                } else {
                    emit('onerror', 'HTML5 video: file format not supported');
                }
            }
        }, 6000);

        v.onloadedmetadata = function () {
            clearTimeout(h5OpenWatchdog);
            if (typeof Debug !== 'undefined') Debug.player('H5 metadata loaded; duration=' + v.duration + 's');
        };
        v.oncanplay = function () {
            if (typeof Debug !== 'undefined') Debug.player('H5 canplay');
            try { v.play(); } catch (e) {}
        };
        v.onplaying = function () {
            if (typeof Debug !== 'undefined') Debug.player('H5 playing');
            emit('onstatechange', 'playing');
        };
        v.onpause = function () {
            if (typeof Debug !== 'undefined') Debug.player('H5 paused');
            emit('onstatechange', 'paused');
        };
        v.onwaiting = function () { emit('onbuffering', true); };
        v.onstalled = function () { emit('onbuffering', true); };
        v.onplaying = function () { emit('onbuffering', false); emit('onstatechange', 'playing'); };
        v.ontimeupdate = function () {
            emit('onprogress', { state: 'PLAYING', time: (v.currentTime||0) * 1000, duration: h5DurationMs(v) });
        };
        v.onended = function () {
            if (typeof Debug !== 'undefined') Debug.player('H5 ended');
            emit('oncomplete');
        };
        v.onerror = function () {
            var err = v.error;
            var code = err ? err.code : 0;
            var msg = ({1:'aborted', 2:'network error', 3:'decode error', 4:'unsupported source'})[code] || ('code ' + code);
            if (typeof Debug !== 'undefined') Debug.error('H5 error: ' + msg);
            emit('onerror', 'HTML5 video: ' + msg);
        };
        if (!viaHls) v.load();
    }

    /* ── HLS through the browser engine (issue #255) ─────────────────────
     * When AVPlay refuses an HLS stream, the same address is played through
     * Media Source Extensions: HLS.js reads the playlists and feeds the
     * <video> element of the HTML5 backend.  Everything that backend does
     * (pause, seek, aspect, sidecar subtitles) then works as for a file.
     * The picture is capped where the TV's MSE stops (HlsFallback.maxHeight).
     * If this fails before anything played, the error is AVPlay's own with
     * a note, so the app words it as the refusal it was; the details of
     * both are in the debug log. */
    var h5Hls = null;
    var hlsOpenToken = 0;
    function h5HlsStop() {
        ++hlsOpenToken;
        if (h5Hls) { try { h5Hls.destroy(); } catch (e) {} h5Hls = null; }
    }
    function avReasonAsError(reason) {
        reason = String(reason);
        if (/^runtime: /.test(reason)) return reason.slice(9);
        if (/^prepare: /.test(reason)) return 'prepare failed: ' + reason.slice(9);
        if (/^open: /.test(reason))    return 'AVPlay open(): ' + reason.slice(6);
        return reason;
    }
    function openHlsOverMse(url, opts, reason) {
        var token = ++hlsOpenToken;
        var avError = avReasonAsError(reason);
        function note(s) { if (typeof Debug !== 'undefined') Debug.player('HLS over MSE: ' + s); }
        function fail(why) {
            if (typeof Debug !== 'undefined') Debug.error('HLS over MSE: ' + why);
            emit('onerror', avError + '; HLS over MSE failed too');
        }
        note('AVPlay refused the stream (' + avError + '), trying the browser engine');
        try { if (av()) av().close(); } catch (e) {}
        avStopPolling();
        emit('onbuffering', true);
        HlsFallback.load(function (err, Hls) {
            if (token !== hlsOpenToken) return;
            var usable = false;
            try { usable = !err && !!Hls && Hls.isSupported(); } catch (e) {}
            if (!usable) { fail(err ? (err.message || String(err)) : 'this TV has no Media Source Extensions for it'); return; }
            try {
                note('HLS.js ' + Hls.version + ', MSE takes HEVC: ' +
                     MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') + ' (hvc1) ' +
                     MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"') + ' (hev1)');
            } catch (e) {}
            var hls;
            try { hls = new Hls({ enableWorker: false }); }     // nothing to transmux off the main thread for fMP4
            catch (e2) { fail('HLS.js: ' + (e2.message || e2)); return; }

            var po = document.getElementById('player-object');
            if (po) po.style.display = 'none';
            backend = BACKEND_HTML5;
            var o = {};
            for (var k in opts) o[k] = opts[k];
            o._hls = true;
            h5Open(url, o);
            h5Hls = hls;

            var started = false;
            hls.on(Hls.Events.MANIFEST_PARSED, function () {
                var levels = hls.levels || [];
                var cap = HlsFallback.capIndex(levels, HlsFallback.maxHeight(tizenMajor()));
                if (cap >= 0) hls.autoLevelCapping = cap;
                note(levels.length + ' qualities this TV can take' +
                     (cap >= 0 ? ', kept to ' + (levels[cap].height || '?') + 'p and lower' : '') +
                     ', ' + (hls.audioTracks || []).length + ' audio tracks');
                try { h5el().play(); } catch (e) {}
            });
            hls.on(Hls.Events.FRAG_BUFFERED, function () {
                if (!started) { started = true; note('first piece buffered'); }
            });
            hls.on(Hls.Events.ERROR, function (evt, data) {
                if (!data || hls !== h5Hls) return;
                var what = data.type + ' / ' + data.details +
                           (data.error && data.error.message ? ' (' + data.error.message + ')' : '');
                if (!data.fatal) { note('recovered from ' + what); return; }
                h5HlsStop();
                if (started) {
                    if (typeof Debug !== 'undefined') Debug.error('HLS over MSE: ' + what);
                    emit('onerror', 'HLS over MSE: ' + what);
                } else fail(what);
            });
            try {
                hls.loadSource(url);
                hls.attachMedia(h5el());
            } catch (e3) { h5HlsStop(); fail('HLS.js: ' + (e3.message || e3)); }
        });
    }

    /* ── Public API ───────────────────────────────────────────────────── */

    /* Sniff stream type from URL — informational, used to log + decide backend. */
    function sniffStreamType(url) {
        var lower = String(url).toLowerCase().split('?')[0];
        if (lower.indexOf('rtsp://') === 0)  return 'RTSP';
        if (lower.indexOf('rtmp://') === 0)  return 'RTMP';
        if (lower.indexOf('mms://')  === 0)  return 'MMS';
        if (/\.m3u8?$/.test(lower))          return 'HLS';
        if (/\.mpd$/.test(lower))            return 'DASH';
        if (/\.ism\/?(?:manifest)?$/.test(lower)) return 'SMOOTH';   // lower case: `lower` is
        if (isLocalUrl(url))                 return 'LOCAL';
        return 'PROGRESSIVE';
    }

    /* Extract embedded text-subtitle tracks from an MP4 / MKV / WebM and
     * append them to playerSubtitles so they appear in the CC menu alongside
     * any sibling SRTs, painted by the same poller.
     *
     * Workaround for the firmware bug where AVPlay's setSelectTrack('TEXT')
     * only delivers the first cue — a track shows in the menu, gets picked,
     * and nothing appears on screen.  That bug does not care where the bytes
     * come from, so the extraction runs for a URL as well as for a drive:
     * MP4 Range-reads the moov and the subtitle samples alone, which is as
     * cheap over HTTP as it is locally.  A remote MKV is the exception —
     * MkvSubs.extract() pulls the whole file in, which over a network is
     * the movie downloaded twice, so it keeps to listContainerSubTracks()
     * plus the cue-index read of the one track that gets picked.
     *
     * Fire-and-forget — extraction runs in parallel with avOpen().  If the
     * user has a preferred subtitle language and the matching track gets
     * extracted, we apply it after the fact via applyExternalSubtitleLive(),
     * which renders without seeking the playhead. */
    var lastExtractToken = 0;
    var activeEmbeddedSubExtraction = null;
    var wholeMkvPending = null;     // { url, file }: an MKV on a drive whose header is being read
    function cancelEmbeddedSubExtraction(reason) {
        ++lastExtractToken;
        wholeMkvPending = null;
        if (activeEmbeddedSubExtraction && activeEmbeddedSubExtraction.cancel) {
            activeEmbeddedSubExtraction.cancel(reason);
        }
        activeEmbeddedSubExtraction = null;
    }
    function extractAndAppendEmbeddedSubs(url, file) {
        var label = embeddedSubContainer(url);
        var extractor;
        mp4Tracks = [];
        if (label === 'MP4' && typeof Mp4Subs !== 'undefined')      extractor = Mp4Subs;
        else if (label === 'MKV' && typeof MkvSubs !== 'undefined') extractor = MkvSubs;
        else return;

        if (!isLocalUrl(url)) {
            if (!/^https?:/i.test(String(url || ''))) return;   // rtsp, udp, …
            if (label === 'MKV') {
                if (typeof Debug !== 'undefined')
                    Debug.player('MKV over a URL: tracks come from the header, ' +
                                 'the picked one is read through the cue index');
                return;
            }
        }

        if (label === 'MKV') {
            /* Not read here.  Its tracks come from the header and the one
             * that is picked is read through the cue index, a few hundred
             * short reads, as for an MKV over a URL.  Only a file without a
             * cue index is still loaded whole, and that is known once the
             * header is in (loadMkvWholeIfNeeded). */
            wholeMkvPending = { url: url, file: file || null };
            return;
        }

        var token = ++lastExtractToken;
        if (typeof Debug !== 'undefined') Debug.player(label + ' sub extract: starting on ' + url);

        if (extractor.extractIncremental) {
            var entriesByTrack = {};
            activeEmbeddedSubExtraction = extractor.extractIncremental(file || url, {
                /* The MP4 moov, every track: what the INFO panel shows for
                 * HDR comes from here (issue #132). */
                onContainer: function (tracks) {
                    if (token !== lastExtractToken || label !== 'MP4') return;
                    mp4Tracks = tracks || [];
                    emit('oninfoupdated');
                    readFrameHdr(Mp4Subs, file || url, mp4Tracks);
                },
                onTracks: function (tracks) {
                    if (token !== lastExtractToken) return;
                    var languageHints = label === 'MP4' ? getAvSubtitleLanguageHints() : [];
                    if (languageHints.length !== tracks.length) languageHints = [];

                    for (var i = 0; i < tracks.length; i++) {
                        var s = tracks[i];
                        var hintedLang = languageHints[i] && languageHints[i].lang;
                        var entry = {
                            name: I18n.t('subs.embedded', i + 1, label),
                            lang: subtitleLang(s.lang, hintedLang),
                            ext: 'srt',
                            _extracted: true,
                            _incremental: true,
                            _containerLabel: label,
                            _ordinal: i + 1,
                            status: 'scanning',
                            _trackId: s.id,
                            _nativeTextIndex: languageHints[i] && languageHints[i].index,
                            _cueCount: 0,
                            cues: s.cues
                        };
                        entriesByTrack[s.id] = entry;
                        playerSubtitles.push(entry);
                    }
                    h5Subtitles = playerSubtitles;
                    emit('onsubsupdated');
                    // The language preference may select the live track now;
                    // its poller will begin rendering as cues arrive.
                    if (tracks.length) onMp4SubExtractionDone();
                },
                onCues: function (trackId, cues) {
                    if (token !== lastExtractToken) return;
                    var entry = entriesByTrack[trackId];
                    if (entry) entry._cueCount = cues.length;
                },
                onComplete: function () {
                    if (token !== lastExtractToken) return;
                    activeEmbeddedSubExtraction = null;
                    for (var key in entriesByTrack) {
                        var entry = entriesByTrack[key];
                        entry.status = null;
                        entry._cueCount = entry.cues.length;
                    }
                    emit('onsubsupdated');
                },
                onError: function (err) {
                    if (token !== lastExtractToken) return;
                    activeEmbeddedSubExtraction = null;
                    for (var key in entriesByTrack)
                        entriesByTrack[key].status = 'partial';
                    emit('onsubsupdated');
                    if (typeof Debug !== 'undefined') Debug.warn(label + ' incremental sub extract failed: ' + (err.message || err));
                }
            });
        }
    }

    /* Every text track of an MKV on a drive at once, by loading the file
     * whole: for a file of up to 200 MB that has no cue index, where no
     * track can be read on its own.  It was done for every MKV at every
     * open, which filled 200 MB of memory to make what the cue index gives
     * for a few hundred short reads, and with a size check that could be
     * missed took a whole film in (issue #273). */
    function loadMkvWholeIfNeeded(layout) {
        var pending = wholeMkvPending;
        wholeMkvPending = null;
        if (!pending || typeof MkvSubs === 'undefined' || !MkvSubs.extract) return;
        if (layout) {
            if (layout.cuesPos >= 0 || layout.cuesElementPos >= 0) return;      // read per track, when picked
            if (!containerSubTracks.some(containerSubExtractable)) return;      // no text in it to read
        }
        if (typeof Debug !== 'undefined')
            Debug.player('MKV ' + (layout ? 'has no cue index' : 'header not read') +
                         ': its text tracks are read by loading the file whole, if it is small');
        loadMkvWhole(pending.url, pending.file);
    }
    function loadMkvWhole(url, file) {
        var label = 'MKV';
        var token = ++lastExtractToken;
        /* The handle is kept: leaving the player stops the load.  The size
         * comes from the file itself where there is one. */
        activeEmbeddedSubExtraction = MkvSubs.extract(url, function (err, subs) {
            if (token !== lastExtractToken) return;
            activeEmbeddedSubExtraction = null;
            if (err) {
                if (typeof Debug !== 'undefined') Debug.warn(label + ' sub extract failed: ' + (err.message || err));
                return;
            }
            if (!subs || !subs.length) {
                if (typeof Debug !== 'undefined') Debug.player(label + ' sub extract: no text tracks found');
                return;
            }
            if (typeof Debug !== 'undefined')
                Debug.player(label + ' sub extract: ' + subs.length + ' track(s) — writing to wgt-private-tmp');

            var remaining = subs.length;
            subs.forEach(function (s, i) {
                MkvSubs.writeSrtToTmp(s.srt, 'track' + i + '_' + (s.lang || 'unk'), function (werr, rec) {
                    remaining--;
                    if (token !== lastExtractToken) return;
                    if (werr || !rec) {
                        if (typeof Debug !== 'undefined') Debug.warn('writeSrtToTmp: ' + ((werr && (werr.message || werr)) || 'no record'));
                    } else {
                        playerSubtitles.push({
                            name:       I18n.t('subs.embedded', i + 1, label),
                            lang:       s.lang || '',
                            ext:        'srt',
                            file:       rec.file,
                            uri:        rec.uri,
                            fullPath:   rec.fullPath,
                            _extracted: true,
                            _containerLabel: label,
                            _ordinal:   i + 1,
                            _cueCount:  s.cues.length,
                            _ass:       s.ass || null
                        });
                        if (typeof Debug !== 'undefined')
                            Debug.player('extracted sub written: lang=' + (s.lang || '?') +
                                         ' cues=' + s.cues.length + ' fullPath=' + rec.fullPath);
                    }
                    if (remaining === 0) onMp4SubExtractionDone();
                });
            });
        }, { sizeFrom: file || url }) || null;
    }
    // Old name kept as alias for any cached references.
    var extractAndAppendMp4Subs = extractAndAppendEmbeddedSubs;

    function onMp4SubExtractionDone() {
        h5Subtitles = playerSubtitles;
        emit('onsubsupdated');

        // Auto-apply preferred language to one of the just-extracted tracks
        // if nothing is currently showing.
        if (currentExternalSub) return;
        if (backend !== BACKEND_AVPLAY) return;
        if (typeof Settings === 'undefined') return;
        var pref = Settings.get('subtitleLang');
        if (!pref || pref === 'off') return;
        var pick = pickPreferredExternalSubtitle();
        if (pick) {
            if (typeof Debug !== 'undefined')
                Debug.player('auto-apply extracted sub after open: ' + pick.name);
            // Extraction finishes after play() has started, so this is a
            // mid-playback apply — use the no-seek poller path.
            applyExternalSubtitleLive(pick);
        }
    }

    function open(url, opts) {
        opts = opts || {};
        // Last-resort Network access check; app.js normally checks before this.
        if (typeof NetworkAccess !== 'undefined' && !NetworkAccess.allows(url)) {
            emit('onerror', NetworkAccess.refusal(NetworkAccess.hostOf(url)).message);
            return;
        }
        cancelEmbeddedSubExtraction('opening another file');
        h5HlsStop();                    // a stream HLS.js was still feeding
        containerSubTracks = [];        // previous file's header list
        containerLayout = null;
        containerFonts = null;
        containerFontsWaiter = null;
        ++lastContainerListToken;       // and any header read still in flight
        ++containerSniffToken;          // and a look at the first bytes
        sniffedContainer = null;
        playerSubtitles = (opts.subtitles) ? opts.subtitles.slice() : [];
        h5Subtitles = playerSubtitles;
        serverAudio = (opts.serverAudio && opts.serverAudio.tracks &&
                       opts.serverAudio.tracks.length > 1) ? opts.serverAudio : null;
        stopExternalSubtitle();    // clear any previous file's poller
        /* The previous file's subtitle is not showing any more.  Left set, it
         * made the next file (auto-play) look as if a sidecar were on: the
         * read-out ASS track never took over from the TV's decoder, so full
         * typesetting showed nothing until the player was left (issue #241). */
        currentExternalSub = null;
        endSubHold('new file', true);
        cancelTrackExtraction('new file');
        subsSource = null;
        avNativeSubsAllowed = false;   // don't paint AVPlay's stray first-cue at file open
        currentSpeed = 1;          // playback speed is per-file; reset every open
        backend = pickBackend(url);
        var streamType = sniffStreamType(url);
        if (typeof Debug !== 'undefined') Debug.player('open url=' + url + ' (type=' + streamType + ', backend=' + backend + ', subs=' + playerSubtitles.length + ')');

        if (backend === BACKEND_HTML5) {
            // Hide AVPlay's object so the HTML5 video element is the only thing rendering
            var po = document.getElementById('player-object');
            if (po) po.style.display = 'none';
            h5Open(url, opts);
        } else {
            var v = h5el();
            if (v) v.style.display = 'none';
            var po2 = document.getElementById('player-object');
            if (po2) po2.style.display = 'block';

            // In parallel with avOpen: scan the file for embedded text
            // subtitle tracks (MP4 / MKV / WebM) and route them through the
            // working external-subtitle pipeline — for a file on a drive and
            // for an MP4 at an http(s) URL alike (a network stream, the SMB
            // proxy).  No-op for unsupported containers.  Keyed off
            // opts.sourceUri rather than url so it still fires when a file
            // is being *played* through the transcode server — then `url` is
            // an HLS manifest with no container to sniff, while the bytes
            // still come from the original source.
            var subsSourceUri = opts.sourceUri || url;
            /* Kept for the whole file: picking a track the TV can't select
               means going back to these bytes for that one track's text. */
            subsSource = { uri: subsSourceUri, file: opts.file || null };
            extractAndAppendEmbeddedSubs(subsSourceUri, opts.file);
            /* Independent of extraction, and not limited to local files: the
             * header read works over the SMB proxy too, and it is the only
             * thing that sees every track in a big multi-language mux. */
            listContainerSubTracks(subsSourceUri, opts.file);
            sniffUnnamedContainer(subsSourceUri, opts.file);

            // For local files routed to AVPlay (currently: .mkv), supply a
            // fallback so we degrade gracefully to HTML5 if AVPlay can't
            // open the path or never actually decodes. Network URLs get
            // no fallback — they surface errors normally.
            if (isLocalUrl(url)) {
                avOpen(url, function (reason) {
                    // For MKV there's no point falling back to the HTML5
                    // <video> element — Tizen's chromium can't demux Matroska,
                    // so it would only produce the misleading "MKV not
                    // supported" message.  AVPlay DOES support the MKV
                    // container on these TVs, so a failure here is almost
                    // always a codec inside it (most often DTS/TrueHD audio,
                    // sometimes AV1 / HEVC-10bit video).  Surface that instead.
                    if (isMkvUrl(url)) {
                        if (typeof Debug !== 'undefined')
                            Debug.player('AV MKV failed, no HTML5 fallback: ' + reason);
                        try { if (av()) av().close(); } catch (e) {}
                        avStopPolling();
                        emit('onerror', 'MKV_CODEC: ' + reason);
                        return;
                    }
                    if (typeof Debug !== 'undefined')
                        Debug.player('AV local-file fallback → HTML5: ' + reason);
                    try { if (av()) av().close(); } catch (e) {}
                    avStopPolling();
                    if (po2) po2.style.display = 'none';
                    backend = BACKEND_HTML5;
                    if (v) v.style.display = 'block';
                    h5Open(url, opts);
                });
            } else if (streamType === 'HLS' && opts.hlsWay === 'mse' && typeof HlsFallback !== 'undefined') {
                /* app.js already knows AVPlay refuses this stream (hls-ways.js)
                 * and asks for the browser engine straight away. */
                openHlsOverMse(url, opts, opts.hlsReason || 'AVPlay refused this stream before');
            } else if (streamType === 'HLS' && typeof HlsFallback !== 'undefined' && opts.hlsWay !== 'avplay' &&
                       (!opts.sourceUri || opts.sourceUri === url)) {
                /* A stream from the web that AVPlay refuses is tried once
                 * more through the browser engine (issue #255).  Not for
                 * what the transcode server or a proxy sends: that is made
                 * for AVPlay.  Any other error is reported as it always was.
                 * With hlsWay 'avplay' the caller decides what comes next
                 * and gets the refusal as an error. */
                var hlsTried = false;
                avOpen(url, function (reason) {
                    if (hlsTried) return;           // AVPlay reports a refusal twice
                    if (!HlsFallback.wanted(reason)) { emit('onerror', avReasonAsError(reason)); return; }
                    hlsTried = true;
                    openHlsOverMse(url, opts, reason);
                }, true);
            } else {
                avOpen(url);
            }
        }
    }

    function play() {
        endSubHold('play', true);
        resumeSubtitleClear();
        if (backend === BACKEND_HTML5) { try { h5el().play(); } catch (e) {} emit('onstatechange', 'playing'); }
        else if (backend === BACKEND_AVPLAY) {
            try { av().play(); } catch (e) {}
            emit('onstatechange', 'playing');
        }
    }
    function pause() {
        endSubHold('paused by the viewer', true);
        holdSubtitleClear();
        if (backend === BACKEND_HTML5) { try { h5el().pause(); } catch (e) {} emit('onstatechange', 'paused'); }
        else if (backend === BACKEND_AVPLAY) { try { av().pause(); } catch (e) {} emit('onstatechange', 'paused'); }
    }
    function togglePause() {
        var st = state();
        if (st === 'PLAYING') pause();
        else                  play();
    }
    function stop() {
        endSubHold('playback stopped', true);
        clearTimeout(h5OpenWatchdog);
        cancelEmbeddedSubExtraction('playback stopped');
        cancelTrackExtraction('playback stopped');
        ++containerSniffToken;      // a look at the first bytes still under way
        stopExternalSubtitle();
        hideSubtitleText();
        currentExternalSub = null;
        avNativeSubsAllowed = false;
        // Always fully tear down BOTH backends — some firmwares leave the
        // hidden one alive (auto-replaying audio on view switch).
        h5HlsStop();
        var v = h5el();
        if (v) {
            try { v.pause(); } catch (e) {}
            try { v.currentTime = 0; } catch (e) {}
            try { v.removeAttribute('src'); } catch (e) {}
            // Detach any <track>/<source> children
            while (v.firstChild) v.removeChild(v.firstChild);
            try { v.load(); } catch (e) {}
            v.style.display = 'none';
        }
        avStopPolling();
        try { if (av()) av().stop();  } catch (e) {}
        try { if (av()) av().close(); } catch (e) {}

        backend = BACKEND_NONE;
        h5Subtitles = [];
        emit('onstatechange', 'stopped');
    }
    function seekRel(deltaMs) {
        endSubHold('seek');
        dropHeldSubtitle();
        if (backend === BACKEND_HTML5) {
            var v = h5el();
            try {
                var t = v.currentTime + (deltaMs / 1000);
                v.currentTime = Math.max(0, Math.min(v.duration ? v.duration - 0.5 : t, t));
            } catch (e) {}
        } else if (backend === BACKEND_AVPLAY) {
            try {
                var ct = av().getCurrentTime();
                var d  = av().getDuration();
                var to = Math.max(0, Math.min(d ? d - 1000 : ct + deltaMs, ct + deltaMs));
                av().seekTo(to);
            } catch (e) {}
        }
    }
    /* onDone (optional) fires when the seek actually completes — AVPlay
     * seeks are asynchronous and can take seconds on network sources, and
     * they land on a keyframe rather than the requested position, so
     * callers that track the playhead can't infer completion from time
     * samples alone.  Fires on failure too (there is nothing to wait for). */
    function seekTo(ms, onDone) {
        endSubHold('seek');
        dropHeldSubtitle();
        var fired = false;
        var done = onDone ? function () {
            if (fired) return;
            fired = true;
            onDone();
        } : null;
        if (backend === BACKEND_HTML5) {
            try {
                var v = h5el();
                if (done) v.addEventListener('seeked', function h() {
                    v.removeEventListener('seeked', h);
                    if (done) done();
                });
                v.currentTime = Math.max(0, ms / 1000);
            } catch (e) { if (done) done(); }
        } else if (backend === BACKEND_AVPLAY) {
            try {
                if (done) av().seekTo(Math.max(0, ms), done, done);
                else      av().seekTo(Math.max(0, ms));
            } catch (e) { if (done) done(); }
        } else if (done) done();
    }
    function currentTime() {
        if (backend === BACKEND_HTML5)    return (h5el().currentTime || 0) * 1000;
        if (backend === BACKEND_AVPLAY)   { try { return av().getCurrentTime(); } catch (e) { return 0; } }
        return 0;
    }
    function duration() {
        if (backend === BACKEND_HTML5)    return h5DurationMs(h5el());
        if (backend === BACKEND_AVPLAY)   { try { return av().getDuration(); } catch (e) { return 0; } }
        return 0;
    }

    /* What's playing, for the INFO panel (issue #128): what AVPlay reports,
     * filled in from the container header (MKV, or the MP4 moov, issue #132)
     * where AVPlay says nothing — the codec's name, the picture size, and
     * HDR, which only the container knows.
     * Every field may be empty; the panel leaves out what it doesn't have. */
    function prettyCodec(fourCC) {
        // "video/x-h265" on newer firmware, where older ones said "HEVC".
        return OsdFormat.videoCodec(fourCC);
    }
    function describe() {
        var d = { container: embeddedSubContainer((subsSource && subsSource.uri) || '') || '',
                  duration: duration(), video: { codec: '', width: 0, height: 0, bitrate: 0 },
                  audio: [], subtitles: 0, hdr: null };
        if (backend === BACKEND_AVPLAY) {
            try {
                var info = av().getTotalTrackInfo();
                for (var i = 0; i < info.length; i++) {
                    if (info[i].type !== 'VIDEO') continue;
                    var p = parseAvExtraInfo(info[i].extra_info);
                    d.video = { codec: prettyCodec(p.codec), width: p.width, height: p.height,
                                bitrate: p.bitrate };
                    break;
                }
            } catch (e) {}
        } else if (backend === BACKEND_HTML5) {
            try { d.video.width = h5el().videoWidth || 0; d.video.height = h5el().videoHeight || 0; }
            catch (e) {}
        }
        try {
            var t = getTracks();
            d.audio = t.audio.map(function (a) { return a.name; });
            for (var si = 0; si < t.subtitle.length; si++)
                if (!t.subtitle[si].off && !t.subtitle[si].muted) d.subtitles++;
        } catch (e) {}
        if (containerTracks.length && typeof MkvSubs !== 'undefined' && MkvSubs.describeHdr) {
            var vt = null, aud = [];
            for (var ci = 0; ci < containerTracks.length; ci++) {
                if (!vt && MkvSubs.isVideoTrack(containerTracks[ci])) vt = containerTracks[ci];
                if (MkvSubs.isAudioTrack(containerTracks[ci])) aud.push(containerTracks[ci]);
            }
            if (vt) {
                if (!d.video.codec)  d.video.codec  = MkvSubs.codecName(vt.codec);
                if (!d.video.width)  { d.video.width = vt.width; d.video.height = vt.height; }
            }
            if (!d.audio.length) d.audio = aud.map(function (a) {
                return [langTag(a.lang), MkvSubs.codecName(a.codec)].filter(Boolean).join(' · ');
            });
            d.hdr = MkvSubs.describeHdr(containerTracks);
        } else if (mp4Tracks.length && typeof Mp4Subs !== 'undefined' && Mp4Subs.describeHdr) {
            var mv = Mp4Subs.videoTrack(mp4Tracks);
            if (mv) {
                if (!d.video.codec) d.video.codec = Mp4Subs.codecName(mv.video.codec);
                if (!d.video.width) { d.video.width = mv.video.width; d.video.height = mv.video.height; }
            }
            d.hdr = Mp4Subs.describeHdr(mp4Tracks);
        }
        if (typeof HdrSei !== 'undefined') d.hdr = HdrSei.refine(d.hdr, frameHdr);
        return d;
    }
    function state() {
        if (backend === BACKEND_HTML5) {
            var v = h5el();
            if (v.paused)  return 'PAUSED';
            if (v.ended)   return 'IDLE';
            return v.readyState >= 3 ? 'PLAYING' : 'READY';
        }
        if (backend === BACKEND_AVPLAY) { try { return av().getState(); } catch (e) { return 'NONE'; } }
        return 'NONE';
    }
    function setDisplayRect() {
        applyAspect();
    }

    /* Audio codecs Samsung TVs can't decode in-app, no matter the firmware:
     *   - DTS / DTS-HD / DTS:X  — Samsung dropped DTS licensing years ago.
     *   - TrueHD / MLP (Dolby)  — only ever handled via HDMI/eARC bitstream
     *                             passthrough to an AVR, never decoded in-app.
     * AVPlay reports these in extra_info.fourCC as DTS / DTSHD / TRUEHD / MLP
     * (spelling varies by firmware), so match loosely.  When the only/active
     * audio track uses one of these, the file plays silently (or AVPlay errors
     * out entirely) — the fix is to switch to another track or transcode the
     * audio, never to "fix the container". */
    function isUndecodableAudioCodec(codec) {
        // Leading word boundary only — catches the firmware spelling variants
        // (DTS, DTS-HD, DTSHD, DTS:X, DCA, TRUEHD, TrueHD, MLP) without a
        // trailing \b dropping the no-separator forms like "DTSHD".
        return /\b(dts|dca|truehd|mlp)/i.test(String(codec || ''));
    }

    /* Audio the TV can decode but may not hand to a soundbar untouched.
     *
     * HDMI-ARC / optical carry either LPCM or an IEC 61937-framed bitstream,
     * and only Dolby Digital / DD+ have that framing here.  Anything else —
     * FLAC, AAC, PCM, Vorbis, Opus — the TV decodes itself, and what leaves the
     * set is LPCM, which plain ARC only carries as 2.0.  So a 5.1 FLAC track
     * plays fine and still arrives at the soundbar as stereo (issue #63).
     * Nothing on the TV side can change that; the fix is to re-encode to Dolby
     * upstream, which the transcode server's surround setting does.
     *
     * eARC does carry multichannel LPCM: an AAC 5.1 track reaches a Sonos Arc
     * as PCM 5.1 (issue #226).  The app cannot see which of the two the TV
     * has, so the note in the track menu says "may", and only there. */
    function isDownmixedAudio(codec, channels) {
        if (!(channels > 2)) return false;
        return !/\b(ac-?3|eac-?3|e-ac-3|ddp?|dolby)/i.test(String(codec || ''));
    }

    /* "audio/mpeg" from AVPlay is MP3 or AAC, and it does not say which.
     * MP3 when the file is one, or when its MKV header lists MPEG audio
     * and no AAC; AAC otherwise, which is what a film nearly always has. */
    function mpegAudioIsMp3() {
        if (/\.mp[23a]($|[?#])/i.test(String((subsSource && subsSource.uri) || ''))) return true;
        var mpeg = false, aac = false;
        for (var i = 0; i < containerTracks.length; i++) {
            var id = String(containerTracks[i].codec || '');
            if (/^A_MPEG\/L[123]/.test(id)) mpeg = true;
            if (/^A_AAC/.test(id)) aac = true;
        }
        return mpeg && !aac;
    }

    /* AVPlay's extra_info field is a JSON string with fields like
     *   { "language":"eng", "channels":2, "fourCC":"AAC", ... }
     * for audio, and similar for subtitles.  Older firmwares hand back
     * a plain string instead.  Return {label, lang, codec} either way. */
    function parseAvExtraInfo(raw) {
        if (!raw) return { label: '', lang: '', codec: '', bitrate: 0 };
        var s = String(raw).trim();
        var obj = null;
        if (s.charAt(0) === '{') {
            try { obj = JSON.parse(s); } catch (e) {}
        }
        if (!obj) {
            // Not JSON — use as-is, and look for a 3-letter ISO code in it
            var m = s.match(/\b([a-z]{2,3})\b/i);
            return { label: s, lang: m ? m[1].toLowerCase() : '', codec: s, channels: 0,
                     width: 0, height: 0, bitrate: 0 };
        }
        // Firmware differs in how it spells the keys ("Width", "Bit_rate").
        var lower = {};
        for (var k in obj) if (Object.prototype.hasOwnProperty.call(obj, k)) lower[k.toLowerCase()] = obj[k];
        obj = lower;
        var lang  = (obj.language || obj.lang || obj.track_lang || '').toString().toLowerCase();
        var codec = (obj.fourcc || obj.codec || '').toString();
        var parts = [];
        if (lang) parts.push(langTag(lang));
        // "AAC" and "5.1" rather than "audio/mpeg" and "6ch" (issue #226).
        var short = typeof OsdFormat !== 'undefined';
        if (codec) parts.push(short ? OsdFormat.audioCodec(codec, mpegAudioIsMp3()) : codec);
        var channels = parseInt(obj.channels, 10) || 0;
        if (channels) parts.push(short ? OsdFormat.channels(channels) : channels + 'ch');
        return {
            label: parts.join(' · ') || s, lang: lang, codec: codec, channels: channels,
            // VIDEO entries carry the frame size; the crop modes need it.
            width:  parseInt(obj.width,  10) || 0,
            height: parseInt(obj.height, 10) || 0,
            bitrate: parseInt(obj.bit_rate || obj.bitrate, 10) || 0   // bits/s, VIDEO entries
        };
    }

    /* A subtitle track's language: what the file says, and what AVPlay
     * says only when the file names none.  A 2020 set (Tizen 5.5) cuts
     * the code to two letters and pads it: "pol" comes back as "po  ",
     * which is no language, so a Polish track never matched Polish.
     * "und" is cut to "un  " the same way and says nothing either. */
    function subtitleLang(fromFile, fromTv) {
        var file = String(fromFile || '').replace(/^\s+|\s+$/g, '');
        if (file && file.toLowerCase() !== 'und') return file;
        var tv = String(fromTv || '').replace(/^\s+|\s+$/g, '');
        return tv && !/^und?$/i.test(tv) ? tv : file;
    }

    // AVPlay can know a language the MP4 metadata does not name; see
    // subtitleLang for which of the two counts.
    function getAvSubtitleLanguageHints() {
        var hints = [];
        try {
            var info = av().getTotalTrackInfo();

            for (var i = 0; i < info.length; i++) {
                var t = info[i];
                if (t.type !== 'TEXT' && t.type !== 'SUBTITLE') continue;

                var parsed = parseAvExtraInfo(t.extra_info);
                hints.push({
                    index: t.index,
                    lang: parsed.lang || '',
                    codec: parsed.codec || ''
                });
            }
        } catch (e) {}

        return hints;
    }

    function applyAvSubtitleLanguageHintsToExtractedMp4() {
        if (!playerSubtitles || !playerSubtitles.length) return;

        var hints = getAvSubtitleLanguageHints();
        if (!hints.length) return;

        var hintIndex = 0;
        var mp4ExtractedCount = 0;
        for (var c = 0; c < playerSubtitles.length; c++) {
            if (playerSubtitles[c] && playerSubtitles[c]._extracted &&
                playerSubtitles[c]._containerLabel === 'MP4') {
                mp4ExtractedCount++;
            }
        }
        if (hints.length !== mp4ExtractedCount) return;

        for (var i = 0; i < playerSubtitles.length; i++) {
            var sub = playerSubtitles[i];
            if (!sub || !sub._extracted || sub._containerLabel !== 'MP4') continue;

            var hint = hints[hintIndex++];
            if (!hint) continue;

            sub._nativeTextIndex = hint.index;
            sub.lang = subtitleLang(sub.lang, hint.lang);
        }
    }

    /* ── Track info ─────────────────────────────────────────────────────
     *
     * For AVPlay (HTTP streams): native enumeration via getTotalTrackInfo().
     * For HTML5 (local files):
     *   - audio:    video.audioTracks (when present — chromium 47 has it,
     *               newer chromium dropped it; Tizen 5.0 is the right vintage).
     *   - subtitle: the sibling subtitle files passed in opts.subtitles, plus
     *               any embedded textTracks the video exposes. */
    function getTracks() {
        var out = { audio: [], subtitle: [{ index: -1, name: I18n.t('common.off'), off: true, active: false }] };

        if (backend === BACKEND_AVPLAY) {
            // Show native AVPlay-reported embedded subtitle tracks as a
            // fallback when extraction wasn't possible (unsupported codec,
            // file too large, etc.).  When we DID extract working SRTs,
            // suppress the native (broken-on-Tizen-5.0) entries so the
            // user doesn't see duplicates where only one actually works.
            var extractedCount = 0;
            for (var ei = 0; ei < playerSubtitles.length; ei++) {
                /* On-demand tracks belong to an embedded row, not to a row
                 * of their own — counting them here would suppress the very
                 * list they were picked from. */
                if (playerSubtitles[ei]._extracted && !playerSubtitles[ei]._onDemand)
                    extractedCount++;
            }
            var hasExtracted = extractedCount > 0;
            var showEmbed = !hasExtracted;
            // How many text tracks AVPlay itself sees.  When that's more than
            // we managed to extract, tracks are missing from the menu — the
            // extractors only handle text subs (S_TEXT/*, tx3g), so PGS /
            // VobSub image subs and anything unreadable drop out silently.
            // Counting them lets the menu say so instead of just looking short.
            var nativeTextCount = 0;

            /* Pull the currently-selected track indices so we can mark
             * the matching menu entries as active.  AVPlay returns either
             * type 'TEXT' or 'SUBTITLE' depending on firmware version. */
            var activeAudioIdx = -1;
            var activeTextIdx  = -1;
            try {
                var cur = av().getCurrentStreamInfo();
                if (cur && cur.length) {
                    for (var ci = 0; ci < cur.length; ci++) {
                        if (cur[ci].type === 'AUDIO') activeAudioIdx = cur[ci].index;
                        else if (cur[ci].type === 'TEXT' || cur[ci].type === 'SUBTITLE')
                            activeTextIdx = cur[ci].index;
                    }
                }
            } catch (e) {}

            /* AVPlay's own TEXT tracks, in the order it reports them. */
            var avTextTracks = [];
            try {
                var info = av().getTotalTrackInfo();
                for (var i = 0; i < info.length; i++) {
                    var t = info[i];
                    var parsed = parseAvExtraInfo(t.extra_info);
                    if (t.type === 'VIDEO') continue;
                    if (t.type === 'AUDIO') {
                        var unsupported = isUndecodableAudioCodec(parsed.codec);
                        // Not silent, but perhaps flattened: multichannel audio
                        // in a format the TV can't bitstream reaches a soundbar
                        // on plain ARC as stereo however many channels the file
                        // has.  Say so in the track menu rather than leaving
                        // the user to wonder.
                        var downmixed = !unsupported &&
                                        isDownmixedAudio(parsed.codec, parsed.channels);
                        var note = unsupported ? ' — ' + I18n.t('audio.notSupported')
                                 : downmixed   ? ' — ' + I18n.t('audio.downmixed')
                                 : '';
                        var bare = parsed.label || I18n.t('audio.numbered', t.index);
                        out.audio.push({
                            index:  t.index,
                            // Flag codecs the TV can't decode right in the
                            // label so the user knows why a track is silent.
                            // short is the name without that, for the badge
                            // on the player's top bar (issue #226).
                            name:   bare + note,
                            short:  bare,
                            lang:   parsed.lang || '',
                            codec:  parsed.codec || '',
                            channels: parsed.channels || 0,
                            unsupported: unsupported,
                            downmixed: downmixed,
                            type:   'AVPLAY',
                            active: (t.index === activeAudioIdx)
                        });
                    } else if (t.type === 'TEXT' || t.type === 'SUBTITLE') {
                        avTextTracks.push({
                            index: t.index,
                            label: parsed.label || I18n.t('subs.numbered', t.index),
                            lang:  parsed.lang || ''
                        });
                    }
                }
            } catch (e) {}
            if (serverAudio) out.audio = serverAudioRows(serverAudio);

            nativeTextCount = avTextTracks.length;

            /* What the container declares beats what AVPlay admits to.  When
             * the MKV header found more subtitle tracks than
             * getTotalTrackInfo() returned, its array was truncated, so drive
             * the menu off the header and continue AVPlay's index sequence
             * over the tail.  The indices are contiguous in every firmware
             * we've seen, so extrapolating from the reported ones is the only
             * way to name a track AVPlay never listed. */
            if (showEmbed && containerSubTracks.length > avTextTracks.length) {
                var step = (avTextTracks.length >= 2)
                    ? (avTextTracks[1].index - avTextTracks[0].index) : 1;
                if (!step) step = 1;
                var firstIdx = avTextTracks.length ? avTextTracks[0].index : 0;

                if (typeof Debug !== 'undefined')
                    Debug.player('CC menu: container has ' + containerSubTracks.length +
                                 ' subtitle track(s), AVPlay listed ' + avTextTracks.length +
                                 ' — extrapolating indices from ' + firstIdx + ' step ' + step);

                var containerRows = [];
                var containerGot  = [];
                for (var mi = 0; mi < containerSubTracks.length; mi++) {
                    var ct    = containerSubTracks[mi];
                    var known = avTextTracks[mi];
                    var cIdx  = known ? known.index : (firstIdx + mi * step);
                    /* A track already read out of the container is named
                     * from its entry — that carries the extraction's state. */
                    var got   = onDemandEntryFor(ct.number);
                    containerGot.push(got);
                    containerRows.push({
                        index:  'embed:' + cIdx,
                        baseName: containerSubLabel(ct),
                        lang:   ct.lang || (known && known.lang) || '',
                        type:   'AVPLAY_EMBED',
                        /* The container's own track number, which is what
                         * our extractor addresses tracks by — AVPlay's index
                         * is no use to it — and whether it holds text at
                         * all, so a bitmap track fails on the spot instead
                         * of after a read that could never work. */
                        mkvTrack:     ct.number,
                        extractable:  containerSubExtractable(ct),
                        beyondAvplay: !known,
                        /* The track AVPlay opened on — the file's default.
                         * Not the same as showing: it is only painted once
                         * selected through setSubtitleTrack. */
                        avCurrent:    cIdx === activeTextIdx,
                        active: got ? (currentExternalSub === got)
                                    : (!currentExternalSub && avNativeSubsAllowed &&
                                       cIdx === activeTextIdx)
                    });
                }
                disambiguateLabels(containerRows, containerSubTracks);
                for (var ri = 0; ri < containerRows.length; ri++) {
                    containerRows[ri].name = containerGot[ri] ? subEntryName(containerGot[ri])
                                                              : embeddedRowName(containerRows[ri]);
                    out.subtitle.push(containerRows[ri]);
                }
            } else if (showEmbed) {
                /* The header lists the same tracks: its language counts, and
                 * names the row the way the longer list above does. */
                var sameList   = containerSubTracks.length === avTextTracks.length;
                var nativeRows = [], nativeGot = [];
                for (var ni = 0; ni < avTextTracks.length; ni++) {
                    var nt  = avTextTracks[ni];
                    /* Same ordinal in the container's own list, where we have
                     * one: it carries the track number our extractor needs
                     * if the firmware turns the selection down. */
                    var cnt = containerSubTracks[ni];
                    var ext = cnt ? onDemandEntryFor(cnt.number) : null;
                    var ntLang = sameList ? subtitleLang(cnt.lang, nt.lang)
                                          : (nt.lang || (cnt && cnt.lang) || '');
                    nativeGot.push(ext);
                    nativeRows.push({
                        index:  'embed:' + nt.index,
                        baseName: sameList && cnt.lang && cnt.lang === ntLang && ntLang !== 'und'
                                ? containerSubLabel(cnt) : nt.label,
                        lang:   ntLang,
                        type:   'AVPLAY_EMBED',
                        mkvTrack:    cnt ? cnt.number : 0,
                        extractable: cnt ? containerSubExtractable(cnt) : false,
                        avCurrent:   nt.index === activeTextIdx,
                        // Only count as active if it's the currently selected
                        // TEXT track, we are actually painting it, AND no
                        // external sub is overriding it.
                        active: ext ? (currentExternalSub === ext)
                                    : (!currentExternalSub && avNativeSubsAllowed &&
                                       nt.index === activeTextIdx)
                    });
                }
                if (sameList) disambiguateLabels(nativeRows, containerSubTracks);
                for (var nr = 0; nr < nativeRows.length; nr++) {
                    nativeRows[nr].name = nativeGot[nr] ? subEntryName(nativeGot[nr])
                                                        : I18n.t('subs.embeddedTag', nativeRows[nr].baseName);
                    out.subtitle.push(nativeRows[nr]);
                }
            }

            // External sibling subtitle files — always listed; this is the
            // reliable rendering path on this firmware.  Extracted-from-MP4
            // subs live in the same array but get a slightly different label
            // so the user can tell where they came from.
            for (var k = 0; k < playerSubtitles.length; k++) {
                var s = playerSubtitles[k];
                if (s._onDemand) continue;      // shown as its embedded row
                var label = (s.lang ? '[' + langTag(s.lang) + '] ' : '') + subEntryName(s);
                out.subtitle.push({
                    index:  'ext:' + k,
                    name:   label,
                    lang:   s.lang || '',
                    loose:  !!s.loose,      // matched by SubMatch's looser rules
                    type:   s._extracted ? 'AVPLAY_EXTRACTED' : 'AVPLAY_EXTERNAL',
                    active: (currentExternalSub === s)
                });
            }

            /* Account for tracks the extractor couldn't take.  A muted row is
             * not selectable (nothing can render them) but it stops the list
             * from silently under-reporting what's in the file.  The
             * container's own count is the honest one where we have it —
             * AVPlay's is short whenever its array was truncated. */
            var declaredTextCount = Math.max(nativeTextCount, containerSubTracks.length);
            if (hasExtracted && declaredTextCount > extractedCount) {
                var missing = declaredTextCount - extractedCount;
                out.subtitle.push({
                    index:  'missing',
                    name:   I18n.t(missing === 1 ? 'subs.missingOne' : 'subs.missingMany', missing),
                    muted:  true,
                    active: false
                });
            }

            // "Off" entry is the default in out.subtitle[0].  It's active when
            // nothing else is — i.e. no external sub picked AND no embedded
            // TEXT track being rendered.
            var anySubActive = false;
            for (var si = 1; si < out.subtitle.length; si++) {
                if (out.subtitle[si].active) { anySubActive = true; break; }
            }
            out.subtitle[0].active = !anySubActive;
            return out;
        }

        if (backend === BACKEND_HTML5) {
            var v = h5el();

            // Audio tracks: HLS.js has the stream's own list (issue #255);
            // otherwise only on browsers that expose audioTracks
            if (h5Hls && h5Hls.audioTracks && h5Hls.audioTracks.length > 1) {
                for (var hj = 0; hj < h5Hls.audioTracks.length; hj++) {
                    var ht = h5Hls.audioTracks[hj];
                    out.audio.push({
                        index:  hj,
                        name:   (ht.lang ? '[' + langTag(ht.lang) + '] ' : '') + (ht.name || I18n.t('audio.numbered', hj)),
                        type:   'HLS_AUDIO',
                        active: hj === h5Hls.audioTrack
                    });
                }
            } else if (v.audioTracks && v.audioTracks.length) {
                for (var j = 0; j < v.audioTracks.length; j++) {
                    var at = v.audioTracks[j];
                    out.audio.push({
                        index:  j,
                        name:   at.label || at.language || I18n.t('audio.numbered', j),
                        type:   'HTML5_AUDIO',
                        active: !!at.enabled
                    });
                }
            }

            // External sibling subtitles
            for (var k = 0; k < h5Subtitles.length; k++) {
                var s = h5Subtitles[k];
                out.subtitle.push({
                    index:  k,
                    name:   (s.lang ? '[' + langTag(s.lang) + '] ' : '') + subEntryName(s),
                    lang:   s.lang || '',
                    loose:  !!s.loose,
                    type:   'HTML5_EXTERNAL',
                    active: false  // set when activated
                });
            }

            // Currently-attached <track> elements — mark the active one
            if (v.textTracks && v.textTracks.length) {
                for (var t = 0; t < v.textTracks.length; t++) {
                    if (v.textTracks[t].mode === 'showing' && out.subtitle[t + 1]) {
                        out.subtitle[t + 1].active = true;
                        out.subtitle[0].active = false;
                    }
                }
                if (!out.subtitle.slice(1).some(function (x) { return x.active; })) {
                    out.subtitle[0].active = true;
                }
            } else {
                out.subtitle[0].active = true;
            }
        }

        return out;
    }

    /* The audio tracks of a file that plays through the transcode server.
     * Its stream carries one track, so AVPlay's own list has one row; the
     * server says what the file holds, and app.js opens the file again with
     * the track picked (rows of type 'SERVER').  None of them is marked as
     * not supported: the server re-encodes whichever is asked for. */
    var serverAudio = null;        // { tracks: [{ index, codec, channels, lang, title }], active }
    function serverAudioRows(sa) {
        var short = typeof OsdFormat !== 'undefined';
        return sa.tracks.map(function (t) {
            var parts = [];
            if (t.lang && t.lang !== 'und') parts.push(langTag(t.lang));
            if (t.codec) parts.push(short ? OsdFormat.audioCodec(t.codec, true) : t.codec);
            if (t.channels) parts.push(short ? OsdFormat.channels(t.channels) : t.channels + 'ch');
            if (t.title) parts.push(t.title);
            return {
                index:  t.index,
                name:   parts.join(' · ') || I18n.t('audio.numbered', t.index),
                lang:   t.lang || '',
                codec:  t.codec || '',
                channels: t.channels || 0,
                unsupported: false,
                downmixed: false,
                type:   'SERVER',
                active: t.index === sa.active
            };
        });
    }

    /* Is `wanted` a different audio track from the one playing?  An unknown
     * current track (-1) counts as different: better a switch too many than
     * a pick that does nothing. */
    function audioSwitchNeeded(currentIdx, wanted) {
        return currentIdx < 0 || currentIdx !== wanted;
    }
    function setAudioTrack(index) {
        /* The rows are the server's, and AVPlay has the one track: there is
         * nothing here to switch.  app.js opens the file again instead. */
        if (serverAudio) return;
        if (backend === BACKEND_AVPLAY) {
            /* Tizen 5.0 firmware bugs piled on each other:
             *   1. setSelectTrack('AUDIO', N) throws PLAYER_ERROR_INVALID_OPERATION
             *      when AVPlay is in the PAUSED state — so to swap while
             *      paused we have to briefly resume, swap, then re-pause.
             *   2. Even when accepted in PLAYING, the audio decoder keeps
             *      draining whatever it had already buffered with the old
             *      track — so the user hears no change unless we force a
             *      buffer flush.  A seek to where playback already is does
             *      it, but a seek lands on the keyframe before its target,
             *      so the picture steps back a second or two however exact
             *      the target is (issue #196).  That step is the price of
             *      the switch being heard on older TVs, so it stays.
             *
             * Picking the track that is already playing does nothing at
             * all: there is nothing to switch, so nothing to restart.
             *
             * Sequence:
             *   - record saved state + time + current AUDIO index
             *   - if PAUSED, av().play() to leave the invalid-op state
             *   - setSelectTrack('AUDIO', N)
             *   - seekTo(current time) to flush old buffered audio
             *   - if originally PAUSED, av().pause() (with a small delay so
             *     the swap can settle before we cycle state again).
             *
             * Cost: ~200 ms of visible playback when the user does this
             * while paused.  Better than the previous "nothing happens".
             */
            var savedMs = 0;
            var savedState = 'NONE';
            try {
                savedState = av().getState();
                savedMs    = av().getCurrentTime();
            } catch (e) {}
            var beforeIdx = -1;
            try {
                var before = av().getCurrentStreamInfo();
                if (before && before.length) {
                    for (var bi = 0; bi < before.length; bi++) {
                        if (before[bi].type === 'AUDIO') { beforeIdx = before[bi].index; break; }
                    }
                }
            } catch (e) {}
            if (typeof Debug !== 'undefined')
                Debug.player('setSelectTrack AUDIO ' + index + ' (state=' + savedState +
                             ' t=' + savedMs + 'ms before=' + beforeIdx + ')');
            if (!audioSwitchNeeded(beforeIdx, index)) {
                if (typeof Debug !== 'undefined') Debug.player('  already on that track, nothing to do');
                return;
            }

            var resumedFromPause = false;
            if (savedState === 'PAUSED') {
                try {
                    av().play();
                    resumedFromPause = true;
                    if (typeof Debug !== 'undefined') Debug.player('  briefly resuming PAUSED → PLAYING for setSelectTrack');
                } catch (e) {
                    if (typeof Debug !== 'undefined') Debug.warn('  could not resume to PLAYING: ' + (e.message || e));
                }
            }

            try {
                av().setSelectTrack('AUDIO', index);
            } catch (e) {
                if (typeof Debug !== 'undefined') Debug.error('setSelectTrack AUDIO threw: ' + (e.message || e));
                if (resumedFromPause) { try { av().pause(); } catch (e2) {} }
                return;
            }

            // Flush old buffer.  Skip near start-of-file (nothing buffered to flush).
            if (savedMs > 1000) {
                var flushTo = savedMs;
                try { flushTo = Math.max(savedMs, av().getCurrentTime() || 0); } catch (e) {}
                try { av().seekTo(flushTo); } catch (e) {}
                if (typeof Debug !== 'undefined') Debug.player('  audio-track flush seek → ' + flushTo + 'ms');
            }

            // Confirm the change registered.
            try {
                var after = av().getCurrentStreamInfo();
                if (after && after.length) {
                    for (var ai = 0; ai < after.length; ai++) {
                        if (after[ai].type === 'AUDIO') {
                            if (typeof Debug !== 'undefined')
                                Debug.player('  getCurrentStreamInfo now reports AUDIO index=' + after[ai].index);
                            break;
                        }
                    }
                }
            } catch (e) {}

            if (resumedFromPause) {
                /* Defer the re-pause briefly.  Without the delay AVPlay
                 * processes pause() before the swap can take effect and the
                 * track change gets lost (decoder freezes on the old track
                 * instead).  200 ms is enough for the swap + flush to settle. */
                setTimeout(function () {
                    try { av().pause(); } catch (e) {}
                    if (typeof Debug !== 'undefined') Debug.player('  audio-track: re-paused after swap');
                }, 200);
            }
            return;
        }
        if (backend === BACKEND_HTML5) {
            var v = h5el();
            if (h5Hls && h5Hls.audioTracks && h5Hls.audioTracks.length > 1) {
                try { h5Hls.audioTrack = index; } catch (e) {}
                return;
            }
            if (v.audioTracks) {
                for (var i = 0; i < v.audioTracks.length; i++)
                    v.audioTracks[i].enabled = (i === index);
            }
        }
    }

    /* `sel` is a whole row from getTracks() where the caller has one — an
     * embedded row needs its container track number as well as AVPlay's
     * index, because the two paths that can render it are addressed
     * differently.  A bare index still works for older callers.
     *
     * Returns how the track is being rendered: 'native', 'external',
     * 'cached', 'extracting', 'off', or null when nothing could take it. */
    /* A subtitle that turned up while the file plays (online-subs.js), put
     * in the list and shown.  Returns what setSubtitleTrack does. */
    function addSubtitle(sub) {
        playerSubtitles.push(sub);
        h5Subtitles = playerSubtitles;
        var k = playerSubtitles.length - 1;
        var how = setSubtitleTrack(backend === BACKEND_AVPLAY ? 'ext:' + k : k);
        emit('onsubsupdated');
        return how;
    }

    function setSubtitleTrack(sel) {
        var row   = (sel && typeof sel === 'object') ? sel : null;
        var index = row ? row.index : sel;

        if (backend === BACKEND_AVPLAY) {
            hideSubtitleText();
            stopExternalSubtitle();

            clearTimeout(nativeSubVerifyTimer);
            if (activeTrackBackground) cancelTrackExtraction('subtitle selection changed');

            // "Off"
            if (index === -1 || index === undefined || index === 'off' || (row && row.off)) {
                try { av().setSilentSubtitle(true); } catch (e) {}
                avNativeSubsAllowed = false;
                currentExternalSub = null;   // allow re-selecting the same sub later
                return 'off';
            }

            // External subtitle file: render via the JS time-poller so the
            // switch doesn't seek (see applyExternalSubtitleLive).  This is a
            // mid-playback switch by definition — the CC menu is only reachable
            // once the OSD is up, i.e. after playback has started.
            if (typeof index === 'string' && index.indexOf('ext:') === 0) {
                var k = parseInt(index.slice(4), 10);
                var sub = playerSubtitles[k];
                if (!sub) return null;
                avNativeSubsAllowed = false;
                applyExternalSubtitleLive(sub);
                if (typeof Debug !== 'undefined')
                    Debug.player('external sub via JS poller (no-seek): ' + sub.name);
                return 'external';
            }

            // Embedded subtitle: "embed:<i>"
            var embedIdx = (typeof index === 'string' && index.indexOf('embed:') === 0)
                ? parseInt(index.slice(6), 10)
                : index;

            /* Past the end of AVPlay's own track list its setSelectTrack is
             * a no-op — it doesn't fail, it just leaves the track that was
             * already showing on screen.  Read those out of the container
             * instead; it's the only thing that renders them. */
            if (row && row.beyondAvplay) {
                var how = extractContainerTrack(row);
                if (how) return how;
                if (typeof Debug !== 'undefined')
                    Debug.warn('embedded sub ' + embedIdx + ': past AVPlay\'s list and not ' +
                               'extractable — nothing can render it');
                return null;
            }

            /* Read out of the container earlier in this file: paint that, it
             * shows overlapping lines where the decoder shows one. */
            var have = (row && row.mkvTrack > 0) ? onDemandEntryFor(row.mkvTrack) : null;
            if (have && have.status !== 'partial') {
                var cachedHow = extractContainerTrack(row);
                if (cachedHow) return cachedHow;
            }

            /* The TV's decoder paints from here on: whatever was read or
             * loaded before is not what is showing.  Left set, it kept this
             * track's read-out copy from taking over later (issue #241). */
            currentExternalSub = null;
            avNativeSubsAllowed = true;
            try { av().setSilentSubtitle(false); } catch (e) {}
            var selected = false;
            try {
                av().setSelectTrack('TEXT', embedIdx);
                selected = true;
                if (typeof Debug !== 'undefined')
                    Debug.player('embedded sub: setSelectTrack TEXT ' + embedIdx + ' accepted');
            } catch (e) {
                try {
                    av().setSelectTrack('SUBTITLE', embedIdx);
                    selected = true;
                    if (typeof Debug !== 'undefined')
                        Debug.player('embedded sub: setSelectTrack SUBTITLE ' + embedIdx + ' accepted');
                } catch (e2) {
                    if (typeof Debug !== 'undefined')
                        Debug.warn('embedded sub: setSelectTrack ' + embedIdx +
                                   ' rejected: ' + (e2.message || e2));
                }
            }
            /* The firmware refused a track it had listed: fall back to
             * reading it out of the container, same as the tail tracks. */
            if (!selected) {
                var alt = extractContainerTrack(row);
                if (alt) return alt;
                return null;
            }
            /* Before the verify timer is set: starting a read clears it. */
            if (row && row.mkvTrack > 0 && row.extractable !== false && !have) {
                extractContainerTrack(row, true);
            }
            verifyNativeSubSelection(row, embedIdx);
            return 'native';
        }
        if (backend !== BACKEND_HTML5) return null;

        var v = h5el();
        // "Off" — disable every existing textTrack
        if (index < 0 || index === undefined) {
            if (v.textTracks) for (var i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
            return;
        }
        var sub = h5Subtitles[index];
        if (!sub) return;

        // Disable any existing tracks then attach the requested one
        if (v.textTracks) for (var j = 0; j < v.textTracks.length; j++) v.textTracks[j].mode = 'disabled';

        // Load via Tizen filesystem, convert SRT→VTT if needed, attach as Blob URL <track>
        if (sub._attached) {
            sub._track.mode = 'showing';
            return;
        }
        loadSubtitleAsVTT(sub, function (err, vttUrl) {
            if (err) { if (typeof Debug !== 'undefined') Debug.error('subtitle load: ' + err.message); return; }
            // Remove any previous track element
            var existing = v.querySelectorAll('track');
            for (var i = existing.length - 1; i >= 0; i--) v.removeChild(existing[i]);

            var track = document.createElement('track');
            track.kind    = 'subtitles';
            track.label   = (sub.lang || 'subs').toUpperCase();
            track.srclang = sub.lang || 'en';
            track.src     = vttUrl;
            track.default = true;
            v.appendChild(track);

            // Showing mode must be set after attachment
            setTimeout(function () {
                if (v.textTracks && v.textTracks.length) {
                    v.textTracks[v.textTracks.length - 1].mode = 'showing';
                }
            }, 100);

            sub._attached = true;
            sub._track    = v.textTracks[v.textTracks.length - 1];
        });
    }

    /* Convert a subtitle file (.vtt / .srt / .ass / .ssa / .smi / .sami / .txt) to
     * a WebVTT Blob URL the <track> element can load.  All converters live
     * in this file — no external deps. */
    function loadSubtitleAsVTT(sub, cb) {
        if (typeof Browser === 'undefined' || !Browser.readSubtitleText) {
            cb(new Error('Browser.readSubtitleText not available'));
            return;
        }
        Browser.readSubtitleText(sub, function (err, text) {
            if (err) { cb(err); return; }
            var vtt;
            switch (sub.ext) {
                case 'vtt':                 vtt = text;            break;
                case 'srt':                 vtt = srtToVtt(text);  break;
                case 'ass':
                case 'ssa':                 vtt = assToVtt(text);  break;
                case 'smi':
                case 'sami':                vtt = smiToVtt(text);  break;
                case 'txt':                 vtt = cuesToVtt(parseTxtCues(text)); break;
                default:
                    cb(new Error('unsupported subtitle ext: ' + sub.ext));
                    return;
            }
            try {
                var blob = new Blob([vtt], { type: 'text/vtt' });
                cb(null, URL.createObjectURL(blob));
            } catch (e) { cb(e); }
        });
    }

    /* SRT → VTT: re-stamp the comma-decimal timecodes to dot-decimal, strip
     * numeric cue indices.  Header is the literal "WEBVTT". */
    function srtToVtt(srt) {
        var lines = srt.replace(/\r/g, '').split('\n');
        var out = ['WEBVTT', ''];
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i];
            if (/^\d+\s*$/.test(l)) continue;                   // numeric index
            l = l.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2'); // commas → dots
            out.push(l);
        }
        return out.join('\n');
    }

    /* ASS / SSA → VTT.  Drops styling, layers, fonts, override tags
     * ({\an8} etc.) — keeps only the dialogue text and timestamps.  ASS
     * dialogue lines:
     *   Dialogue: Layer, Start, End, Style, Name, ML, MR, MV, Effect, Text
     * Times look like "H:MM:SS.cc" (centiseconds). */
    function assToVtt(ass) {
        var lines = ass.replace(/\r/g, '').split('\n');
        var out = ['WEBVTT', ''];
        var fmt = null;
        var inEvents = false;

        for (var i = 0; i < lines.length; i++) {
            var raw = lines[i];
            var l = raw.trim();
            if (l.charAt(0) === '[' && l.charAt(l.length - 1) === ']') {
                inEvents = (l.toLowerCase() === '[events]');
                continue;
            }
            if (!inEvents) continue;

            if (l.toLowerCase().indexOf('format:') === 0) {
                fmt = l.substring(7).split(',').map(function (s) { return s.trim().toLowerCase(); });
                continue;
            }
            if (l.toLowerCase().indexOf('dialogue:') !== 0 || !fmt) continue;

            // Split into the format fields, keeping the rest as the Text field
            var rest = l.substring(9).trim();
            var parts = [];
            var idx = 0;
            for (var k = 0; k < fmt.length - 1; k++) {
                var comma = rest.indexOf(',', idx);
                if (comma < 0) break;
                parts.push(rest.substring(idx, comma));
                idx = comma + 1;
            }
            parts.push(rest.substring(idx));

            var startIdx = fmt.indexOf('start');
            var endIdx   = fmt.indexOf('end');
            var textIdx  = fmt.indexOf('text');
            if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;

            var start = assTimeToVtt(parts[startIdx].trim());
            var end   = assTimeToVtt(parts[endIdx].trim());
            var text  = (parts[textIdx] || '')
                .replace(/\{[^}]*\}/g, '')   // override tags {\b1} etc.
                .replace(/\\N/g, '\n')       // hard line break
                .replace(/\\n/g, '\n')       // soft line break
                .replace(/\\h/g, ' ')        // hard space
                .replace(/<[^>]+>/g, '');    // any HTML

            if (!start || !end || !text.trim()) continue;
            out.push(start + ' --> ' + end);
            out.push(text);
            out.push('');
        }
        return out.join('\n');
    }
    function assTimeToVtt(t) {
        // H:MM:SS.cc  →  HH:MM:SS.mmm   (centiseconds → milliseconds)
        var m = /^(\d+):(\d{2}):(\d{2})[.,](\d{2,3})$/.exec(t);
        if (!m) return null;
        var h = parseInt(m[1], 10);
        var ms = m[4].length === 2 ? m[4] + '0' : m[4];
        return (h < 10 ? '0' + h : h) + ':' + m[2] + ':' + m[3] + '.' + ms;
    }

    /* SMI / SAMI → VTT.  SAMI is HTML-ish; each <SYNC Start=N> sets the
     * start of a cue in milliseconds.  The cue's text continues until the
     * next <SYNC>.  '&nbsp;' alone means "blank out the previous cue". */
    function smiToVtt(smi) {
        var out = ['WEBVTT', ''];
        var re = /<sync\s+start\s*=\s*["']?(\d+)["']?[^>]*>([\s\S]*?)(?=<sync\b|<\/body>|$)/gi;
        var cues = [];
        var m;
        while ((m = re.exec(smi)) !== null) {
            var time = parseInt(m[1], 10);
            var text = m[2]
                .replace(/<br\s*\/?>/gi, '\n')
                .replace(/<[^>]+>/g, '')
                .replace(/&nbsp;/gi, '')
                .replace(/&amp;/gi,  '&')
                .replace(/&lt;/gi,   '<')
                .replace(/&gt;/gi,   '>')
                .replace(/&quot;/gi, '"')
                .trim();
            cues.push({ time: time, text: text });
        }
        for (var i = 0; i < cues.length; i++) {
            if (!cues[i].text) continue;
            var nextTime = cues[i + 1] ? cues[i + 1].time : (cues[i].time + 5000);
            out.push(msToVttTime(cues[i].time) + ' --> ' + msToVttTime(nextTime));
            out.push(cues[i].text);
            out.push('');
        }
        return out.join('\n');
    }
    function msToVttTime(ms) {
        var h   = Math.floor(ms / 3600000); ms -= h * 3600000;
        var min = Math.floor(ms / 60000);   ms -= min * 60000;
        var s   = Math.floor(ms / 1000);    ms -= s * 1000;
        var p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
        var p3 = function (n) { return n < 10 ? '00' + n : n < 100 ? '0' + n : '' + n; };
        return p2(h) + ':' + p2(min) + ':' + p2(s) + '.' + p3(ms);
    }

    /* Playback speed (issue #28 part 3).  AVPlay exposes setSpeed(rate) on
     * Tizen 2.4+; HTML5 video uses .playbackRate.  We cap at 0.25..4× to
     * stay inside what AVPlay actually supports — anything wilder either
     * silently fails or drops audio.  Last applied speed is remembered so
     * the UI can show the current rate without round-tripping through the
     * native API (which doesn't have a getter on every firmware).
     *
     * Audio-muting caveat (issue #49): Samsung's AVPlay implementation
     * silences audio at any rate != 1.0.  It's a hardware-decoder-level
     * limitation, not something we can defeat from JS.  The HTML5 <video>
     * fallback DOES support pitched-audio at non-1× rates on Chromium 63,
     * as long as preservesPitch is set — we opt into that here so files
     * that fall through to HTML5 sound natural instead of chipmunky. */
    var currentSpeed = 1;
    function setSpeed(rate) {
        rate = +rate;
        if (!isFinite(rate) || rate <= 0) return false;
        if (rate < 0.25) rate = 0.25;
        if (rate > 4)    rate = 4;
        if (backend === BACKEND_AVPLAY) {
            try { av().setSpeed(rate); }
            catch (e) {
                if (typeof Debug !== 'undefined') Debug.warn('AV setSpeed(' + rate + '): ' + (e.message || e));
                return false;
            }
        } else if (backend === BACKEND_HTML5) {
            try {
                var v = h5el();
                // preservesPitch keeps audio intelligible at 0.5×/1.5×/etc.
                // instead of pitching it up or down.  webkitPreservesPitch is
                // the pre-standard name — Chromium 63 (Tizen 5) accepts either.
                v.preservesPitch       = true;
                v.webkitPreservesPitch = true;
                v.playbackRate = rate;
            } catch (e) { return false; }
        }
        currentSpeed = rate;
        return true;
    }
    function getSpeed()   { return currentSpeed; }
    /* The open file's chapters, [{ start, end, name }] in ms: [] until the
     * header is read ('oninfoupdated' says when), and for a file without
     * any or one whose container the app does not read (issue #253). */
    function chapters()   { return (containerLayout && containerLayout.chapters) || []; }
    function getBackend() { return backend; }
    /* True when the current backend may spoil the sound at the current
     * rate: AVPlay mutes it on some TVs (issue #49) and plays it distorted
     * on others (issue #226), and does not say which.  Callers use this to
     * tell the user before they wonder what happened to the sound.  Only
     * AVPlay has this problem: HTML5 with preservesPitch above keeps audio
     * intact. */
    function speedAffectsSound() {
        return backend === BACKEND_AVPLAY && currentSpeed !== 1;
    }

    /* Node test hook (ignored by the Tizen/browser build, which has no
     * `module`): exposes the pure cue parser so tests can feed it .ass text
     * and assert overlapping lines survive with their position bands. */
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { parseAssCues: parseAssCues, parseTxtCues: parseTxtCues,
                           // The native-cue timer and what holds it (issue #174).
                           showSubtitleText: showSubtitleText, renderCues: renderCues,
                           pause: pause, play: play, seekTo: seekTo,
                           // Audio switch rule (issue #196).
                           audioSwitchNeeded: audioSwitchNeeded,
                           // The server's audio tracks as menu rows.
                           serverAudioRows: serverAudioRows,
                           // The subtitle handover, driven with stand-ins (issue #241).
                           open: open, stop: stop, setListener: setListener,
                           setSubtitleTrack: setSubtitleTrack,
                           // The menu's rows, for the language of a track.
                           getTracks: getTracks, addSubtitle: addSubtitle };
    }

    return {
        setListener:        setListener,
        hintStream:         hintStream,
        open:               open,
        play:               play,
        pause:              pause,
        togglePause:        togglePause,
        stop:               stop,
        seekRel:            seekRel,
        seekTo:             seekTo,
        currentTime:        currentTime,
        duration:           duration,
        describe:           describe,
        state:              state,
        getTracks:          getTracks,
        addSubtitle:        addSubtitle,
        setAudioTrack:      setAudioTrack,
        setSubtitleTrack:   setSubtitleTrack,
        setDisplayRect:     setDisplayRect,
        applyAspect:        applyAspect,
        describeAspect:     describeAspect,
        isBuffering:        isBuffering,
        lastBufferingMs:    lastBufferingMs,
        setSpeed:           setSpeed,
        refreshSubtitleRenderer: refreshSubtitleRenderer,
        getSpeed:           getSpeed,
        chapters:           chapters,
        getBackend:         getBackend,
        speedAffectsSound:  speedAffectsSound,
        repaintSubtitles:   repaintSubtitles
    };
})();
