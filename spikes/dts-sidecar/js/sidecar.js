/* sidecar.js - spike for issue #189: DTS (or any AVPlay-undecodable) audio without the transcode server.
 *
 * AVPlay keeps playing the video straight from the file. This module reads the same file over
 * byte-range XHR, cuts the chosen audio track out of the Matroska clusters, converts it to AC-3 with an
 * FFmpeg WASM core (one short-lived worker per window) and plays it in a second media element through MSE,
 * following AVPlay's clock. Plain JavaScript; no Samsung WASM Player / EMSS and no second toolchain.
 *
 * Needs (see README): a Tizen File object for the MKV, webapis.avplay, a function returning the FFmpeg core
 * wasm bytes, worker.js and keeper.js next to the page, and core/ffmpeg-core.js for worker.js.
 *
 * DtsSidecar.start({file, avplay, loadWasm, log, onStop, rect, channels, bitrate, coreOnly}) -> Promise<session>
 *   session: stop(), pause(), resume(), seek(deltaSec), setTrack(i), setOffsetMs(n), toggleFull(), tracks, done (Promise)
 */
var DtsSidecar = (function () {
'use strict';
var MB = 1048576, G = 0.5; // G: media time = file time + G, keeps timestamps positive
var CFG = { firstSec: 8, minWinSec: 15, maxWinSec: 30, aheadSec: 60, resumeAheadSec: 5,
            runBytes: 8 * MB, runSec: 4, maxRunBytes: 200 * MB, lead: 0.1, hardResync: 0.3 };

/* ---------- EBML / Matroska ---------- */
var MKV = { EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, SEEK: 0x4DBB, SEEKID: 0x53AB, SEEKPOS: 0x53AC,
  INFO: 0x1549A966, TRACKS: 0x1654AE6B, CUES: 0x1C53BB6B, CLUSTER: 0x1F43B675, TIMESCALE: 0x2AD7B1, DURATION: 0x4489,
  TRACKENTRY: 0xAE, TRACKNUM: 0xD7, TRACKTYPE: 0x83, CODECID: 0x86, TNAME: 0x536E, TLANG: 0x22B59C, TAUDIO: 0xE1,
  TCHANNELS: 0x9F, CUEPOINT: 0xBB, CUETIME: 0xB3, CUETRACKPOS: 0xB7, CUETRACK: 0xF7, CUECLUSTERPOS: 0xF1,
  TIMECODE: 0xE7, SIMPLEBLOCK: 0xA3, BLOCKGROUP: 0xA0, BLOCK: 0xA1 };
function ebmlId(u, p) { var b = u[p], l = 1, m = 0x80; while (l <= 4 && !(b & m)) { l++; m >>= 1; } if (l > 4) throw new Error('Bad EBML id at ' + p); var v = 0; for (var i = 0; i < l; i++) v = v * 256 + u[p + i]; return { id: v, len: l }; }
function ebmlSize(u, p) { var b = u[p], l = 1, m = 0x80; while (l <= 8 && !(b & m)) { l++; m >>= 1; } if (l > 8) throw new Error('Bad EBML size at ' + p); var v = b & (m - 1), allOnes = (b & (m - 1)) === (m - 1); for (var i = 1; i < l; i++) { v = v * 256 + u[p + i]; if (u[p + i] !== 255) allOnes = false; } return { size: allOnes ? -1 : v, len: l }; }
function ebmlUint(u, p, n) { var v = 0; for (var i = 0; i < n; i++) v = v * 256 + u[p + i]; return v; }
function ebmlStr(u, s, e) { var r = ''; for (var i = s; i < e && u[i] !== 0; i++) r += String.fromCharCode(u[i]); return r; }
function ebmlFloat(u, p, n) { var dv = new DataView(u.buffer, u.byteOffset + p, n); return n === 4 ? dv.getFloat32(0) : dv.getFloat64(0); }
function children(u, start, end) { var out = [], p = start; while (p < end) { var a = ebmlId(u, p), s = ebmlSize(u, p + a.len), ds = p + a.len + s.len, de = s.size < 0 ? end : Math.min(end, ds + s.size); out.push({ id: a.id, start: p, dataStart: ds, dataEnd: de }); p = de; } return out; }
function concat(list) { var n = 0, i; for (i = 0; i < list.length; i++) n += list[i].length; var r = new Uint8Array(n), o = 0; for (i = 0; i < list.length; i++) { r.set(list[i], o); o += list[i].length; } return r; }
function sizeBytes(n) { var b = new Uint8Array(8), v = n, i; b[0] = 0x01; for (i = 7; i >= 1; i--) { b[i] = v % 256; v = Math.floor(v / 256); } return b; }

function parseTracks(u) {
  var vt = null, auds = [];
  children(u, 0, u.length).forEach(function (e) {
    if (e.id !== MKV.TRACKENTRY) return;
    var t = { num: 0, type: 0, codec: '', name: '', lang: '', ch: 0 };
    children(u, e.dataStart, e.dataEnd).forEach(function (c) {
      var n = c.dataEnd - c.dataStart;
      if (c.id === MKV.TRACKNUM) t.num = ebmlUint(u, c.dataStart, n);
      else if (c.id === MKV.TRACKTYPE) t.type = ebmlUint(u, c.dataStart, n);
      else if (c.id === MKV.CODECID) t.codec = ebmlStr(u, c.dataStart, c.dataEnd);
      else if (c.id === MKV.TNAME) t.name = ebmlStr(u, c.dataStart, c.dataEnd);
      else if (c.id === MKV.TLANG) t.lang = ebmlStr(u, c.dataStart, c.dataEnd);
      else if (c.id === MKV.TAUDIO) children(u, c.dataStart, c.dataEnd).forEach(function (d) { if (d.id === MKV.TCHANNELS) t.ch = ebmlUint(u, d.dataStart, d.dataEnd - d.dataStart); });
    });
    if (t.type === 1 && !vt) vt = t;
    if (t.type === 2) auds.push(t);
  });
  var ai = -1, i;
  for (i = 0; i < auds.length; i++) { if (/^A_DTS/.test(auds[i].codec)) { ai = i; break; } }
  if (ai < 0 && auds.length) ai = 0;
  return { video: vt, audios: auds, audioIdx: ai };
}
function parseInfo(u) { var ts = 1000000, dur = 0; children(u, 0, u.length).forEach(function (c) { if (c.id === MKV.TIMESCALE) ts = ebmlUint(u, c.dataStart, c.dataEnd - c.dataStart); else if (c.id === MKV.DURATION) dur = ebmlFloat(u, c.dataStart, c.dataEnd - c.dataStart); }); return { timecodeScale: ts, durationSec: dur * ts / 1e9 }; }
function parseCues(u, videoNum, segData, tsScale) {
  var pts = [];
  children(u, 0, u.length).forEach(function (cp) {
    if (cp.id !== MKV.CUEPOINT) return;
    var t = 0, pos = -1, ok = false;
    children(u, cp.dataStart, cp.dataEnd).forEach(function (c) {
      if (c.id === MKV.CUETIME) t = ebmlUint(u, c.dataStart, c.dataEnd - c.dataStart);
      else if (c.id === MKV.CUETRACKPOS) {
        var tr = -1, cp2 = -1;
        children(u, c.dataStart, c.dataEnd).forEach(function (d) { if (d.id === MKV.CUETRACK) tr = ebmlUint(u, d.dataStart, d.dataEnd - d.dataStart); else if (d.id === MKV.CUECLUSTERPOS) cp2 = ebmlUint(u, d.dataStart, d.dataEnd - d.dataStart); });
        if (tr === videoNum && cp2 >= 0) { ok = true; pos = cp2; }
      }
    });
    if (ok) pts.push({ time: t * tsScale / 1e9, pos: segData + pos });
  });
  pts.sort(function (a, b) { return a.pos - b.pos; });
  var out = []; pts.forEach(function (p) { if (!out.length || p.pos > out[out.length - 1].pos) out.push(p); });
  return out;
}
function readElemHead(rr, off) { return rr(off, 16).then(function (u) { var a = ebmlId(u, 0), s = ebmlSize(u, a.len); return { id: a.id, hdr: a.len + s.len, size: s.size }; }); }
/* Reads EBML header, Info, Tracks, SeekHead/Cues; needs one video and one audio track. rr(offset, length) -> Promise<Uint8Array> */
function parseMkv(rr, fileSize) {
  var m = {};
  return readElemHead(rr, 0).then(function (e) {
    if (e.id !== MKV.EBML) throw new Error('Not an MKV/EBML file');
    m.ebmlEnd = e.hdr + e.size; return rr(0, m.ebmlEnd);
  }).then(function (eb) { m.ebmlBytes = eb; return readElemHead(rr, m.ebmlEnd);
  }).then(function (s) {
    if (s.id !== MKV.SEGMENT) throw new Error('No Segment');
    m.segData = m.ebmlEnd + s.hdr;
    var off = m.segData, seekCues = -1, found = {};
    function step() {
      if (off >= fileSize) return Promise.resolve();
      return readElemHead(rr, off).then(function (c) {
        var next = c.size < 0 ? fileSize : off + c.hdr + c.size;
        if (c.id === MKV.CLUSTER) { m.firstCluster = off; return; }
        var p = Promise.resolve();
        if (c.id === MKV.INFO || c.id === MKV.TRACKS) { var o = off; p = rr(o, c.hdr + c.size).then(function (b) { found[c.id] = b; }); }
        else if (c.id === MKV.SEEKHEAD) {
          var o2 = off;
          p = rr(o2 + c.hdr, c.size).then(function (b) {
            children(b, 0, b.length).forEach(function (sk) {
              if (sk.id !== MKV.SEEK) return;
              var id = -1, pos = -1;
              children(b, sk.dataStart, sk.dataEnd).forEach(function (d) { if (d.id === MKV.SEEKID) id = ebmlUint(b, d.dataStart, d.dataEnd - d.dataStart); else if (d.id === MKV.SEEKPOS) pos = ebmlUint(b, d.dataStart, d.dataEnd - d.dataStart); });
              if (id === MKV.CUES) seekCues = pos;
            });
          });
        } else if (c.id === MKV.CUES) { m.cuesOff = off; m.cuesHdr = c.hdr; m.cuesSize = c.size; }
        return p.then(function () { off = next; return step(); });
      });
    }
    return step().then(function () {
      if (!found[MKV.INFO] || !found[MKV.TRACKS]) throw new Error('Missing Info/Tracks');
      m.infoBytes = found[MKV.INFO]; m.tracksBytes = found[MKV.TRACKS];
      var ih = ebmlId(m.infoBytes, 0), is = ebmlSize(m.infoBytes, ih.len);
      m.info = parseInfo(m.infoBytes.subarray(ih.len + is.len));
      var th = ebmlId(m.tracksBytes, 0), ts = ebmlSize(m.tracksBytes, th.len);
      m.tracks = parseTracks(m.tracksBytes.subarray(th.len + ts.len));
      if (!m.tracks.video || m.tracks.audioIdx < 0) throw new Error('Need one video and one audio track');
      if (m.cuesOff === undefined && seekCues >= 0) {
        m.cuesOff = m.segData + seekCues;
        return readElemHead(rr, m.cuesOff).then(function (c) { if (c.id !== MKV.CUES) throw new Error('SeekHead cues position wrong'); m.cuesHdr = c.hdr; m.cuesSize = c.size; });
      }
    }).then(function () {
      if (m.cuesOff === undefined) throw new Error('No Cues in file');
      return rr(m.cuesOff + m.cuesHdr, m.cuesSize);
    }).then(function (cb) { m.cues = parseCues(cb, m.tracks.video.num, m.segData, m.info.timecodeScale); m.fileSize = fileSize; return m; });
  });
}

/* ---------- cutting one audio track out of the clusters ---------- */
function audioOnlyTracks(m, tr) { // a Tracks element holding only the chosen audio track
  var tb = m.tracksBytes, th = ebmlId(tb, 0), ts = ebmlSize(tb, th.len), keep = null;
  children(tb, th.len + ts.len, tb.length).forEach(function (e) {
    if (e.id !== MKV.TRACKENTRY) return;
    var num = -1;
    children(tb, e.dataStart, e.dataEnd).forEach(function (c) { if (c.id === MKV.TRACKNUM) num = ebmlUint(tb, c.dataStart, c.dataEnd - c.dataStart); });
    if (num === tr.num) keep = tb.subarray(e.start, e.dataEnd);
  });
  if (!keep) throw new Error('Audio track entry not found');
  return concat([new Uint8Array([0x16, 0x54, 0xAE, 0x6B]), sizeBytes(keep.length), keep]);
}
function stripCluster(u, audioNum, scale) { // u starts at a Cluster element; keeps Timecode and the audio blocks only
  var a = ebmlId(u, 0), s = ebmlSize(u, a.len), p = a.len + s.len, end = Math.min(u.length, p + s.size), parts = [], tcBytes = null, tc = 0, fa = -1, la = -1, len = 0;
  while (p < end) {
    var h = ebmlId(u, p), z = ebmlSize(u, p + h.len), ds = p + h.len + z.len, de = Math.min(end, ds + z.size), keep = false;
    if (h.id === MKV.TIMECODE) { tc = ebmlUint(u, ds, z.size); tcBytes = u.subarray(p, de); }
    else if (h.id === MKV.SIMPLEBLOCK || h.id === MKV.BLOCKGROUP) {
      var bs = ds;
      if (h.id === MKV.BLOCKGROUP) { bs = -1; var ch = children(u, ds, de); for (var i = 0; i < ch.length; i++) { if (ch[i].id === MKV.BLOCK) { bs = ch[i].dataStart; break; } } }
      if (bs >= 0) {
        var tn = ebmlSize(u, bs);
        if (tn.size === audioNum) { keep = true; var rel = (u[bs + tn.len] << 8) | u[bs + tn.len + 1]; if (rel > 32767) rel -= 65536; var t = (tc + rel) * scale / 1e9; if (fa < 0) fa = t; la = t; }
      }
    }
    if (keep) { parts.push(u.subarray(p, de)); len += de - p; }
    p = de;
  }
  if (!parts.length || !tcBytes) return null;
  len += tcBytes.length;
  return { bytes: concat([new Uint8Array([0x1F, 0x43, 0xB6, 0x75]), sizeBytes(len), tcBytes].concat(parts)), fa: fa, la: la };
}
function stripRun(u, audioNum, scale, cb) { // u holds whole clusters
  var p = 0;
  while (p < u.length - 4) {
    var h, z;
    try { h = ebmlId(u, p); z = ebmlSize(u, p + h.len); } catch (e) { break; }
    var ds = p + h.len + z.len;
    if (h.id === MKV.CLUSTER && z.size < 0) throw new Error('Unknown-size clusters are not supported');
    var de = Math.min(u.length, ds + z.size);
    if (h.id === MKV.CLUSTER) { var s = stripCluster(u.subarray(p, de), audioNum, scale); if (s) cb(s); }
    p = de;
  }
}
function posForTime(m, t) { var best = m.firstCluster; for (var i = 0; i < m.cues.length; i++) { if (m.cues[i].time <= t) best = m.cues[i].pos; else break; } return best; }
function runEnd(m, pos, maxBytes) { // read up to the furthest cue (= cluster) boundary within maxBytes / runSec
  var c = m.cues, best = -1, nextB = -1, t0 = 0, i;
  for (i = 0; i < c.length; i++) {
    if (c[i].pos <= pos) { t0 = c[i].time; continue; }
    if (nextB < 0) nextB = c[i].pos;
    if (c[i].pos - pos <= maxBytes && c[i].time - t0 <= CFG.runSec) best = c[i].pos; else break;
  }
  var tail = (m.cuesOff !== undefined && m.cuesOff > pos) ? m.cuesOff : m.fileSize, e = best >= 0 ? best : (nextB >= 0 ? nextB : tail);
  if (e - pos > CFG.maxRunBytes) throw new Error('Cluster run too large (' + Math.round((e - pos) / MB) + ' MB)');
  return e;
}

/* ---------- MP4 helpers (output of the FFmpeg core) ---------- */
function u32(u, p) { return (u[p] * 16777216) + (u[p + 1] << 16) + (u[p + 2] << 8) + u[p + 3]; }
function u64(u, p) { return u32(u, p) * 4294967296 + u32(u, p + 4); }
function boxes(u, s, e) { var out = [], p = s; while (p + 8 <= e) { var sz = u32(u, p), hdr = 8; if (sz === 1) { sz = u64(u, p + 8); hdr = 16; } else if (sz === 0) sz = e - p; if (sz < hdr || p + sz > e) break; out.push({ type: String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]), start: p, dataStart: p + hdr, end: p + sz }); p += sz; } return out; }
function findBox(u, s, e, path) { var list = boxes(u, s, e); for (var i = 0; i < list.length; i++) { if (list[i].type === path[0]) { if (path.length === 1) return list[i]; var r = findBox(u, list[i].dataStart, list[i].end, path.slice(1)); if (r) return r; } } return null; }
function mp4Split(u) { var bs = boxes(u, 0, u.length), first = -1; for (var i = 0; i < bs.length; i++) { if (bs[i].type === 'moof') { first = bs[i].start; break; } } if (first < 0) throw new Error('No moof in MP4'); return { init: u.subarray(0, first), media: u.subarray(first) }; }
function mp4Timescale(init) { var b = findBox(init, 0, init.length, ['moov', 'trak', 'mdia', 'mdhd']); if (!b) throw new Error('No mdhd'); return u32(init, b.dataStart + (init[b.dataStart] === 1 ? 20 : 12)); }
function mp4FirstTfdt(media) { var moof = findBox(media, 0, media.length, ['moof']), traf = findBox(media, moof.dataStart, moof.end, ['traf']), tf = findBox(media, traf.dataStart, traf.end, ['tfdt']); return media[tf.dataStart] === 1 ? u64(media, tf.dataStart + 4) : u32(media, tf.dataStart + 4); }

