/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Tessel send relay: a Cloudflare Worker that carries an address from the
 * "Send to TV" page to the TV.
 *
 * The page (docs/index.html, on tessel.madebypatrick.nl) used to post the
 * address straight to ntfy.sh, and the TV read it there.  ntfy.sh now
 * refuses every publish that comes from a web page on another site (403
 * "blocked", any request that carries an Origin, a Referer or
 * Sec-Fetch-Site: cross-site), which a browser shows as "Failed to fetch"
 * (issue #256).
 *
 *   POST /vlctv-<code>            body: the address, as text    (the page)
 *   GET  /vlctv-<code>/json       the last address sent         (the TV)
 *
 *   POST /vlctv-<code>-srv        a transcode server saying where it is
 *   GET  /vlctv-<code>-srv/json   that, for the TV that is pairing with it
 *
 * The address is kept here, per pairing code, for twelve hours, and the TV
 * reads it here.  The answer to the TV has the shape of ntfy's own poll
 * answer, so an app reads either the same way.
 *
 * The address is passed on to ntfy.sh as well, server to server: the apps
 * from before this relay (Tessel up to 1.57, Tessel Lite 1.1.0) only know
 * ntfy.sh.  That part can fail, see below, and goes when those versions are
 * gone.
 *
 * Nothing else is kept and nothing is logged: one address per code. */

const NTFY = 'https://ntfy.sh';

// The pages that may post: the phone page, and its name before 1.7.0.
const ORIGINS = [
    'https://tessel.madebypatrick.nl',
    'https://vlc-tizen.madebypatrick.nl'
];
const TOPIC_RE   = /^vlctv-[A-Za-z0-9_-]{4,64}$/;
const ADDRESS_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;      // one address, no spaces or line breaks
const MAX_BYTES  = 4096;

/* Pairing a transcode server by code: the server says where on the home
 * network it is, the TV with that code reads it.  That used to go over
 * ntfy.sh alone, which has said more of its anonymous use may be closed
 * (blog.ntfy.sh, 16 December 2026).
 *
 * ntfy.sh closed its door to web pages because hacked sites sent what they
 * stole through it.  This door takes nothing of the kind: not from a browser
 * at all (a browser cannot leave Origin off a post to another site), and only
 * an announcement of fixed shape, whose address must be one on a home
 * network. */
const SRV_RE      = /-srv$/;
const SRV_TYPES   = ['vlc-tv-transcode-server', 'transcode-server'];
const SRV_URL_RE  = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d{1,5})?$/;
const SRV_TOKEN_RE = /^[A-Za-z0-9_-]{0,256}$/;
const SRV_MAX_BYTES = 1024;
const SRV_NAME_MAX  = 80;

