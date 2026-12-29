/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* MKV / WebM embedded-subtitle extractor.
 *
 * Mirrors mp4-subs.js but for the EBML container.  Walks the Segment ->
 * Tracks / Cluster tree, finds text-subtitle tracks (S_TEXT/UTF8,
 * S_TEXT/ASS, S_TEXT/SSA), collects per-cluster Block payloads, and
 * emits SRT.
 *
 * Why this exists: same firmware bug we hit for MP4 — AVPlay's
 * setSelectTrack('TEXT') only fires onsubtitlechange once for embedded
 * tracks on Tizen 5.0.  Routing extracted subs through
 * setExternalSubtitlePath bypasses it.
 *
 * Bitmap subs (VobSub, PGS) are skipped — they can't be rendered as
 * text in this player.
 *
 * extract() still loads the whole file, so it is capped at
 * MAX_FULL_LOAD_BYTES, and asks for the size before it reads a byte.
 * listTracks() does not load it: it Range-reads just the
 * header, so the CC menu can list every track in a file far too big to
 * extract from.
 */

var MkvSubs = (function () {

    var MAX_FULL_LOAD_BYTES = 200 * 1024 * 1024;

    /* ── EBML primitives ──────────────────────────────────────────────── */

    /* Decode a variable-length integer.  When keepMarker=true the leading
     * '1' bit is kept (used for element IDs); when false it's stripped
     * (used for element sizes).  Returns { value, length }. */
    function readVint(view, off, keepMarker) {
        if (off >= view.byteLength) throw new Error('vint past EOF');
        var first = view.getUint8(off);
        if (first === 0) throw new Error('invalid vint (leading 0 byte)');
        var len = 1;
        var mask = 0x80;
        while (!(first & mask)) {
            len++; mask >>= 1;
            if (len > 8) throw new Error('vint too long');
        }
        var val = keepMarker ? first : (first & (mask - 1));
        for (var i = 1; i < len; i++) {
            val = val * 256 + view.getUint8(off + i);
        }
        return { value: val, length: len };
    }

    function readElement(view, off) {
        var idV   = readVint(view, off, true);
        var sizeV = readVint(view, off + idV.length, false);
        var bodyOff = off + idV.length + sizeV.length;
        return {
            id:      idV.value,
            size:    sizeV.value,
            bodyOff: bodyOff,
            bodyEnd: bodyOff + sizeV.value
        };
    }

    function walk(view, off, end, visitor) {
        while (off < end - 1) {
            var el;
            try { el = readElement(view, off); }
            catch (e) { return; }
            if (el.bodyEnd > end) return;
            visitor(el.id, el.bodyOff, el.bodyEnd);
            off = el.bodyEnd;
        }
    }

    function readUint(view, off, len) {
        var v = 0;
        for (var i = 0; i < len; i++) v = v * 256 + view.getUint8(off + i);
        return v;
    }
    function readAscii(view, off, len) {
        var s = '';
        for (var i = 0; i < len; i++) {
            var c = view.getUint8(off + i);
            if (c === 0) break;
            s += String.fromCharCode(c);
        }
        return s;
    }
    function readUtf8(view, off, len) {
        if (len <= 0) return '';
        var bytes = new Uint8Array(view.buffer, view.byteOffset + off, len);
        try { return new TextDecoder('utf-8').decode(bytes); }
        catch (e) {
            var s = '';
            for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
            return s;
        }
    }

    /* ── Element IDs we care about ────────────────────────────────────── */
    var ID_SEGMENT       = 0x18538067;
    var ID_INFO          = 0x1549A966;
    var ID_TIMECODESCALE = 0x2AD7B1;
    var ID_DURATION      = 0x4489;     // float, in TimecodeScale ticks
    var ID_TRACKS        = 0x1654AE6B;
    var ID_TRACKENTRY    = 0xAE;
    var ID_TRACKNUMBER   = 0xD7;
    var ID_TRACKTYPE     = 0x83;
    var ID_CODECID       = 0x86;
    var ID_LANGUAGE      = 0x22B59C;
    var ID_LANGUAGE_IETF = 0x22B59D;   // BCP-47 tag; the only one with a region
    var ID_TRACKNAME     = 0x536E;     // human label: 'SDH', 'Latin America'
    var ID_FLAGDEFAULT   = 0x88;
    var ID_FLAGFORCED    = 0x55AA;
    var ID_FLAGHEARIMP   = 0x55AB;
    var ID_CODECPRIVATE  = 0x63A2;
    /* Video settings and the two places HDR shows up in a header: the
     * Colour element's transfer characteristics (16 = PQ/HDR10, 18 = HLG)
     * and a Dolby Vision configuration carried as a block-addition mapping
     * (issue #128). */
    var ID_VIDEO         = 0xE0;
    var ID_PIXELWIDTH    = 0xB0;
    var ID_PIXELHEIGHT   = 0xBA;
    var ID_COLOUR        = 0x55B0;
    var ID_TRANSFER      = 0x55BA;
    var ID_BLOCKADDMAP   = 0x41E4;
    var ID_BLOCKADDTYPE  = 0x41E7;
    var ID_BLOCKADDEXTRA = 0x41ED;
    var DV_TYPES = { 0x64766343: 1, 0x64767643: 1, 0x64767743: 1 };   // 'dvcC' 'dvvC' 'dvwC'
    var ID_CLUSTER       = 0x1F43B675;
    var ID_TIMECODE      = 0xE7;
    var ID_SIMPLEBLOCK   = 0xA3;
    var ID_BLOCKGROUP    = 0xA0;
    var ID_BLOCK         = 0xA1;
    var ID_BLOCKDURATION = 0x9B;
    /* Header-level index elements.  The SeekHead is the only thing in front
     * of the media that knows where the cue index went, and the cue index is
     * what makes extracting one subtitle track out of a 6 GB file cheap. */
    var ID_SEEKHEAD      = 0x114D9B74;
    /* Files muxed into the MKV.  The fonts among them are what an ASS track
     * is typeset with (issue #241). */
    var ID_ATTACHMENTS   = 0x1941A469;
    var ID_ATTACHEDFILE  = 0x61A7;
    var ID_FILENAME      = 0x466E;
    var ID_FILEMIMETYPE  = 0x4660;
    var ID_FILEDATA      = 0x465C;
    var ID_SEEK          = 0x4DBB;
    var ID_SEEKID        = 0x53AB;
    var ID_SEEKPOSITION  = 0x53AC;
    var ID_CUES          = 0x1C53BB6B;
    var ID_CUEPOINT      = 0xBB;
    var ID_CUETIME       = 0xB3;
    var ID_CUETRACKPOS   = 0xB7;
    var ID_CUETRACK      = 0xF7;
    var ID_CUECLUSTERPOS = 0xF1;
    var ID_CUERELPOS     = 0xF0;
    var ID_CUEDURATION   = 0xB2;
    /* Chapters: where the intro and the credits of an episode are, when
     * whoever made the file marked them (issue #253). */
    var ID_CHAPTERS      = 0x1043A770;
    var ID_EDITIONENTRY  = 0x45B9;
    var ID_EDITIONDEFAULT = 0x45DB;
    var ID_EDITIONHIDDEN = 0x45BD;
    var ID_EDITIONORDERED = 0x45DD;
    var ID_CHAPTERATOM   = 0xB6;
    var ID_CHAPTIMESTART = 0x91;      // nanoseconds, whatever the TimecodeScale
    var ID_CHAPTIMEEND   = 0x92;
    var ID_CHAPHIDDEN    = 0x98;
    var ID_CHAPENABLED   = 0x4598;
    var ID_CHAPDISPLAY   = 0x80;
    var ID_CHAPSTRING    = 0x85;

    /* ── Track entry parser (returns subtitle tracks only) ───────────── */
    function parseTrackEntry(view, off, end) {
        var t = {
            number: 0, type: 0, codec: '', lang: '', langIetf: '', name: '',
            isDefault: false, forced: false, hearingImpaired: false, priv: '',
            width: 0, height: 0, transfer: 0, dolbyVision: false, dvProfile: 0,
            nalLengthSize: 4
        };
        var privByte21 = -1;
        walk(view, off, end, function (id, o, e) {
            switch (id) {
                case ID_VIDEO:
                    walk(view, o, e, function (vid, vo, ve) {
                        switch (vid) {
                            case ID_PIXELWIDTH:  t.width  = readUint(view, vo, ve - vo); break;
                            case ID_PIXELHEIGHT: t.height = readUint(view, vo, ve - vo); break;
                            case ID_COLOUR:
                                walk(view, vo, ve, function (cid, co, ce) {
                                    if (cid === ID_TRANSFER) t.transfer = readUint(view, co, ce - co);
                                });
                                break;
                        }
                    });
                    break;
                case ID_BLOCKADDMAP:
                    var type = 0, extra = null, extraLen = 0;
                    walk(view, o, e, function (mid, mo, me) {
                        if (mid === ID_BLOCKADDTYPE)  type = readUint(view, mo, me - mo);
                        if (mid === ID_BLOCKADDEXTRA) { extra = mo; extraLen = me - mo; }
                    });
                    if (DV_TYPES[type]) {
                        t.dolbyVision = true;
                        // dv_version_major, dv_version_minor, then 7 bits of profile.
                        if (extra !== null && extraLen >= 3) t.dvProfile = view.getUint8(extra + 2) >> 1;
                    }
                    break;
                case ID_TRACKNUMBER: t.number = readUint(view, o, e - o); break;
                case ID_TRACKTYPE:   t.type   = readUint(view, o, e - o); break;
                case ID_CODECID:     t.codec  = readAscii(view, o, e - o); break;
                case ID_LANGUAGE:    t.lang   = readAscii(view, o, e - o); break;
                case ID_LANGUAGE_IETF: t.langIetf = readAscii(view, o, e - o); break;
                case ID_TRACKNAME:   t.name   = readUtf8(view, o, e - o); break;
                case ID_FLAGDEFAULT: t.isDefault = !!readUint(view, o, e - o); break;
                case ID_FLAGFORCED:  t.forced   = !!readUint(view, o, e - o); break;
                case ID_FLAGHEARIMP: t.hearingImpaired = !!readUint(view, o, e - o); break;
                /* For S_TEXT/ASS this is the whole script header, styles
                 * included — the only place an MKV keeps [V4+ Styles]. */
                case ID_CODECPRIVATE:
                    t.priv = readUtf8(view, o, e - o);
                    if (e - o > 21) privByte21 = view.getUint8(o + 21);
                    break;
            }
        });
        // An HEVC track's private data is its hvcC: the low two bits of
        // byte 21 are the size of each NAL unit's length, less one.
        if (privByte21 >= 0 && /^V_MPEGH\/ISO\/HEVC/.test(t.codec)) t.nalLengthSize = (privByte21 & 3) + 1;
        t.lang = bestLangTag(t);
        return t;
    }

    /* Streaming muxes tag every track twice — Language 'spa' alongside
     * LanguageBCP47 'es-419'.  Only the BCP-47 form distinguishes the
     * regional variants a 40-track file is mostly made of, and
     * LanguageList.matchScore understands both spellings, so preferring it
     * when it carries a subtag costs nothing and keeps 'Latin America'
     * apart from 'es-ES'. */
    function bestLangTag(t) {
        if (t.langIetf && t.langIetf.indexOf('-') > 0) return t.langIetf;
        return t.lang || t.langIetf || '';
    }

    function isSubtitleTrack(t) { return t.type === 17; }   // 17 = subtitle
    function isVideoTrack(t)    { return t.type === 1; }
    function isAudioTrack(t)    { return t.type === 2; }

    /* The dynamic range the header declares for the (first) video track:
     * { kind: 'DV' | 'HDR10' | 'HLG' | 'SDR', profile } — null without a
     * video track.  HDR10+ can't be told from HDR10 here (it lives in the
     * frames), and a file with no Colour element at all reads as SDR;
     * readFirstVideoFrame() and HdrSei settle both (issue #200). */
    function describeHdr(tracks) {
        var v = null;
        for (var i = 0; i < (tracks || []).length; i++)
            if (isVideoTrack(tracks[i])) { v = tracks[i]; break; }
        if (!v) return null;
        if (v.dolbyVision)    return { kind: 'DV', profile: v.dvProfile || 0 };
        if (v.transfer === 16) return { kind: 'HDR10', profile: 0 };
        if (v.transfer === 18) return { kind: 'HLG', profile: 0 };
        return { kind: 'SDR', profile: 0 };
    }

    /* 'V_MPEGH/ISO/HEVC' → 'HEVC': the name a person knows a codec by. */
    var CODEC_NAMES = [
        [/^V_MPEGH\/ISO\/HEVC/, 'HEVC'], [/^V_MPEG4\/ISO\/AVC/, 'H.264'], [/^V_AV1/, 'AV1'],
        [/^V_VP9/, 'VP9'], [/^V_VP8/, 'VP8'], [/^V_MPEG2/, 'MPEG-2'], [/^V_MPEG4\/ISO/, 'MPEG-4'],
        [/^V_MS\/VFW/, 'MPEG-4 (VfW)'], [/^V_/, ''],
        [/^A_AAC/, 'AAC'], [/^A_EAC3/, 'E-AC-3'], [/^A_AC3/, 'AC-3'], [/^A_DTS/, 'DTS'],
        [/^A_TRUEHD/, 'TrueHD'], [/^A_MLP/, 'MLP'], [/^A_FLAC/, 'FLAC'], [/^A_OPUS/, 'Opus'],
        [/^A_VORBIS/, 'Vorbis'], [/^A_MPEG\/L3/, 'MP3'], [/^A_MPEG\/L2/, 'MP2'], [/^A_PCM/, 'PCM'],
        [/^A_ALAC/, 'ALAC'], [/^A_/, '']
    ];
    function codecName(codecId) {
        var id = String(codecId || '');
        for (var i = 0; i < CODEC_NAMES.length; i++)
            if (CODEC_NAMES[i][0].test(id)) return CODEC_NAMES[i][1] || id.replace(/^[AV]_/, '');
        return id;
    }

    /* Text subs this player can paint.  VobSub and PGS carry bitmaps, so
     * they get listed but never extracted. */
    function isTextSubtitleTrack(t) {
        if (!isSubtitleTrack(t)) return false;
        if (t.codec === 'S_VOBSUB' || /PGS/.test(t.codec)) return false;
        return t.codec.indexOf('S_TEXT/') === 0;
    }

    /* ── Block / SimpleBlock body parser ─────────────────────────────────
     *
     * Layout:
     *   - VINT track number
     *   - i16be timestamp relative to the enclosing cluster (in ticks)
     *   - u8 flags (lacing bits in 0x06, keyframe in 0x80 for SimpleBlock)
     *   - body (the subtitle text for S_TEXT/*)
     *
     * Returns { trackNum, relTs, dataOff, dataLen, duration } or null if
     * the block belongs to a non-subtitle track. */
    function parseBlock(view, off, end, isSubTrack) {
        if (end - off < 4) return null;
        var trackV;
        try { trackV = readVint(view, off, false); } catch (e) { return null; }
        if (!isSubTrack(trackV.value)) return null;
        var p = off + trackV.length;
        if (p + 3 > end) return null;
        var relTs = view.getInt16(p);
        p += 3;     // i16 ts (2) + u8 flags (1)
        return {
            trackNum: trackV.value,
            relTs:    relTs,
            dataOff:  p,
            dataLen:  end - p,
            duration: 0
        };
    }
    function parseBlockGroup(view, off, end, isSubTrack) {
        var b = null;
        var dur = 0;
        walk(view, off, end, function (id, o, e) {
            if (id === ID_BLOCK)              b = parseBlock(view, o, e, isSubTrack);
            else if (id === ID_BLOCKDURATION) dur = readUint(view, o, e - o);
        });
        if (b) b.duration = dur;
        return b;
    }
    function parseCluster(view, off, end, isSubTrack) {
        var ct = 0;
        var blocks = [];
        walk(view, off, end, function (id, o, e) {
            switch (id) {
                case ID_TIMECODE:
                    ct = readUint(view, o, e - o);
                    break;
                case ID_SIMPLEBLOCK:
                    var sb = parseBlock(view, o, e, isSubTrack);
                    if (sb) blocks.push(sb);
                    break;
                case ID_BLOCKGROUP:
                    var bg = parseBlockGroup(view, o, e, isSubTrack);
                    if (bg) blocks.push(bg);
                    break;
            }
        });
        return { clusterTc: ct, blocks: blocks };
    }

    /* ── Top-level parse ─────────────────────────────────────────────── */
    function parseMkv(buf) {
        var view = new DataView(buf);
        var tcScaleNs = 1000000;     // default 1 ms / tick
        var subTracks = {};
        var clusters  = [];
        function isSubTrack(n) { return !!subTracks[n]; }

        walk(view, 0, buf.byteLength, function (id, off, end) {
            if (id !== ID_SEGMENT) return;
            walk(view, off, end, function (sid, soff, send) {
                switch (sid) {
                    case ID_INFO:
                        walk(view, soff, send, function (iid, io, ie) {
                            if (iid === ID_TIMECODESCALE)
                                tcScaleNs = readUint(view, io, ie - io);
                        });
                        break;
                    case ID_TRACKS:
                        walk(view, soff, send, function (tid, to, te) {
                            if (tid !== ID_TRACKENTRY) return;
                            var t = parseTrackEntry(view, to, te);
                            if (!isTextSubtitleTrack(t)) return;
                            subTracks[t.number] = t;
                        });
                        break;
                    case ID_CLUSTER:
                        if (!Object.keys(subTracks).length) return;
                        var c = parseCluster(view, soff, send, isSubTrack);
                        if (c.blocks.length) clusters.push(c);
                        break;
                }
            });
        });

        return buildCueLists(view, tcScaleNs, subTracks, clusters);
    }

    /* One track's block payload -> a paintable cue.  S_TEXT/ASS and /SSA
     * carry a dialogue line whose colours live in the CodecPrivate style
     * table, so that table is parsed once per track and applied per cue;
     * S_TEXT/UTF8 is the text as it stands.  Shared by the whole-file parse
     * and by the per-track cue-index extraction below, which is the only
     * reason it is a separate function. */
    function makeCueFormatter(track) {
        var codec   = (track && track.codec) || '';
        var isAss   = codec.indexOf('ASS') >= 0 || codec.indexOf('SSA') >= 0;
        var assFile = (isAss && typeof AssStyle !== 'undefined')
            ? AssStyle.forFile((track && track.priv) || '')
            : null;

        return function (rawText, startMs, durMs) {
            var text = (rawText == null ? '' : String(rawText)).trim();
            if (!text) return null;
            var runs = null;
            var pos  = { band: null, halign: null };
            if (isAss) {
                if (assFile) {
                    /* Inline {\c&H..&} overrides plus the CodecPrivate
                     * [V4+ Styles] defaults become paintable runs, and the
                     * \an / style Alignment becomes a position band — the same
                     * treatment parseAssCues gives a sidecar .ass, so an
                     * embedded \an8 sign goes to the top band instead of
                     * stacking on the dialogue. */
                    var split = splitAssLine(text);
                    var styleNm = split.fields[2] || '';
                    runs = assFile.runs(split.text, styleNm);
                    pos  = AssStyle.resolvePosition(split.text, assFile.table.get(styleNm));
                    text = AssStyle.plainText(runs);
                    if (AssStyle.isPlain(runs)) runs = null;
                } else {
                    text = cleanAssLine(text);
                }
            }
            if (!text) return null;
            return {
                start:  startMs / 1000,
                end:    (startMs + durMs) / 1000,
                text:   text,
                runs:   runs,
                band:   pos.band,
                halign: pos.halign
            };
        };
    }

    function isAssTrack(track) {
        var codec = (track && track.codec) || '';
        return codec.indexOf('ASS') >= 0 || codec.indexOf('SSA') >= 0;
    }
    /* An ASS track as its script, for a renderer that draws the real thing
     * (ass-render.js, issue #241): the header out of CodecPrivate and, as
     * they are read, the lines as the file stores them, { start, end (ms),
     * raw }.  All of them, also a sign that is only a drawing and so has no
     * text to make a cue of.  null for any other kind of track. */
    function assScriptOf(track) {
        return isAssTrack(track) && track.priv ? { header: String(track.priv), lines: [] } : null;
    }

    function buildCueLists(view, tcScaleNs, subTracks, clusters) {
        var toMs = tcScaleNs / 1000000;
        var byTrack = {};
        for (var tn in subTracks) {
            byTrack[tn] = {
                id:    subTracks[tn].number,
                lang:  subTracks[tn].lang || '',
                codec: subTracks[tn].codec,
                /* Style table parsed once per track, not per cue. */
                fmt:   makeCueFormatter(subTracks[tn]),
                cues:  [],
                ass:   assScriptOf(subTracks[tn])
            };
        }
        for (var i = 0; i < clusters.length; i++) {
            var c = clusters[i];
            for (var j = 0; j < c.blocks.length; j++) {
                var b = c.blocks[j];
                var t = byTrack[b.trackNum];
                if (!t) continue;
                var startMs = (c.clusterTc + b.relTs) * toMs;
                var durMs   = (b.duration || 0) * toMs;
                if (durMs <= 0) durMs = CUE_FALLBACK_MS;   // no BlockDuration

                var raw = readUtf8(view, b.dataOff, b.dataLen);
                if (t.ass) t.ass.lines.push({ start: startMs, end: startMs + durMs, raw: raw });
                var cue = t.fmt(raw, startMs, durMs);
                if (cue) t.cues.push(cue);
            }
        }
        var out = [];
        for (var k in byTrack) {
            if (byTrack[k].cues.length) {
                byTrack[k].cues.sort(function (a, b) { return a.start - b.start; });
                out.push(byTrack[k]);
            }
        }
        return out;
    }

    /* ASS dialog line layout:
     *   ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
     * Returns the 8 leading fields (Style is fields[2], needed to look the
     * cue's colour up in [V4+ Styles]) plus the Text remainder, which may
     * itself contain commas. */
    function splitAssLine(s) {
        var fields = [];
        var idx = 0;
        for (var i = 0; i < s.length && fields.length < 8; i++) {
            if (s.charAt(i) === ',') { fields.push(s.substring(idx, i)); idx = i + 1; }
        }
        return { fields: fields, text: s.substring(idx) };
    }

    /* Fallback for when ass-style.js isn't loaded (Node tests requiring this
     * module directly): flatten to plain text exactly as before. */
    function cleanAssLine(s) {
        return splitAssLine(s).text
            .replace(/\{[^}]*\}/g, '')
            .replace(/\\N/g, '\n')
            .replace(/\\n/g, '\n')
            .replace(/\\h/g, ' ')
            .trim();
    }

    /* ── SRT formatting ──────────────────────────────────────────────── */
    function fmtSrtTime(seconds) {
        if (seconds < 0) seconds = 0;
        var ms = Math.floor((seconds - Math.floor(seconds)) * 1000);
        var s = Math.floor(seconds);
        var h = Math.floor(s / 3600); s -= h * 3600;
        var m = Math.floor(s / 60);   s -= m * 60;
        var p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
        var p3 = function (n) { return n < 10 ? '00' + n : n < 100 ? '0' + n : '' + n; };
        return p2(h) + ':' + p2(m) + ':' + p2(s) + ',' + p3(ms);
    }
    function cuesToSrt(cues) {
        var lines = [];
        for (var i = 0; i < cues.length; i++) {
            lines.push(String(i + 1));
            lines.push(fmtSrtTime(cues[i].start) + ' --> ' + fmtSrtTime(cues[i].end));
            lines.push(cues[i].text);
            lines.push('');
        }
        return lines.join('\n');
    }

    /* ── Header-only track listing ────────────────────────────────────
     *
     * The whole track table sits in the Tracks element near the front of the
     * file — 2.4 KB even for a 40-track streaming mux — so listing every
     * track costs one short Range read instead of the entire movie.
     *
     * This is the only path that sees all of them.  AVPlay's
     * getTotalTrackInfo() truncates its own return array: a file with 1
     * video + 1 audio + 40 subtitle tracks comes back with 32 entries, and
     * the ten it silently drops are the last in file order — which is
     * exactly where muxers put the less common languages.  extract() can't
     * stand in either, because it refuses anything over
     * MAX_FULL_LOAD_BYTES.  player.js uses this list to build the CC menu
     * and to keep AVPlay's track indices lined up with the container. */

    var HEADER_WINDOW_BYTES      = 128 * 1024;
    var MAX_HEADER_PROBE_BYTES   = 16 * 1024 * 1024;
    var MAX_TRACKS_ELEMENT_BYTES = 4 * 1024 * 1024;
    var MAX_RANGE_RESPONSE_BYTES = 32 * 1024 * 1024;

    function uriOf(source) {
        if (!source) return '';
        if (typeof source === 'string') return source;
        if (typeof source.toURI === 'function') {
            try { return source.toURI(); } catch (e) {}
        }
        return '';
    }

    /* Range reader over an http(s) URL.  Both things that serve us HTTP —
     * the bundled SMB proxy and the transcode server — answer 206 with a
     * Content-Range, which is also where the file size comes from. */
    function makeUrlRangeReader(uri) {
        var knownSize = -1;

        function request(start, length, cb) {
            var xhr = new XMLHttpRequest();
            try { xhr.open('GET', uri, true); } catch (e) { cb(e); return; }
            xhr.responseType = 'arraybuffer';
            try {
                xhr.setRequestHeader('Range', 'bytes=' + start + '-' + (start + length - 1));
            } catch (e) {}

            var aborted = false;
            /* A server that ignores Range answers 200 with the whole file.
             * Pulling a 6 GB movie into the WebView would take the app down,
             * so bail the moment the announced length gives it away. */
            xhr.onprogress = function (e) {
                if (aborted || !e || !e.lengthComputable) return;
                if (e.total <= MAX_RANGE_RESPONSE_BYTES) return;
                aborted = true;
                try { xhr.abort(); } catch (_) {}
                cb(Error('Range ignored by server (offered ' + e.total + ' bytes)'));
            };
            xhr.onload = function () {
                if (aborted) return;
                var cr = '';
                try { cr = xhr.getResponseHeader('Content-Range') || ''; } catch (e) {}
                var m = /\/\s*(\d+)\s*$/.exec(cr);
                if (m) knownSize = parseInt(m[1], 10);
                if (xhr.status !== 206 && xhr.status !== 200) {
                    cb(Error('HTTP ' + xhr.status + ' on range read'));
                    return;
                }
                if (xhr.status !== 206 && knownSize < 0) {
                    cb(Error('server does not honour Range requests'));
                    return;
                }
                if (!xhr.response) { cb(Error('empty range response')); return; }
                cb(null, xhr.response);
            };
            xhr.onerror = function () {
                if (!aborted) cb(Error('range read failed: ' + uri));
            };
            xhr.send();
        }

        return {
            implementation: 'XHR Range (URL)',
            getSize: function (cb) {
                if (knownSize >= 0) { cb(null, knownSize); return; }
                /* A two-byte probe purely to read Content-Range's total.
                 * Not one: MiniDLNA takes "bytes=0-0" for "bytes=0-" and
                 * answers with the whole file, which the size guard above
                 * then rejects, so no MKV on it had a track list. */
                request(0, 2, function (err) {
                    if (err) { cb(err); return; }
                    if (knownSize < 0) { cb(Error('no Content-Range on range read')); return; }
                    cb(null, knownSize);
                });
            },
            readRange: request,
            close: function () {}
        };
    }

    /* What the file at an http(s) URL is, told from its first bytes: 'MKV'
     * (Matroska or WebM), 'MP4' or null.  For an address that does not name
     * its file, such as a download link made of a token (issue #280): the
     * player goes by the extension, so an MKV behind such a link had no
     * track list and none of its ASS tracks.
     *
     * One request for twelve bytes.  The address may as well be a live
     * stream or a server that ignores Range, so the answer is dropped once
     * it runs past what a sniff could want, and after ten seconds. */
    var SNIFF_MAX_BYTES  = 64 * 1024;
    var SNIFF_TIMEOUT_MS = 10000;
    function sniffContainer(uri, cb) {
        var finished = false;
        function finish(label) {
            if (finished) return;
            finished = true;
            cb(label || null);
        }
        if (typeof XMLHttpRequest === 'undefined' || !/^https?:/i.test(String(uri || ''))) {
            finish(null);
            return;
        }
        var xhr = new XMLHttpRequest();
        try { xhr.open('GET', uri, true); } catch (e) { finish(null); return; }
        xhr.responseType = 'arraybuffer';
        try { xhr.timeout = SNIFF_TIMEOUT_MS; } catch (e) {}
        try { xhr.setRequestHeader('Range', 'bytes=0-11'); } catch (e) {}
        function drop() {
            try { xhr.abort(); } catch (e) {}
            finish(null);
        }
        xhr.onprogress = function (e) {
            if (e && (e.loaded > SNIFF_MAX_BYTES ||
                      (e.lengthComputable && e.total > SNIFF_MAX_BYTES))) drop();
        };
        xhr.onload = function () {
            if (finished) return;
            if ((xhr.status !== 206 && xhr.status !== 200) || !xhr.response) { finish(null); return; }
            var b = new Uint8Array(xhr.response);
            if (b.length >= 4 && b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) {
                finish('MKV');                       // the EBML header
            } else if (b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
                finish('MP4');                       // an 'ftyp' box
            } else {
                finish(null);
            }
        };
        xhr.onerror   = function () { finish(null); };
        xhr.ontimeout = function () { finish(null); };
        xhr.onabort   = function () { finish(null); };
        try { xhr.send(); } catch (e) { finish(null); }
    }

    /* Local files borrow mp4-subs.js' reader, which already knows how to
     * address past 2 GiB on every Tizen FileStream vintage. */
    function openRangeReader(source, cb) {
        if (source && source.readRange && source.getSize) { cb(null, source); return; }

        var uri = uriOf(source);
        if (/^https?:/i.test(uri)) {
            if (typeof XMLHttpRequest === 'undefined') { cb(Error('no XMLHttpRequest')); return; }
            cb(null, makeUrlRangeReader(uri));
            return;
        }
        if (typeof Mp4Subs !== 'undefined' && Mp4Subs.openReader) {
            Mp4Subs.openReader(source, cb);
            return;
        }
        cb(Error('no range reader for ' + (uri || typeof source)));
    }

    /* Every TrackEntry in the file, in file order — video and audio
     * included, so callers can map a subtitle's position in the container
     * onto the indices AVPlay hands out. */
    function listTracks(source, cb) {
        var reader = null;
        var called = false;

        function done(err, tracks, layout) {
            if (called) return;
            called = true;
            if (reader && reader !== source && reader.close) {
                try { reader.close(); } catch (e) {}
            }
            cb(err, tracks || [], layout || null);
        }

        openRangeReader(source, function (oerr, r) {
            if (oerr) { done(oerr); return; }
            reader = r;
            reader.getSize(function (serr, size) {
                if (serr) { done(serr); return; }
                if (!(size > 0)) { done(Error('unknown file size')); return; }
                readLayout(reader, size, function (lerr, layout) {
                    done(lerr, layout && layout.tracks, layout);
                });
            });
        });
    }

    /* Walk the Segment's direct children, noting where the header elements
     * live and seeking over everything else — a fat SeekHead, cover-art
     * Attachments — rather than reading it.  Stops at the first Cluster:
     * everything worth having sits in front of the media.
     *
     * Yields { segmentDataStart, timecodeScale, tracks, cuesPos, cuesSize,
     * cuesElementPos }.  The cue index is normally written *after* the
     * clusters, far out of this scan's reach, so the SeekHead's pointer to
     * it is picked up on the way past — extractTrack() needs it. */
    function readLayout(reader, size, done) {
        var layout = {
            size:             size,
            segmentDataStart: -1,
            timecodeScale:    1000000,   // 1 ms per tick unless Info says otherwise
            tracks:           [],
            duration:         0,         // ms, from Segment Info; 0 if absent
            tracksPos:        -1,
            tracksSize:       0,
            cuesPos:          -1,        // Cues body, absolute; -1 when unknown
            cuesSize:         0,
            cuesElementPos:   -1,        // Cues element start, from the SeekHead
            attachPos:        -1,        // Attachments body, absolute; -1 when not passed
            attachSize:       0,
            attachElementPos: -1,        // Attachments element start, from the SeekHead
            chapters:         [],        // [{ start, end, name }], ms; [] when the file has none
            chaptersPos:      -1,        // Chapters body, absolute; -1 when not passed
            chaptersSize:     0,
            chaptersElementPos: -1,      // Chapters element start, from the SeekHead
            firstClusterPos:  -1         // first Cluster element, absolute
        };

        var pos        = 0;
        var segmentEnd = size;
        var inSegment  = false;

        /* Longest element header we may need to sit fully inside the
         * window: a 4-byte id plus an 8-byte size. */
        var MAX_ELEMENT_HEADER = 12;

        /* A header we could only read part of still yields the track list —
         * the error only matters when it cost us the Tracks element. */
        function finish(err) {
            if (layout.tracksPos < 0) {
                done(err || null, err ? null : layout);
                return;
            }
            readTracksElement(reader, layout.tracksPos, layout.tracksSize, function (terr, tracks) {
                if (terr) { done(terr); return; }
                layout.tracks = tracks;
                readChapters(reader, layout, function (chapters) {
                    layout.chapters = chapters;
                    done(null, layout);
                });
            });
        }

        function readInfo(view, bodyOff, bodyEnd) {
            var ticks = 0;
            walk(view, bodyOff, bodyEnd, function (id, o, e) {
                if (id === ID_TIMECODESCALE) {
                    var v = readUint(view, o, e - o);
                    if (v > 0) layout.timecodeScale = v;
                } else if (id === ID_DURATION) {
                    ticks = e - o === 8 ? view.getFloat64(o) : e - o === 4 ? view.getFloat32(o) : 0;
                }
            });
            if (ticks > 0) layout.duration = Math.round(ticks * layout.timecodeScale / 1e6);
        }
        function readSeekHead(view, bodyOff, bodyEnd) {
            walk(view, bodyOff, bodyEnd, function (id, o, e) {
                if (id !== ID_SEEK) return;
                var seekId = 0, seekPos = -1;
                walk(view, o, e, function (sid, so, se) {
                    if (sid === ID_SEEKID)            seekId  = readUint(view, so, se - so);
                    else if (sid === ID_SEEKPOSITION) seekPos = readUint(view, so, se - so);
                });
                /* SeekPosition counts from the Segment's first data byte. */
                if (seekId === ID_CUES && seekPos >= 0 && layout.segmentDataStart >= 0)
                    layout.cuesElementPos = layout.segmentDataStart + seekPos;
                if (seekId === ID_ATTACHMENTS && seekPos >= 0 && layout.segmentDataStart >= 0)
                    layout.attachElementPos = layout.segmentDataStart + seekPos;
                if (seekId === ID_CHAPTERS && seekPos >= 0 && layout.segmentDataStart >= 0)
                    layout.chaptersElementPos = layout.segmentDataStart + seekPos;
            });
        }

        function next() {
            if (pos + 2 > size || pos >= segmentEnd) { finish(); return; }
            if (pos > MAX_HEADER_PROBE_BYTES) {
                finish(Error('no Tracks element in the first ' +
                             Math.round(MAX_HEADER_PROBE_BYTES / 1048576) + ' MB'));
                return;
            }

            var base = pos;
            reader.readRange(base, Math.min(HEADER_WINDOW_BYTES, size - base), function (err, buf) {
                if (err) { finish(err); return; }

                var view = new DataView(buf);
                /* Consume as many sibling elements as this one window can
                 * describe before paying for another read — the whole
                 * pre-cluster header is usually a single window. */
                var at = 0;
                while (at + MAX_ELEMENT_HEADER <= buf.byteLength) {
                    var el;
                    try { el = readElement(view, at); }
                    catch (e) { finish(e); return; }

                    var bodyAbs = base + el.bodyOff;
                    var endAbs  = bodyAbs + el.size;
                    /* An unknown-size element (the all-ones vint live
                     * streams use) or a truncated mux both read as "runs to
                     * EOF". */
                    if (!(endAbs > bodyAbs) || endAbs > size) endAbs = size;

                    if (!inSegment) {
                        if (el.id === ID_SEGMENT) {
                            inSegment  = true;
                            segmentEnd = endAbs;
                            layout.segmentDataStart = bodyAbs;
                            at         = el.bodyOff;      // descend
                            continue;
                        }
                        at = endAbs - base;               // EBML header, Void, …
                        if (endAbs >= segmentEnd) { finish(); return; }
                        continue;
                    }
                    /* Info and SeekHead are a few hundred bytes at the very
                     * front, so they are read out of this window rather than
                     * fetched again. */
                    var haveBody = (el.bodyOff + el.size <= buf.byteLength);
                    if (el.id === ID_INFO && haveBody)
                        readInfo(view, el.bodyOff, el.bodyOff + el.size);
                    if (el.id === ID_SEEKHEAD && haveBody)
                        readSeekHead(view, el.bodyOff, el.bodyOff + el.size);
                    if (el.id === ID_TRACKS) {
                        layout.tracksPos  = bodyAbs;
                        layout.tracksSize = el.size;
                    }
                    /* A cue index written in front of the media (mkclean and
                     * some hardware muxers do) beats the SeekHead's pointer:
                     * its size comes free with the header. */
                    if (el.id === ID_CUES) {
                        layout.cuesPos  = bodyAbs;
                        layout.cuesSize = el.size;
                    }
                    if (el.id === ID_ATTACHMENTS) {
                        layout.attachPos  = bodyAbs;
                        layout.attachSize = endAbs - bodyAbs;
                    }
                    if (el.id === ID_CHAPTERS) {
                        layout.chaptersPos  = bodyAbs;
                        layout.chaptersSize = endAbs - bodyAbs;
                    }
                    /* Tracks precedes the media in anything we can play, so
                     * once the clusters start there is nothing left to
                     * find. */
                    if (el.id === ID_CLUSTER) { layout.firstClusterPos = base + at; finish(); return; }

                    at = endAbs - base;
                    if (endAbs >= segmentEnd) { finish(); return; }
                }

                pos = base + at;
                next();
            });
        }

        next();
    }

    function readTracksElement(reader, bodyAbs, len, done) {
        if (!(len > 0) || len > MAX_TRACKS_ELEMENT_BYTES) {
            done(Error('implausible Tracks element size: ' + len));
            return;
        }
        reader.readRange(bodyAbs, len, function (err, buf) {
            if (err) { done(err); return; }
            var view = new DataView(buf);
            var out  = [];
            walk(view, 0, buf.byteLength, function (id, o, e) {
                if (id === ID_TRACKENTRY) out.push(parseTrackEntry(view, o, e));
            });
            done(null, out);
        });
    }

    /* ── Chapters ──────────────────────────────────────────────────────
     *
     * The chapters of the edition a player shows by default, in playing
     * order: [{ start, end, name }] in ms.  A chapter that writes no end
     * runs to the next one, the last to the end of the file (end is 0 when
     * the file gives no duration either).  Hidden and disabled chapters are
     * left out, and so is an ordered edition: its times are not positions
     * in this file.  Chapters nested in another are not looked at. */
    var MAX_CHAPTERS_BYTES = 1024 * 1024;

    function parseChapterAtom(view, off, end) {
        var c = { start: -1, end: 0, name: '', hidden: false, enabled: true };
        walk(view, off, end, function (id, o, e) {
            if (id === ID_CHAPTIMESTART)     c.start   = readUint(view, o, e - o) / 1e6;
            else if (id === ID_CHAPTIMEEND)  c.end     = readUint(view, o, e - o) / 1e6;
            else if (id === ID_CHAPHIDDEN)   c.hidden  = readUint(view, o, e - o) !== 0;
            else if (id === ID_CHAPENABLED)  c.enabled = readUint(view, o, e - o) !== 0;
            else if (id === ID_CHAPDISPLAY && !c.name) {
                walk(view, o, e, function (did, dof, de) {
                    if (did === ID_CHAPSTRING && !c.name) c.name = readUtf8(view, dof, de - dof).trim();
                });
            }
        });
        return c;
    }

    function parseChapters(view, off, end, durationMs) {
        var editions = [];
        walk(view, off, end, function (id, o, e) {
            if (id !== ID_EDITIONENTRY) return;
            var ed = { isDefault: false, hidden: false, ordered: false, atoms: [] };
            walk(view, o, e, function (eid, eo, ee) {
                if (eid === ID_EDITIONDEFAULT)      ed.isDefault = readUint(view, eo, ee - eo) !== 0;
                else if (eid === ID_EDITIONHIDDEN)  ed.hidden    = readUint(view, eo, ee - eo) !== 0;
                else if (eid === ID_EDITIONORDERED) ed.ordered   = readUint(view, eo, ee - eo) !== 0;
                else if (eid === ID_CHAPTERATOM)    ed.atoms.push(parseChapterAtom(view, eo, ee));
            });
            if (!ed.hidden) editions.push(ed);
        });
        var pick = null;
        for (var i = 0; i < editions.length; i++) {
            if (editions[i].isDefault) { pick = editions[i]; break; }
        }
        if (!pick) pick = editions[0];
        if (!pick || pick.ordered) return [];

        var atoms = pick.atoms.filter(function (c) { return c.start >= 0 && c.enabled && !c.hidden; });
        atoms.sort(function (a, b) { return a.start - b.start; });
        return atoms.map(function (c, n) {
            var next = n + 1 < atoms.length ? atoms[n + 1].start : (durationMs || 0);
            var stop = c.end > c.start ? c.end : next;
            return { start: Math.round(c.start), end: Math.round(stop > c.start ? stop : 0), name: c.name };
        });
    }

    /* done(chapters).  Never an error: a file plays the same without its
     * chapters, so one that cannot be read is a file without any. */
    function readChapters(reader, layout, done) {
        function body(pos, len) {
            if (!(len > 0) || len > MAX_CHAPTERS_BYTES || pos + len > layout.size) { done([]); return; }
            reader.readRange(pos, len, function (err, buf) {
                if (err || !buf || buf.byteLength < len) { done([]); return; }
                var out = [];
                try { out = parseChapters(new DataView(buf), 0, len, layout.duration); } catch (e) {}
                done(out);
            });
        }
        if (layout.chaptersPos >= 0) { body(layout.chaptersPos, layout.chaptersSize); return; }
        /* Not in front of the media: the SeekHead says where it went. */
        var at = layout.chaptersElementPos;
        if (!(at > 0) || at + 2 > layout.size) { done([]); return; }
        reader.readRange(at, Math.min(12, layout.size - at), function (err, buf) {
            if (err || !buf) { done([]); return; }
            var el;
            try { el = readElement(new DataView(buf), 0); } catch (e) { done([]); return; }
            if (el.id !== ID_CHAPTERS) { done([]); return; }
            body(at + el.bodyOff, el.size);
        });
    }

    /* ── Fonts muxed into the file ─────────────────────────────────────
     *
     * cb(err, fonts): the font files among the MKV's attachments, each
     * { name, data (Uint8Array) }, for the ASS renderer (issue #241).  A
     * fansub's typesetting is made for the fonts it ships; without them
     * every sign comes out in the fallback font, at the wrong size.
     * layout is what listTracks() returned.  Each file is read on its own,
     * its header first, so cover art is passed over without being fetched.
     * No attachments is not an error: fonts is [] then. */
    var FONT_NAME_RE        = /\.(ttf|otf|ttc|otc|woff2?)$/i;
    var FONT_MIME_RE        = /font|truetype|opentype|sfnt/i;
    var MAX_FONT_BYTES      = 24 * 1024 * 1024;     // one file
    var MAX_FONTS_BYTES     = 96 * 1024 * 1024;     // all of them together
    var ATTACH_HEAD_BYTES   = 4096;                 // an AttachedFile's name and type come before its data

    function readFonts(source, layout, cb) {
        var fonts = [], total = 0, reader = null, owns = false, finished = false;
        function done(err) {
            if (finished) return;
            finished = true;
            if (owns && reader && reader.close) { try { reader.close(); } catch (e) {} }
            cb(fonts.length ? null : (err || null), fonts);
        }
        if (!layout || (layout.attachPos < 0 && layout.attachElementPos < 0)) { cb(null, fonts); return; }

        owns = !(source && source.readRange && source.getSize);
        openRangeReader(source, function (oerr, r) {
            if (oerr) { done(oerr); return; }
            reader = r;
            if (layout.attachPos >= 0) { files(layout.attachPos, layout.attachPos + layout.attachSize); return; }
            // Written after the media: the SeekHead said where.
            reader.readRange(layout.attachElementPos, 16, function (err, buf) {
                if (err) { done(err); return; }
                var el;
                try { el = readElement(new DataView(buf), 0); } catch (e) { done(e); return; }
                if (el.id !== ID_ATTACHMENTS) { done(Error('no Attachments where the SeekHead points')); return; }
                var body = layout.attachElementPos + el.bodyOff;
                files(body, body + el.size);
            });
        });

        function files(pos, end) {
            if (finished) return;
            if (pos + 4 >= end || !(end <= layout.size)) { done(); return; }
            reader.readRange(pos, Math.min(ATTACH_HEAD_BYTES, end - pos), function (err, buf) {
                if (err) { done(err); return; }
                var view = new DataView(buf), el;
                try { el = readElement(view, 0); } catch (e) { done(e); return; }
                var next = pos + el.bodyOff + el.size;
                if (!(next > pos)) { done(); return; }
                if (el.id !== ID_ATTACHEDFILE) { files(next, end); return; }

                var name = '', mime = '', dataAbs = -1, dataLen = 0;
                var at = el.bodyOff, stop = Math.min(buf.byteLength, el.bodyOff + el.size);
                while (at + 2 <= stop) {
                    var sub;
                    try { sub = readElement(view, at); } catch (e) { break; }
                    if (sub.id === ID_FILEDATA) { dataAbs = pos + sub.bodyOff; dataLen = sub.size; break; }
                    if (sub.bodyOff + sub.size > buf.byteLength) break;
                    if (sub.id === ID_FILENAME)          name = readUtf8(view, sub.bodyOff, sub.size);
                    else if (sub.id === ID_FILEMIMETYPE) mime = readAscii(view, sub.bodyOff, sub.size);
                    at = sub.bodyOff + sub.size;
                }
                var isFont = FONT_NAME_RE.test(name) || FONT_MIME_RE.test(mime);
                if (!isFont || dataAbs < 0 || !(dataLen > 0) || dataLen > MAX_FONT_BYTES ||
                    total + dataLen > MAX_FONTS_BYTES || dataAbs + dataLen > layout.size) {
                    files(next, end);
                    return;
                }
                reader.readRange(dataAbs, dataLen, function (ferr, data) {
                    if (ferr) { done(ferr); return; }
                    total += dataLen;
                    fonts.push({ name: name, data: new Uint8Array(data) });
                    files(next, end);
                });
            });
        }
    }

    /* ── The first video frame ─────────────────────────────────────────
     *
     * Read the start of the first block of the file's HEVC video track
     * and call cb(err, bytes, nalLengthSize) with it, for HdrSei.scan():
     * the SEI messages in front of the first slice say whether the film
     * is HDR10+, which no header does (issue #200).  bytes is null when
     * there is no HEVC track or its first block lies outside the window.
     * layout is what listTracks() returned. */
    var FRAME_WINDOW_BYTES = 128 * 1024;

    function firstBlockOf(view, trackNumber) {
        var len = view.byteLength, found = null;
        function payload(off, end) {
            var tv;
            try { tv = readVint(view, off, false); } catch (e) { return null; }
            var p = off + tv.length + 3;                  // i16 timestamp, u8 flags
            if (tv.value !== trackNumber || p >= end) return null;
            return new Uint8Array(view.buffer, view.byteOffset + p, end - p);
        }
        // Like walk(), but an element the window cuts short is still
        // looked at: the first keyframe is usually longer than the window.
        function scan(at, stop, inGroup) {
            while (!found && at + 2 <= stop) {
                var el;
                try { el = readElement(view, at); } catch (e) { return; }
                var end = Math.min(el.bodyEnd, stop);
                if (el.bodyOff >= end) return;
                if (el.id === (inGroup ? ID_BLOCK : ID_SIMPLEBLOCK)) found = payload(el.bodyOff, end);
                else if (!inGroup && el.id === ID_BLOCKGROUP) scan(el.bodyOff, end, true);
                if (!(el.bodyEnd > at) || el.bodyEnd > stop) return;
                at = el.bodyEnd;
            }
        }
        var cluster;
        try { cluster = readElement(view, 0); } catch (e) { return null; }
        if (cluster.id !== ID_CLUSTER) return null;
        scan(cluster.bodyOff, len, false);
        return found;
    }

    function readFirstVideoFrame(source, layout, cb) {
        var track = null, tracks = (layout && layout.tracks) || [];
        for (var i = 0; i < tracks.length && !track; i++)
            if (isVideoTrack(tracks[i])) track = tracks[i];
        if (!track || !/^V_MPEGH\/ISO\/HEVC/.test(track.codec) || !(layout.firstClusterPos >= 0)) {
            cb(null, null, 0);
            return;
        }
        openRangeReader(source, function (oerr, reader) {
            if (oerr) { cb(oerr, null, 0); return; }
            var len = Math.min(FRAME_WINDOW_BYTES, layout.size - layout.firstClusterPos);
            reader.readRange(layout.firstClusterPos, len, function (err, buf) {
                if (reader !== source && reader.close) { try { reader.close(); } catch (e) {} }
                if (err) { cb(err, null, 0); return; }
                cb(null, firstBlockOf(new DataView(buf), track.number), track.nalLengthSize);
            });
        });
    }

    /* ── Single-track extraction over the cue index ───────────────────
     *
     * listTracks() can name all 40 subtitle tracks, but naming them is not
     * selecting them: AVPlay's setSelectTrack('TEXT', n) only works for the
     * tracks its own getTotalTrackInfo() returned, and that array stops at
     * 32 entries.  Handed an index it never advertised it leaves the track
     * that was already playing on screen — which is exactly what a user
     * picking Vietnamese out of the tail of the list sees.  So for those
     * tracks the text has to come from the container and be painted by the
     * external-subtitle poller, and extract() can't supply it: it loads the
     * whole movie and gives up over MAX_FULL_LOAD_BYTES.
     *
     * The cue index makes one track affordable.  mkvmerge's default is
     * `--cues iframes` for subtitle tracks and every subtitle block is a
     * keyframe, so Cues carries a CueTrackPositions for every single
     * subtitle cue in the file: the cluster it lives in, its offset inside
     * that cluster, its timestamp, usually its duration.  Extracting one
     * track out of a 6 GB file is then one read of the index plus one short
     * read per cue — a couple of MB, not 6 GB.  Reads start at the playhead,
     * so the track the user just picked appears within a second and the rest
     * of the file fills in behind it.
     */

    var BLOCK_WINDOW_BYTES      = 16 * 1024;         // per-cue read
    var MAX_BLOCK_BYTES         = 512 * 1024;        // sanity bound on a block header
    var MAX_CUES_ELEMENT_BYTES  = 32 * 1024 * 1024;
    var CLUSTER_HEADER_MAX      = 12;                // 4-byte id + 8-byte size vint
    var CUE_FALLBACK_MS         = 5000;              // no duration anywhere
    var CUE_MAX_GAP_MS          = 8000;              // cap when the end comes from the next cue
    var CUE_BATCH               = 24;                // cues per onCues callback
    var MAX_BLOCK_READ_FAILURES = 12;
    var READS_PER_TICK          = 4;                 // reads between pauses
    /* The drive or share being read is the same one feeding the video, so the
     * scan gives it room to breathe rather than issuing hundreds of seeks
     * back to back.  A subtitle track is a few hundred cues; even paced, the
     * ones around the playhead land in the first second. */
    var TICK_PAUSE_MS           = 10;

    function later(fn) { setTimeout(fn, TICK_PAUSE_MS); }

    /* Every cue in the index that belongs to `trackNumber`, in time order.
     * A CuePoint holds one timestamp and one CueTrackPositions per track
     * that has a block at it, which is why a 40-track file's index is worth
     * reading once and filtering. */
    function parseCuePositions(buf, trackNumber) {
        var view = new DataView(buf);
        var out  = [];
        walk(view, 0, buf.byteLength, function (id, off, end) {
            if (id !== ID_CUEPOINT) return;
            var time  = -1;
            var mine  = [];
            walk(view, off, end, function (cid, co, ce) {
                if (cid === ID_CUETIME) { time = readUint(view, co, ce - co); return; }
                if (cid !== ID_CUETRACKPOS) return;
                var p = { track: 0, clusterPos: -1, relPos: -1, duration: 0 };
                walk(view, co, ce, function (pid, po, pe) {
                    switch (pid) {
                        case ID_CUETRACK:      p.track      = readUint(view, po, pe - po); break;
                        case ID_CUECLUSTERPOS: p.clusterPos = readUint(view, po, pe - po); break;
                        case ID_CUERELPOS:     p.relPos     = readUint(view, po, pe - po); break;
                        case ID_CUEDURATION:   p.duration   = readUint(view, po, pe - po); break;
                    }
                });
                if (p.track === trackNumber) mine.push(p);
            });
            if (time < 0) return;
            for (var i = 0; i < mine.length; i++) {
                mine[i].time = time;
                out.push(mine[i]);
            }
        });
        out.sort(function (a, b) { return a.time - b.time; });
        return out;
    }

    /* Extract one subtitle track, cue by cue.  `opts.cues` lets the caller
     * pass the very array the subtitle poller is reading, so cues render as
     * they arrive; it stays sorted, and the reference is never replaced.
     * Returns a handle whose cancel() stops the reads (a new file, or the
     * user picking a different track). */
    function extractTrack(source, trackNumber, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        opts = opts || {};

        var cues      = opts.cues || [];
        var startAtMs = opts.startAtMs || 0;
        var batch     = opts.batchSize || CUE_BATCH;
        var reader    = null;
        var owns      = false;
        var cancelled = false;
        var settled   = false;

        function log(m)  { if (typeof Debug !== 'undefined') Debug.player('MKV track ' + trackNumber + ': ' + m); }
        function warn(m) { if (typeof Debug !== 'undefined') Debug.warn('MKV track ' + trackNumber + ': ' + m); }

        /* expected: the entries the index has for the track; read: how many
         * of their blocks were found.  That is not cues.length: a line with
         * nothing to show as text, such as an ASS sign that is only a
         * drawing, is read and makes no cue. */
        function settle(err, expected, read) {
            if (settled) return;
            settled = true;
            if (owns && reader && reader.close) { try { reader.close(); } catch (e) {} }
            reader = null;
            if (cancelled || typeof cb !== 'function') return;
            cb(err || null, { cues: cues, cueCount: cues.length, expected: expected || cues.length,
                              read: read >= 0 ? read : cues.length });
        }
        function fail(err) {
            warn(err.message || err);
            settle(err);
        }

        /* The poller walks the array in order and stops at the first cue
         * that starts after the playhead, so out-of-order arrivals (the
         * reads wrap round to the start of the file) have to be inserted,
         * not appended. */
        function insertCue(cue) {
            var i = cues.length - 1;
            while (i >= 0 && cues[i].start > cue.start) i--;
            cues.splice(i + 1, 0, cue);
        }

        function isOurTrack(n) { return n === trackNumber; }

        function loadCues(layout, track) {
            if (layout.cuesPos >= 0 && layout.cuesSize > 0) {
                readCuesBody(layout, track, layout.cuesPos, layout.cuesSize);
                return;
            }
            if (layout.cuesElementPos < 0) {
                fail(Error('no cue index in this file — nothing points at a Cues element'));
                return;
            }
            /* Only the SeekHead knew about it, so its size has to be read
             * off the element itself. */
            reader.readRange(layout.cuesElementPos, CLUSTER_HEADER_MAX + 4, function (err, buf) {
                if (cancelled) { settle(); return; }
                if (err) { fail(err); return; }
                var el;
                try { el = readElement(new DataView(buf), 0); }
                catch (e) { fail(e); return; }
                if (el.id !== ID_CUES) {
                    fail(Error('SeekHead pointed at element 0x' + el.id.toString(16) + ', not Cues'));
                    return;
                }
                readCuesBody(layout, track, layout.cuesElementPos + el.bodyOff, el.size);
            });
        }

        function readCuesBody(layout, track, bodyAbs, len) {
            if (!(len > 0)) { fail(Error('empty cue index')); return; }
            if (len > MAX_CUES_ELEMENT_BYTES) {
                fail(Error('cue index too big to read: ' + Math.round(len / 1048576) + ' MB'));
                return;
            }
            if (bodyAbs + len > layout.size) len = layout.size - bodyAbs;
            reader.readRange(bodyAbs, len, function (err, buf) {
                if (cancelled) { settle(); return; }
                if (err) { fail(err); return; }
                var entries;
                try { entries = parseCuePositions(buf, trackNumber); }
                catch (e) { fail(e); return; }
                if (!entries.length) {
                    fail(Error('cue index has no entries for track ' + trackNumber));
                    return;
                }
                fetchBlocks(layout, track, entries);
            });
        }

        function fetchBlocks(layout, track, entries) {
            var fmt  = makeCueFormatter(track);
            var ass  = (opts.ass && isAssTrack(track)) ? opts.ass : null;
            if (ass) { ass.header = String(track.priv || ass.header || ''); ass.lines.length = 0; }
            var toMs = layout.timecodeScale / 1000000;
            var i;
            for (i = 0; i < entries.length; i++) {
                entries[i].startMs = entries[i].time * toMs;
                /* CueRelativePosition counts from the cluster's first *data*
                 * byte, and the length of the cluster's own header (5–12
                 * bytes) isn't in the index — so this is the earliest byte
                 * the block can start at, and take() finds it from there. */
                entries[i].at    = layout.segmentDataStart + entries[i].clusterPos + entries[i].relPos;
                entries[i].endMs = (i + 1 < entries.length) ? entries[i + 1].time * toMs : 0;
            }

            /* Whatever covers the playhead first: the user sees the track
             * they picked almost at once, and the rest arrives behind it. */
            var first = 0;
            while (first < entries.length && entries[first].startMs < startAtMs) first++;
            if (first >= entries.length) first = 0;
            var order = entries.slice(first).concat(entries.slice(0, first));

            var pos = 0, failures = 0, missed = 0, sinceCallback = 0, reads = 0, taken = 0;
            /* The cluster-header length the first block turned up at.  It is
             * the same for every cluster a muxer writes, so trying it first
             * both skips the scan and keeps a stray 0xA3 in the video bytes
             * ahead of the block from being mistaken for one. */
            var hdrLen = -1;

            function announce() {
                sinceCallback = 0;
                if (typeof opts.onCues !== 'function') return;
                try { opts.onCues(cues.length, entries.length); } catch (e) {}
            }

            /* The block sits somewhere in the first CLUSTER_HEADER_MAX bytes
             * of the window; the one that parses as a block of this track is
             * it.  Checking the track rules out a false hit on a byte of the
             * cluster's size vint. */
            function take(view, windowStart, entry) {
                for (var n = 0; n <= CLUSTER_HEADER_MAX + 1; n++) {
                    /* Known header length first, then every candidate. */
                    var skip = (hdrLen >= 0)
                        ? (n === 0 ? hdrLen : n - 1)
                        : n;
                    if (skip > CLUSTER_HEADER_MAX) continue;
                    if (hdrLen >= 0 && n > 0 && skip === hdrLen) continue;
                    var at = entry.at - windowStart + skip;
                    if (at < 0) continue;
                    if (at + 4 > view.byteLength) break;
                    var head = view.getUint8(at);
                    if (head !== ID_SIMPLEBLOCK && head !== ID_BLOCKGROUP) continue;
                    var el;
                    try { el = readElement(view, at); } catch (e) { continue; }
                    if (el.id !== ID_SIMPLEBLOCK && el.id !== ID_BLOCKGROUP) continue;
                    if (!(el.size > 0) || el.size > MAX_BLOCK_BYTES) continue;
                    if (el.bodyEnd > view.byteLength) continue;   // block ran past the window
                    var b = (el.id === ID_SIMPLEBLOCK)
                        ? parseBlock(view, el.bodyOff, el.bodyEnd, isOurTrack)
                        : parseBlockGroup(view, el.bodyOff, el.bodyEnd, isOurTrack);
                    if (!b) continue;

                    /* Three places carry the end time, in order of trust:
                     * the cue's own CueDuration, the block group's
                     * BlockDuration, and failing both, the next cue. */
                    var durMs = entry.duration ? entry.duration * toMs
                              : b.duration     ? b.duration * toMs
                              : (entry.endMs > entry.startMs)
                                  ? Math.min(entry.endMs - entry.startMs, CUE_MAX_GAP_MS)
                                  : CUE_FALLBACK_MS;
                    var raw = readUtf8(view, b.dataOff, b.dataLen);
                    if (ass) ass.lines.push({ start: entry.startMs, end: entry.startMs + durMs, raw: raw });
                    var cue = fmt(raw, entry.startMs, durMs);
                    if (cue) insertCue(cue);
                    hdrLen = skip;
                    return true;
                }
                return false;
            }

            function step() {
                if (cancelled) { settle(); return; }
                while (pos < order.length && order[pos].done) pos++;
                if (pos >= order.length) {
                    announce();
                    /* Every entry accounted for and nothing to show: a
                     * Matroska v1 index that names clusters but not the
                     * blocks inside them, or a source that stopped
                     * answering.  Either way there is no track to paint,
                     * and the caller has to hear about it. */
                    if (!cues.length && !(ass && ass.lines.length)) {
                        fail(Error('cue index has no block positions for track ' + trackNumber +
                                   ' (' + entries.length + ' entries, none readable)'));
                        return;
                    }
                    log('extracted ' + cues.length + ' cues of ' + entries.length +
                        (taken !== cues.length ? ' (' + taken + ' lines read)' : '') +
                        (missed ? ' (' + missed + ' unreadable)' : ''));
                    settle(null, entries.length, taken);
                    return;
                }

                var entry = order[pos];
                if (!(entry.relPos >= 0) || !(entry.at >= 0) || entry.at >= layout.size) {
                    /* A cue index without CueRelativePosition (Matroska v1)
                     * points at the cluster but not at the block inside it,
                     * and hunting for it would mean reading the cluster —
                     * megabytes of video per subtitle line. */
                    entry.done = true;
                    missed++;
                    step();
                    return;
                }

                var start = entry.at;
                var len   = Math.min(BLOCK_WINDOW_BYTES, layout.size - start);
                reader.readRange(start, len, function (err, buf) {
                    if (cancelled) { settle(); return; }
                    if (err) {
                        entry.done = true;
                        if (++failures > MAX_BLOCK_READ_FAILURES) {
                            fail(Error('gave up after ' + failures + ' failed reads: ' +
                                       (err.message || err)));
                            return;
                        }
                        later(step);
                        return;
                    }

                    var view = new DataView(buf);
                    var end  = start + buf.byteLength;
                    /* Consecutive cues of one track often share a cluster,
                     * so this window can settle several of them. */
                    for (var k = pos; k < order.length; k++) {
                        var e2 = order[k];
                        if (e2.done || e2.at < start || e2.at >= end) continue;
                        if (take(view, start, e2)) { e2.done = true; sinceCallback++; taken++; }
                        else if (k === pos)        { e2.done = true; missed++; }
                    }
                    if (sinceCallback >= batch) announce();
                    if ((++reads % READS_PER_TICK) === 0) later(step);
                    else step();
                });
            }

            log(entries.length + ' cue entries in the index, reading from ' +
                Math.round(startAtMs / 1000) + 's');
            step();
        }

        openRangeReader(source, function (oerr, r) {
            if (cancelled) { settle(); return; }
            if (oerr) { fail(oerr); return; }
            reader = r;
            owns   = (r !== source);
            reader.getSize(function (serr, size) {
                if (cancelled) { settle(); return; }
                if (serr) { fail(serr); return; }
                if (!(size > 0)) { fail(Error('unknown file size')); return; }
                readLayout(reader, size, function (lerr, layout) {
                    if (cancelled) { settle(); return; }
                    if (lerr) { fail(lerr); return; }
                    var track = null;
                    for (var i = 0; i < layout.tracks.length; i++)
                        if (layout.tracks[i].number === trackNumber) track = layout.tracks[i];
                    if (!track) {
                        fail(Error('container has no track ' + trackNumber));
                        return;
                    }
                    if (!isTextSubtitleTrack(track)) {
                        fail(Error('track ' + trackNumber + ' is ' + (track.codec || 'not text') +
                                   ' — only text subtitles can be painted'));
                        return;
                    }
                    loadCues(layout, track);
                });
            });
        });

        return {
            cancel: function (reason) {
                if (settled) return;
                cancelled = true;
                if (reason) log('cancelled: ' + reason);
                settle();
            }
        };
    }

    /* ── Public ──────────────────────────────────────────────────────── */
    /* Every text track of a small file at once, by loading the file whole.
     *
     * The size is asked for first, and a file over MAX_FULL_LOAD_BYTES, or
     * one whose size nobody can say, is not requested at all.  It used to
     * be requested and dropped at the first progress event, on the event's
     * own word for the total.  That event is the only thing that stood
     * between a film and the WebView's memory: where it gave no total, a
     * 3.3 GB episode was read in behind the picture, from the same USB
     * disk the player was reading, until the TV ended the app (issue #273).
     * The bytes that do arrive are counted too, against the size asked for.
     *
     * opts.sizeFrom: what to ask for the size when it is not `file`, a
     * Tizen File or a range reader.  Returns a handle whose cancel() stops
     * the load: a film is not read on after its player has closed. */
    function extract(file, cb, opts) {
        var uri = (typeof file === 'string') ? file
                : (file && typeof file.toURI === 'function') ? file.toURI()
                : '';
        var done = false, xhr = null;
        function finish(err, subs) {
            if (done) return;
            done = true;
            if (xhr) { try { xhr.abort(); } catch (_) {} }
            xhr = null;
            if (typeof cb === 'function') cb(err, subs);
        }
        var handle = {
            cancel: function () {
                if (done) return;
                done = true;
                if (xhr) { try { xhr.abort(); } catch (_) {} }
                xhr = null;
            }
        };
        if (!uri) { finish(new Error('no usable URI on file')); return handle; }

        function tooLarge(bytes) {
            return new Error('MKV too large for in-memory extraction: ' +
                             Math.round(bytes / 1048576) + ' MB > ' +
                             Math.round(MAX_FULL_LOAD_BYTES / 1048576) + ' MB');
        }
        function load(size) {
            xhr = new XMLHttpRequest();
            var req = xhr;
            try { req.open('GET', uri, true); } catch (e) { finish(e); return; }
            req.responseType = 'arraybuffer';
            req.onprogress = function (e) {
                if (done || !e) return;
                if (e.lengthComputable && e.total > MAX_FULL_LOAD_BYTES) finish(tooLarge(e.total));
                else if (e.loaded > size + 65536)
                    finish(new Error('MKV load ran past its size: ' + e.loaded + ' of ' + size + ' bytes'));
            };
            req.onload = function () {
                if (done) return;
                var buf = req.response;
                xhr = null;
                if (!buf) { finish(new Error('empty XHR response')); return; }
                if (buf.byteLength > MAX_FULL_LOAD_BYTES) { finish(tooLarge(buf.byteLength)); return; }
                try {
                    var subs = parseMkv(buf);
                    for (var i = 0; i < subs.length; i++) subs[i].srt = cuesToSrt(subs[i].cues);
                    finish(null, subs);
                } catch (e) { finish(e); }
            };
            req.onerror = function () { finish(new Error('XHR failed loading ' + uri)); };
            req.send();
        }

        var sizeFrom = (opts && opts.sizeFrom) || file;
        openRangeReader(sizeFrom, function (oerr, reader) {
            if (done) { if (!oerr && reader !== sizeFrom && reader.close) { try { reader.close(); } catch (_) {} } return; }
            if (oerr) {
                finish(new Error('MKV not loaded whole, its size is not known: ' + (oerr.message || oerr)));
                return;
            }
            reader.getSize(function (serr, size) {
                if (reader !== sizeFrom && reader.close) { try { reader.close(); } catch (_) {} }
                if (done) return;
                if (serr || !(size > 0) || !Number.isSafeInteger(size)) {
                    finish(new Error('MKV not loaded whole, its size is not known' +
                                     (serr ? ': ' + (serr.message || serr) : '')));
                    return;
                }
                if (size > MAX_FULL_LOAD_BYTES) { finish(tooLarge(size)); return; }
                load(size);
            });
        });
        return handle;
    }

    /* writeSrtToTmp is identical across formats — reuse Mp4Subs' helper. */
    function writeSrtToTmp(srt, name, cb) {
        if (typeof Mp4Subs !== 'undefined' && Mp4Subs.writeSrtToTmp) {
            Mp4Subs.writeSrtToTmp(srt, name, cb);
        } else {
            cb(new Error('Mp4Subs.writeSrtToTmp not available'));
        }
    }

    return {
        extract:             extract,
        extractTrack:        extractTrack,
        listTracks:          listTracks,
        sniffContainer:      sniffContainer,
        readFonts:           readFonts,
        parseChapters:       parseChapters,
        readFirstVideoFrame: readFirstVideoFrame,
        isSubtitleTrack:     isSubtitleTrack,
        isVideoTrack:        isVideoTrack,
        isAudioTrack:        isAudioTrack,
        describeHdr:         describeHdr,
        codecName:           codecName,
        isTextSubtitleTrack: isTextSubtitleTrack,
        writeSrtToTmp:       writeSrtToTmp,
        cuesToSrt:           cuesToSrt
    };
})();

// CommonJS export is ignored by Tizen/browser builds, but lets Node tests
// require this parser directly.
if (typeof module !== 'undefined' && module.exports) module.exports = MkvSubs;