/* ---------- byte-range reader: XHR Range on file:// (verified once), FileStream as fallback ---------- */
function makeReader(file, log) {
  var uri = file.toURI(), mode = null, fsP = null, logged = 0;
  function xhrRange(off, len) {
    return new Promise(function (ok, fail) {
      var x = new XMLHttpRequest(), done = false, maxOk = Math.max(len + 65536, MB);
      function bad(m) { if (done) return; done = true; try { x.abort(); } catch (e) {} fail(new Error(m)); }
      x.open('GET', uri); x.responseType = 'arraybuffer'; x.setRequestHeader('Range', 'bytes=' + off + '-' + (off + len - 1));
      x.onprogress = function (e) { if (e.loaded > maxOk) bad('Range ignored (loaded ' + e.loaded + ' > ' + len + ')'); };
      x.onreadystatechange = function () { if (x.readyState === 2 && !logged++) log('XHR range response: status ' + x.status); }; // the TV answers 200 without Content-Range
      x.onload = function () { if (done) return; if (x.response && x.response.byteLength === len) { done = true; ok(new Uint8Array(x.response)); } else bad('Range returned ' + (x.response && x.response.byteLength) + ' of ' + len); };
      x.onerror = function () { bad('XHR error'); };
      x.send();
    });
  }
  function fsRead(off, len) {
    fsP = fsP || new Promise(function (ok, fail) { file.openStream('r', ok, fail); });
    return fsP.then(function (s) {
      return new Promise(function (ok, fail) {
        var out = new Uint8Array(len), pos = 0; s.position = off;
        (function step() {
          try {
            var n = 0;
            while (pos < len && n < MB) { var a = s.readBytes(Math.min(MB, len - pos)); if (!a || !a.length) throw new Error('Empty read at ' + (off + pos)); out.set(a, pos); pos += a.length; n += a.length; }
            if (pos < len) setTimeout(step, 0); else ok(out);
          } catch (e) { fail(e); }
        })();
      });
    });
  }
  function rr(off, len) {
    if (mode === 'xhr') return xhrRange(off, len);
    if (mode === 'fs') return fsRead(off, len);
    // first read: compare 4 KB with the slow reader, because the TV does not say whether it honoured the range
    return xhrRange(off, len).then(function (u) {
      var n = Math.min(4096, len);
      return fsRead(off, n).then(function (chk) { for (var i = 0; i < n; i++) if (chk[i] !== u[i]) throw new Error('data mismatch at byte ' + i); mode = 'xhr'; log('Reader: XHR byte ranges verified'); return u; });
    }).catch(function (e) { mode = 'fs'; log('Reader: XHR range failed (' + (e && e.message || e) + '); using FileStream (about 5 MB/s)'); return fsRead(off, len); });
  }
  return rr;
}

