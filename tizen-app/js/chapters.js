/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Which chapters of a file are worth an offer to skip (issue #253).
 *
 * The only source is the file itself: the chapters whoever made it wrote
 * into it, and of those the ones named as an intro, a recap or the
 * credits.  Nothing is looked up anywhere and nothing is guessed from the
 * picture or the sound, so a file without named chapters gets no offer.
 */

var Chapters = (function () {

    /* Shorter than this is a bumper nobody needs help with; longer than
     * this is not an intro, whatever the chapter is called. */
    var MIN_MS = 5000;
    var MAX_MS = 10 * 60 * 1000;

    /* What chapters are called in practice: mkvmerge and MakeMKV files
     * from fansub groups ("OP", "ED", "Opening", "Ending"), scene and
     * streaming rips ("Intro", "Recap", "Credits", "End Credits"), and the
     * same in a few languages that write them out. */
    var KINDS = [
        ['recap',   /^(recap|previously( on\b.*)?|last time( on\b.*)?|was bisher geschah|rückblick|résumé|precedentemente|anteriormente|wat voorafging|samenvatting)$/],
        ['intro',   /^(intro|introduction|op|opening|opening (credits|theme|titles?|song|sequence)|main titles?|title sequence|titles|theme song|vorspann|générique( de début)?|generique( de debut)?|sigla( iniziale)?|inleiding|leader|начало|заставка|opening\s*\d+|op\s*\d+|nc ?op)$/],
        ['credits', /^(outro|ed|ending|ending (credits|theme|song|sequence)|end (credits|titles?)|closing (credits|titles?)|credits|abspann|générique de fin|generique de fin|sigla finale|aftiteling|créditos|creditos|титры|ending\s*\d+|ed\s*\d+|nc ?ed)$/]
    ];

    function kindOf(name) {
        var n = String(name || '').toLowerCase().replace(/[\s._:\-]+/g, ' ').trim();
        // "Chapter 02: Opening" and "02. Opening" are called "Opening".
        n = n.replace(/^(chapter|kapitel|chapitre|hoofdstuk)?\s*\d+\s+(?=\D)/, '');
        if (!n) return null;
        for (var i = 0; i < KINDS.length; i++) {
            if (KINDS[i][1].test(n)) return KINDS[i][0];
        }
        return null;
    }

    /* [{ kind, start, end }] in ms, in playing order.  chapters is what
     * MkvSubs.listTracks() put in layout.chapters. */
    function skippable(chapters) {
        var out = [];
        (chapters || []).forEach(function (c) {
            var kind = kindOf(c.name);
            if (!kind) return;
            var len = c.end - c.start;
            if (!(c.end > 0) || len < MIN_MS || len > MAX_MS) return;
            out.push({ kind: kind, start: c.start, end: c.end });
        });
        return out;
    }

    /* The segment the playhead is in, or null. */
    function at(segments, timeMs) {
        for (var i = 0; i < (segments || []).length; i++) {
            if (timeMs >= segments[i].start && timeMs < segments[i].end) return segments[i];
        }
        return null;
    }

    return { kindOf: kindOf, skippable: skippable, at: at, MIN_MS: MIN_MS, MAX_MS: MAX_MS };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Chapters;