// 10.x, 172.16-31.x, 192.168.x, 169.254.x, 100.64-127.x (carrier and VPN ranges), 127.x
function homeAddress(url) {
    const m = SRV_URL_RE.exec(url);
    if (!m) return false;
    const a = +m[1], b = +m[2];
    if (+m[1] > 255 || +m[2] > 255 || +m[3] > 255 || +m[4] > 255) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
           (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
/* The announcement as it is kept, or null when it is not one. */
function announcement(text) {
    let a;
    try { a = JSON.parse(text); } catch (e) { return null; }
    if (!a || typeof a !== 'object' || SRV_TYPES.indexOf(a.type) < 0) return null;
    if (typeof a.url !== 'string' || !homeAddress(a.url)) return null;
    const token = a.token === undefined ? '' : a.token;
    if (typeof token !== 'string' || !SRV_TOKEN_RE.test(token)) return null;
    const name = String(a.name === undefined ? '' : a.name).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, SRV_NAME_MAX);
    return JSON.stringify({ type: a.type, url: a.url, token: token, name: name });
}
async function announce(request, topic, io) {
    // A browser sends at least one of these with a post to another site.
    if (request.headers.get('Origin') || request.headers.get('Sec-Fetch-Site') || request.headers.get('Referer'))
        return answer(403, 'not from a web page');
    if (Number(request.headers.get('Content-Length') || 0) > SRV_MAX_BYTES) return answer(413, 'too long');
    const text = await request.text();
    if (text.length > SRV_MAX_BYTES) return answer(413, 'too long');
    const kept = announcement(text);
    if (!kept) return answer(400, 'not a server announcement');
    try { await io.store.put(topic, { address: kept, time: (io.now || Date.now)() }); }
    catch (e) { return answer(503, 'try again'); }
    return answer(200, 'kept');
}
const KEEP_MS    = 12 * 60 * 60 * 1000;                  // as long as ntfy.sh keeps a message

/* ntfy.sh counts requests per address it is called from (60 in five minutes),
 * and a Worker calls from addresses it shares with every other Worker: some
 * of them are over that limit at any moment, and measured on the first day
 * one send in three came back 429 or hung.  So a send is tried a few times,
 * each try cut short if it hangs; with four tries 18 of 20 arrived.  A second
 * copy of the same address on the topic does no harm: the TV plays the last
 * one.
 *
 * With an ntfy.sh access token in the secret NTFY_TOKEN (wrangler secret put
 * NTFY_TOKEN) the requests count against that account instead of the shared
 * address. */
const TRIES      = 4;
const TRY_MS     = 4000;
const PAUSE_MS   = 250;

function cors(origin) {
    return {
        'Access-Control-Allow-Origin':  origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Title',
        'Access-Control-Max-Age':       '86400',
        'Vary':                         'Origin'
    };
}
function answer(status, text, origin) {
    const headers = origin ? cors(origin) : {};
    headers['Content-Type'] = 'text/plain; charset=utf-8';
    return new Response(text, { status: status, headers: headers });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* The address on to ntfy.sh.  Resolves to ntfy's status: 200, or the last
 * refusal, or 0 when it gave no answer at all. */
async function toNtfy(topic, address, io) {
    const headers = { 'Title': 'Tessel URL', 'Content-Type': 'text/plain; charset=utf-8' };
    if (io.env && io.env.NTFY_TOKEN) headers.Authorization = 'Bearer ' + io.env.NTFY_TOKEN;
    let status = 0;
    for (let i = 0; i < TRIES; i++) {
        if (i) await (io.pause || sleep)(PAUSE_MS * i);
        try {
            const res = await io.send(NTFY + '/' + encodeURIComponent(topic), {
                method: 'POST', body: address, headers: headers,
                signal: AbortSignal.timeout(TRY_MS)
            });
            if (res.ok) return 200;
            status = res.status;
            // Busy or broken may pass; anything else will be the same next time.
            if (status !== 429 && status < 500) break;
        } catch (e) { status = 0; }
    }
    return status;
}

/* What the TV asks for.  Any site and any app may ask: whoever knows the code
 * may read its topic, on ntfy.sh as much as here. */
async function read(topic, io) {
    let last = null;
    try { last = await io.store.get(topic); } catch (e) { return answer(503, 'try again', '*'); }
    const now = (io.now || Date.now)();
    let body = '';
    if (last && last.address && now - last.time < KEEP_MS)
        body = JSON.stringify({ event: 'message', topic: topic, time: Math.floor(last.time / 1000), message: last.address }) + '\n';
    return new Response(body, { status: 200, headers: {
        'Content-Type':                'application/x-ndjson; charset=utf-8',
        'Cache-Control':               'no-store',
        'Access-Control-Allow-Origin': '*'
    } });
}

/* io: { send, store: { get(topic), put(topic, { address, time }) }, env,
 *       later(promise), pause(ms), now() }.  The Worker fills it in below;
 * the tests put their own in. */
export async function handle(request, io) {
    const origin  = request.headers.get('Origin') || '';
    const allowed = ORIGINS.indexOf(origin) >= 0 ? origin : '';
    let parts;
    try { parts = decodeURIComponent(new URL(request.url).pathname.slice(1)).split('/'); }
    catch (e) { return answer(400, 'not a pairing code', allowed); }
    const topic = parts[0];

    if (request.method === 'GET') {
        if (parts.length !== 2 || parts[1] !== 'json' || !TOPIC_RE.test(topic)) return answer(404, 'nothing here');
        return read(topic, io);
    }
    if (request.method === 'POST' && parts.length === 1 && TOPIC_RE.test(topic) && SRV_RE.test(topic))
        return announce(request, topic, io);
    if (request.method === 'OPTIONS')
        return allowed ? new Response(null, { status: 204, headers: cors(allowed) }) : answer(403, 'not from this page');
    if (request.method !== 'POST')  return answer(405, 'POST only', allowed);
    if (!allowed)                   return answer(403, 'not from this page');
    if (parts.length !== 1 || !TOPIC_RE.test(topic)) return answer(400, 'not a pairing code', allowed);

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BYTES)         return answer(413, 'address too long', allowed);
    const address = (await request.text()).trim();
    if (address.length > MAX_BYTES) return answer(413, 'address too long', allowed);
    if (!ADDRESS_RE.test(address))  return answer(400, 'not an address', allowed);

    let kept = false;
    try { await io.store.put(topic, { address: address, time: (io.now || Date.now)() }); kept = true; } catch (e) {}

    const passedOn = toNtfy(topic, address, io);
    if (kept) {
        // Sent, as far as an app of today goes: the older ones get theirs when ntfy.sh takes it.
        if (io.later) io.later(passedOn.catch(function () {}));
        return answer(200, 'sent', allowed);
    }
    // Not kept here: ntfy.sh is then the only way to the TV.
    const status = await passedOn;
    if (status === 200) return answer(200, 'sent', allowed);
    if (!status) return answer(502, 'could not be kept, and ntfy.sh could not be reached', allowed);
    return answer(status === 429 ? 429 : 502, 'could not be kept, and ntfy.sh answered ' + status, allowed);
}

/* One per pairing code: the last address sent to it.  A Durable Object and
 * not KV, which may hand a TV the answer of a minute ago. */
export class Topic {
    constructor(ctx) { this.ctx = ctx; }
    async fetch(request) {
        if (request.method === 'PUT') {
            await this.ctx.storage.put('last', await request.json());
            await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
            return new Response('kept');
        }
        return Response.json((await this.ctx.storage.get('last')) || null);
    }
    async alarm() { await this.ctx.storage.deleteAll(); }
}

function topics(env) {
    function stub(topic) { return env.TOPICS.get(env.TOPICS.idFromName(topic)); }
    return {
        get: async function (topic) {
            const res = await stub(topic).fetch('https://topic/last');
            if (!res.ok) throw new Error('store ' + res.status);
            return res.json();
        },
        put: async function (topic, last) {
            const res = await stub(topic).fetch('https://topic/last', { method: 'PUT', body: JSON.stringify(last) });
            if (!res.ok) throw new Error('store ' + res.status);
        }
    };
}

export default {
    fetch(request, env, ctx) {
        return handle(request, {
            // Not `send: fetch`: called as io.send() it would have io for its
            // `this`, which a Worker's fetch refuses ("Illegal invocation").
            send:  function (url, init) { return fetch(url, init); },
            store: topics(env),
            env:   env,
            later: function (p) { ctx.waitUntil(p); }
        });
    }
};