/* ---------- FFmpeg core workers ---------- */
var WORKERS = [], INIT_GATE = Promise.resolve(), KEEPER = null;
/* One short-lived worker per call (the core cannot be re-entered after main() exits). Core starts are serialised. */
function runWorker(workerUrl, msg, transfer, log) {
  return new Promise(function (ok, fail) {
    var release, gate = new Promise(function (r) { release = r; }), prev = INIT_GATE, to = null;
    INIT_GATE = prev.then(function () { return gate; });
    prev.then(function () {
      var w = new Worker(workerUrl); WORKERS.push(w);
      var rel = function () { clearTimeout(to); release(); };
      to = setTimeout(rel, 20000);
      function drop() { var i = WORKERS.indexOf(w); if (i >= 0) WORKERS.splice(i, 1); }
      w.onmessage = function (e) {
        var d = e.data;
        if (d.type === 'status') { log(d.msg); if (/initialised/i.test(d.msg)) rel(); }
        else { rel(); w.terminate(); drop(); if (d.type === 'fail') fail(d); else ok(d); }
      };
      w.onerror = function (e) { rel(); w.terminate(); drop(); fail({ msg: 'Worker error: ' + e.message }); };
      w.postMessage(msg, transfer || []);
    });
  });
}
function terminateWorkers() { WORKERS.slice().forEach(function (w) { try { w.terminate(); } catch (e) {} }); WORKERS.length = 0; INIT_GATE = Promise.resolve(); }
/* Compiles the core once and keeps the module alive. Later workers compiling the same bytes then start in
 * about 0.3 s instead of 3.4 s (V8 reuses the compiled module while another worker holds it). */
