/* Tessel send relay: a Cloudflare Worker between the "Send to TV" page and
 * ntfy.sh.
 *
 * The page (docs/index.html, on tessel.madebypatrick.nl) used to post the
 * address straight to ntfy.sh.  ntfy.sh now refuses every publish that comes
 * from a web page on another site (403 "blocked", any request that carries an
 * Origin, a Referer or Sec-Fetch-Site: cross-site), which a browser shows as
 * "Failed to fetch" (issue #256).  The page posts here instead and this
 * passes it on, server to server.  The TV still reads from ntfy.sh as it
 * always did, so no installed version of the app has to change.
 *
 *   POST /vlctv-<code>     body: the address, as text
 *
 * Nothing is stored and nothing is logged here.  It only carries what the
 * page sends: a topic that looks like a pairing code and one address. */

const NTFY = 'https://ntfy.sh';

// The pages that may post: the phone page, and its name before 1.7.0.
const ORIGINS = [
    'https://tessel.madebypatrick.nl',
    'https://vlc-tizen.madebypatrick.nl'
];
const TOPIC_RE   = /^vlctv-[A-Za-z0-9_-]{4,64}$/;
const ADDRESS_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;      // one address, no spaces or line breaks
const MAX_BYTES  = 4096;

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

export async function handle(request, send) {
    const origin  = request.headers.get('Origin') || '';
    const allowed = ORIGINS.indexOf(origin) >= 0 ? origin : '';
    const topic   = decodeURIComponent(new URL(request.url).pathname.slice(1));

    if (request.method === 'OPTIONS')
        return allowed ? new Response(null, { status: 204, headers: cors(allowed) }) : answer(403, 'not from this page');
    if (request.method !== 'POST')  return answer(405, 'POST only', allowed);
    if (!allowed)                   return answer(403, 'not from this page');
    if (!TOPIC_RE.test(topic))      return answer(400, 'not a pairing code', allowed);

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BYTES)         return answer(413, 'address too long', allowed);
    const address = (await request.text()).trim();
    if (address.length > MAX_BYTES) return answer(413, 'address too long', allowed);
    if (!ADDRESS_RE.test(address))  return answer(400, 'not an address', allowed);

    let res;
    try {
        res = await send(NTFY + '/' + encodeURIComponent(topic), {
            method:  'POST',
            body:    address,
            headers: { 'Title': 'Tessel URL', 'Content-Type': 'text/plain; charset=utf-8' }
        });
    } catch (e) {
        return answer(502, 'ntfy.sh could not be reached', allowed);
    }
    // ntfy's own answer is passed on as a status only: 200, or 429 when it is busy.
    if (res.ok) return answer(200, 'sent', allowed);
    return answer(res.status === 429 ? 429 : 502, 'ntfy.sh answered ' + res.status, allowed);
}

export default {
    fetch(request) { return handle(request, fetch); }
};