function ensureKeeper(o) {
  if (KEEPER) return KEEPER;
  KEEPER = o.loadWasm().then(function (w) {
    return new Promise(function (ok) {
      var k, done = false;
      function fin() { if (!done) { done = true; ok(); } }
      try { k = new Worker(o.keeperUrl); } catch (e) { o.log('Core keeper unavailable: ' + e); fin(); return; }
      window.__dtsKeeper = k;
      k.onmessage = function (e) { o.log('Core keeper: ' + (e.data.type === 'ready' ? 'module compiled in ' + e.data.ms + ' ms' : 'failed ' + e.data.msg)); fin(); };
      k.onerror = function () { o.log('Core keeper error'); fin(); };
      setTimeout(fin, 12000);
      k.postMessage({ wasm: w }, [w]);
    });
  });
  return KEEPER;
}

/* ---------- MSE sink for the converted audio ---------- */
function makeSink(a, S) {
  var ms = new MediaSource(), sb = null, q = [];
  a.src = URL.createObjectURL(ms);
  function pump() {
    if (!sb || sb.updating || S.stopped || ms.readyState !== 'open') return;
    var b = sb.buffered, ct = a.currentTime;
    if (b.length && ct - b.start(0) > 40) { try { sb.remove(b.start(0), ct - 20); return; } catch (e) {} }
    var it = q[0]; if (!it) return;
    try {
      if (it.kind === 'reset') { q.shift(); try { sb.abort(); } catch (e) {} if (sb.buffered.length) { sb.remove(0, Infinity); return; } pump(); return; }
      if (it.kind === 'init') { q.shift(); sb.appendBuffer(it.data); return; }
      sb.timestampOffset = it.offset; q.shift(); sb.appendBuffer(it.data);
    } catch (e) {
      if (e && e.name === 'QuotaExceededError') { q.unshift(it); if (b.length) { try { sb.remove(b.start(0), Math.max(b.start(0), ct - 5)); } catch (x) {} } setTimeout(pump, 500); return; }
      S.log('Audio append failed: ' + e); S.aFailed = true;
    }
  }
  ms.addEventListener('sourceopen', function () {
    try { sb = ms.addSourceBuffer('audio/mp4; codecs="ac-3"'); } catch (e) { S.log('Audio SourceBuffer failed: ' + e); S.aFailed = true; return; }
    sb.addEventListener('updateend', pump); pump();
  });
  return {
    add: function (init, media, offset) { if (init) q.push({ kind: 'init', data: init }); q.push({ kind: 'media', data: media, offset: offset }); pump(); },
    reset: function () { q.length = 0; q.push({ kind: 'reset' }); pump(); },
    covers: function (t) { if (!sb) return false; var b = sb.buffered; for (var i = 0; i < b.length; i++) { if (b.start(i) - 0.05 <= t && t < b.end(i) - 0.3) return true; } return false; },
    bufEnd: function () { return (!sb || !sb.buffered.length) ? 0 : sb.buffered.end(sb.buffered.length - 1); }
  };
}

/* ---------- the session ---------- */
function start(o) {
  var log = o.log || function () {}, p = o.avplay, file = o.file, t0 = Date.now();
  var rect = o.rect || null, full = false; // rect: where AVPlay draws normally; omit it when the host app places the player itself
  var a = o.audioEl || document.createElement('audio');
  if (!a.parentNode) document.body.appendChild(a);
  var S = { log: log, stopped: false, aFailed: false, aDone: false, epoch: 0, aIdx: 0, off: o.offsetMs || 0, lead: CFG.lead, rt: 1.5,
            stalled: false, userPaused: false, graceUntil: 0, calib: false, lastAEnd: 0, winNo: 0, sink: null, needInit: true };
  var fin; S.done = new Promise(function (r) { fin = r; });
  var rr = makeReader(file, log), m;
  var coreOnly = o.coreOnly !== false, ch = o.channels || 2, br = o.bitrate || '192k';
  function ct() { try { return p.getCurrentTime() / 1000; } catch (e) { return 0; } }
  function st() { try { return p.getState(); } catch (e) { return 'ERR'; } }

  function gather(startPos, idx, first, target, ep, len) { // read + cut: Promise<{parts, fa, la, next, eof, ...}>
    var tr = m.tracks.audios[idx], scale = m.info.timecodeScale, parts = [], pos = startPos, fa = -1, la = -1, readMs = 0, bytes = 0;
    function cancelled() { return S.stopped || ep !== S.epoch; }
    function lim() { return first ? Math.max(target + CFG.firstSec, fa + CFG.firstSec) : fa + len; }
    function step() {
      if (cancelled()) return Promise.resolve(null);
      if (pos >= m.fileSize || (fa >= 0 && la >= lim())) return Promise.resolve({ parts: parts, fa: fa, la: la, next: pos, eof: pos >= m.fileSize, readMs: readMs, bytes: bytes });
      var end; try { end = runEnd(m, pos, CFG.runBytes); } catch (e) { return Promise.reject(e); }
      var t = Date.now();
      return rr(pos, end - pos).then(function (u) {
        readMs += Date.now() - t; bytes += u.length;
        stripRun(u, tr.num, scale, function (s) { parts.push(s.bytes); if (fa < 0) fa = s.fa; la = s.la; });
        pos = end; return step();
      });
    }
    return step();
  }
  function convert(g, idx, ep, winNo) { // Promise<window | null>
    if (S.stopped || ep !== S.epoch) return Promise.resolve(null);
    var tr = m.tracks.audios[idx];
    var mkv = concat([m.ebmlBytes, new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]), m.infoBytes, audioOnlyTracks(m, tr), concat(g.parts)]);
    var args = (coreOnly && /^A_DTS/.test(tr.codec) ? ['-core_only', '1'] : []).concat(['-i', 'in.mkv', '-map', '0:a:0', '-c:a', 'ac3', '-ac', String(ch), '-b:a', br, '-vn',
               '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof', '-f', 'mp4', 'out.mkv']);
    return o.loadWasm().then(function (w) {
      return runWorker(o.workerUrl || 'worker.js', { wasm: w, input: mkv.buffer, output: 'out.mkv', args: args }, [w, mkv.buffer], log);
    }).then(function (d) {
      if (d.rc !== 0 || !d.data) { log(d.log.slice(-12).join('\n')); throw new Error('ffmpeg failed rc=' + d.rc); }
      if (S.stopped || ep !== S.epoch) return null;
      var r = mp4Split(new Uint8Array(d.data)), base = g.fa - mp4FirstTfdt(r.media) / mp4Timescale(r.init);
      return { init: r.init, media: r.media, offset: base + G, tEnd: g.la, winNo: winNo, ffMs: d.ms, outKB: r.media.length / 1024 };
    });
  }
  function lenFor(la) { return Math.min(CFG.maxWinSec, Math.max(CFG.minWinSec, (la - ct()) * S.rt * 0.7)); } // long windows only when the buffer can cover them
  function pump(ep, pos, first, target, pre) { // reads the next window while the current one converts
    if (S.stopped || ep !== S.epoch || S.aFailed) return;
    var k = S.winNo++, g = pre || gather(pos, S.aIdx, first, target, ep, lenFor(S.lastAEnd));
    g.then(function (gd) {
      if (!gd || S.stopped || ep !== S.epoch) return;
      if (!gd.parts.length) { S.aDone = true; log('All audio converted'); return; }
      return waitAhead(ep).then(function () {
        if (S.stopped || ep !== S.epoch) return;
        var nxt = null;
        if (!gd.eof) nxt = gather(gd.next, S.aIdx, false, 0, ep, lenFor(gd.la));
        return convert(gd, S.aIdx, ep, k).then(function (w) {
          if (!w || S.stopped || ep !== S.epoch) return;
          S.sink.add(S.needInit ? w.init : null, w.media, w.offset); S.needInit = false; S.lastAEnd = w.tEnd;
          var now = Date.now(), cyc = now - (S.lastWinDone || S.tStart), dur = Math.max(0.1, gd.la - gd.fa), r = dur / (cyc / 1000);
          S.lastWinDone = now; S.rt = 0.5 * S.rt + 0.5 * Math.max(0.5, Math.min(r, 10));
          log('A window ' + w.winNo + ' [' + gd.fa.toFixed(1) + '-' + gd.la.toFixed(1) + ' s]: read ' + (gd.bytes / MB).toFixed(0) + ' MB in ' + gd.readMs + ' ms, ffmpeg ' + w.ffMs + ' ms, out ' + w.outKB.toFixed(0) + ' KB, cycle ' + cyc + ' ms (' + r.toFixed(1) + 'x real time)');
          if (gd.eof) { S.aDone = true; log('All audio converted'); return; }
          pump(ep, gd.next, false, 0, nxt);
        });
      });
    }).catch(function (e) { if (S.stopped || ep !== S.epoch) return; S.aFailed = true; log('Audio window ' + k + ' failed: ' + (e && (e.msg || e.message) || e) + ' (video keeps playing without sound)'); });
  }
  function waitAhead(ep) { // do not run further than aheadSec in front of the picture
    return new Promise(function (ok) { (function go() { if (S.stopped || ep !== S.epoch || S.lastAEnd - ct() <= CFG.aheadSec) ok(); else setTimeout(go, 500); })(); });
  }
  function restartAudio(t) {
    S.epoch++; S.aDone = false; S.needInit = true; S.lastAEnd = 0; S.lastWinDone = 0; S.tStart = Date.now();
    try { a.pause(); } catch (e) {}
    if (S.sink) S.sink.reset();
    log('Audio restart at ' + t.toFixed(1) + ' s, track ' + (S.aIdx + 1));
    pump(S.epoch, posForTime(m, t), true, t, null);
  }
  function tick() { // every 250 ms: hold the picture until sound is ready, then keep the audio element on AVPlay's clock
    if (S.stopped) return;
    var s = st(), t = ct(), now = Date.now(), target = t + G + S.off / 1000, have = !!S.sink && S.sink.covers(target), ahead = S.sink ? S.sink.bufEnd() - target : 0;
    if (S.userPaused) { if (!a.paused) a.pause(); return; }
    if (S.stalled) {
      if ((have && (ahead >= CFG.resumeAheadSec || S.aDone)) || S.aFailed) { S.stalled = false; try { p.play(); } catch (e) {} S.graceUntil = now + 1500; log('Audio ready (' + ahead.toFixed(0) + ' s buffered): resuming video'); }
      return;
    }
    if (s !== 'PLAYING') return;
    if (!have) {
      if (!S.aFailed && !S.aDone) { try { p.pause(); S.stalled = true; if (!a.paused) a.pause(); log('Video paused until audio is ready (t=' + t.toFixed(1) + ' s)'); } catch (e) { log('Could not pause video: ' + e); } }
      else if (!a.paused) a.pause();
      return;
    }
    if (a.paused) { try { a.currentTime = target + S.lead; a.play(); } catch (e) { log('audio start: ' + e); } S.graceUntil = now + 1500; S.calib = true; log('Audio started at ' + t.toFixed(1) + ' s'); return; }
    var d = a.currentTime - target;
    if (S.calib && now > S.graceUntil) { // one-off correction of the start latency, remembered as the next start lead
      S.calib = false;
      if (Math.abs(d) > 0.08) { S.lead = Math.max(0, Math.min(0.5, S.lead - d)); a.currentTime = target; S.graceUntil = now + 1000; log('Start calibration: drift was ' + (d * 1000).toFixed(0) + ' ms'); return; }
    }
    if (now > S.graceUntil && Math.abs(d) > CFG.hardResync) { a.currentTime = target; S.graceUntil = now + 1500; log('Hard resync: drift was ' + (d * 1000).toFixed(0) + ' ms'); }
    if (++S.ticks % 40 === 0) log('sync t=' + t.toFixed(1) + ' s drift=' + (d * 1000).toFixed(0) + ' ms ahead=' + ahead.toFixed(0) + ' s');
  }
  S.ticks = 0;

  function setFull(on) { full = on; var r = on ? [0, 0, 1920, 1080] : rect; if (!r) return; var obj = document.querySelector('object[type="application/avplayer"]'); if (obj) { obj.style.left = r[0] + 'px'; obj.style.top = r[1] + 'px'; obj.style.width = r[2] + 'px'; obj.style.height = r[3] + 'px'; } try { p.setDisplayRect(r[0], r[1], r[2], r[3]); } catch (e) {} }
  S.stop = function () {
    if (S.stopped) return; S.stopped = true; clearInterval(S.iv);
    try { a.pause(); a.removeAttribute('src'); a.load(); } catch (e) {}
    terminateWorkers(); try { if (full) setFull(false); } catch (e) {} try { p.close(); } catch (e) {}
    log('Playback stopped'); if (o.onStop) o.onStop(); fin();
  };
  S.pause = function () { S.userPaused = true; try { p.pause(); } catch (e) {} try { a.pause(); } catch (e) {} };
  S.resume = function () { S.userPaused = false; S.graceUntil = Date.now() + 1500; try { p.play(); } catch (e) { log('play: ' + e); } };
  S.seek = function (delta) {
    var tgt = Math.max(0, Math.min(m.info.durationSec - 5, ct() + delta)); log('Seek to ' + tgt.toFixed(1) + ' s');
    try { p.seekTo(Math.round(tgt * 1000), function () { log('AVPlay seek done'); }, function (e) { log('AVPlay seek failed: ' + e); }); } catch (e) { log('seekTo threw: ' + e); }
    S.aFailed = false; S.graceUntil = Date.now() + 1500; restartAudio(tgt);
  };
  S.setTrack = function (i) { if (i === S.aIdx || !m.tracks.audios[i]) return; S.aIdx = i; S.aFailed = false; restartAudio(ct()); };
  S.setOffsetMs = function (n) { S.off = n; };
  S.toggleFull = function () { setFull(!full); };

  var kp = ensureKeeper({ loadWasm: o.loadWasm, keeperUrl: o.keeperUrl || 'keeper.js', log: log });
  return parseMkv(rr, file.fileSize).then(function (mm) {
    m = mm; S.m = mm; S.tracks = mm.tracks.audios; S.aIdx = mm.tracks.audioIdx;
    log('MKV parsed: ' + mm.cues.length + ' cue points, duration ' + mm.info.durationSec.toFixed(1) + ' s, audio tracks ' + mm.tracks.audios.map(function (x, i) { return (i + 1) + ': ' + (x.lang || 'und') + ' ' + x.codec.replace('A_', '') + ' ' + x.ch + 'ch'; }).join(' | '));
    p.open(file.toURI());
    p.setListener({ onstreamcompleted: function () { log('AVPlay: stream completed'); S.stop(); }, onerror: function (e) { log('AVPlay error: ' + e); }, onresourceconflicted: function () { log('AVPlay: RESOURCE CONFLICT'); } });
    if (rect) setFull(false);
    // prepareAsync fails with UNKNOWN_ERROR_EVENT_FROM_PLAYER when AVPlay cannot decode any audio track; play() still works afterwards
    return new Promise(function (ok) { p.prepareAsync(function () { log('AVPlay prepared'); ok(); }, function (e) { log('AVPlay prepare reported ' + e + ' (expected when it cannot decode any audio track); continuing'); ok(); }); });
  }).then(function () {
    var native = []; try { native = p.getTotalTrackInfo().filter(function (x) { return x.type === 'AUDIO'; }); } catch (e) {}
    try { p.play(); } catch (e) { log('AVPlay play() failed: ' + e); }
    if (native.length) { S.sidecar = false; log('AVPlay decodes ' + native.length + ' audio track(s) itself: using its own sound (a second audio element would pause AVPlay)'); return S; }
    S.sidecar = true; S.sink = makeSink(a, S); S.tStart = Date.now(); S.iv = setInterval(tick, 250);
    kp.then(function () { if (!S.stopped) restartAudio(Math.max(0, ct())); });
    return S;
  });
}
return { start: start, parseMkv: parseMkv, makeReader: makeReader, stripCluster: stripCluster, stripRun: stripRun, audioOnlyTracks: audioOnlyTracks, config: CFG };
})();
