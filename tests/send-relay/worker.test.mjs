/* The relay between the "Send to TV" page and ntfy.sh (issue #256): what it
 * passes on, and what it turns away.  ntfy.sh is stood in for by a function
 * that records what it was sent. */

import assert from 'node:assert';
import test from 'node:test';
import { handle } from '../../send-relay/worker.js';

const PAGE = 'https://tessel.madebypatrick.nl';
const HERE = 'https://tessel-send.example.workers.dev';

/* Answers in turn with the statuses given (the last one from then on);
 * 0 stands for a request that fails or hangs. */
function ntfy() {
    const statuses = [].slice.call(arguments);
    const sent = [];
    const send = async function (url, init) {
        sent.push({ url: url, init: init });
        const status = statuses.length > 1 ? statuses.shift() : (statuses[0] === undefined ? 200 : statuses[0]);
        if (!status) throw new Error('no answer');
        return new Response('{}', { status: status });
    };
    return { sent: sent, send: send };
}
const noPause = function () { return Promise.resolve(); };
function post(path, body, origin) {
    const headers = {};
    if (origin !== null) headers.Origin = origin || PAGE;
    return new Request(HERE + path, { method: 'POST', body: body, headers: headers });
}

test('an address from the page goes on to the TV\'s topic, without the page\'s Origin', async function () {
    const n = ntfy();
    const res = await handle(post('/vlctv-k3j9x0a7bq', ' https://example.com/film.mkv?a=1&b=2 \n'), n.send);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), PAGE);
    assert.strictEqual(n.sent.length, 1);
    assert.strictEqual(n.sent[0].url, 'https://ntfy.sh/vlctv-k3j9x0a7bq');
    assert.strictEqual(n.sent[0].init.method, 'POST');
    assert.strictEqual(n.sent[0].init.body, 'https://example.com/film.mkv?a=1&b=2');
    assert.deepStrictEqual(Object.keys(n.sent[0].init.headers).sort(), ['Content-Type', 'Title']);
});

test('rtsp and other schemes are addresses too', async function () {
    const n = ntfy();
    assert.strictEqual((await handle(post('/vlctv-k3j9x0a7bq', 'rtsp://192.168.1.20:554/stream1'), n.send)).status, 200);
});

test('the page under its old name may post as well', async function () {
    const n = ntfy();
    const res = await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.m3u8', 'https://vlc-tizen.madebypatrick.nl'), n.send);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://vlc-tizen.madebypatrick.nl');
});

test('another site, or no site at all, is turned away and nothing is sent', async function () {
    for (const origin of ['https://example.org', null]) {
        const n = ntfy();
        const res = await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4', origin), n.send);
        assert.strictEqual(res.status, 403);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), null);
        assert.strictEqual(n.sent.length, 0);
    }
});

test('only a pairing topic: this is not a door to the rest of ntfy.sh', async function () {
    for (const path of ['/', '/alerts', '/vlctv-', '/vlctv-ab/json', '/vlctv-k3j9x0a7bq%2Fpublish', '/v1/account']) {
        const n = ntfy();
        assert.strictEqual((await handle(post(path, 'https://example.com/a.mp4'), n.send)).status, 400, path);
        assert.strictEqual(n.sent.length, 0, path);
    }
});

test('only one address: no text, no second line, nothing oversized', async function () {
    const bad = ['', 'hello', 'example.com/film.mkv', 'https://example.com/a.mp4\nhttps://example.com/b.mp4', 'https://example.com/a b.mp4'];
    for (const body of bad) {
        const n = ntfy();
        assert.strictEqual((await handle(post('/vlctv-k3j9x0a7bq', body), n.send)).status, 400, JSON.stringify(body));
        assert.strictEqual(n.sent.length, 0);
    }
    const n = ntfy();
    assert.strictEqual((await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/' + 'a'.repeat(5000)), n.send)).status, 413);
    assert.strictEqual(n.sent.length, 0);
});

test('the browser\'s preflight is answered for the page only', async function () {
    const n = ntfy();
    const ok = await handle(new Request(HERE + '/vlctv-k3j9x0a7bq', { method: 'OPTIONS', headers: { Origin: PAGE } }), n.send);
    assert.strictEqual(ok.status, 204);
    assert.strictEqual(ok.headers.get('Access-Control-Allow-Origin'), PAGE);
    const no = await handle(new Request(HERE + '/vlctv-k3j9x0a7bq', { method: 'OPTIONS', headers: { Origin: 'https://example.org' } }), n.send);
    assert.strictEqual(no.status, 403);
    assert.strictEqual((await handle(new Request(HERE + '/vlctv-k3j9x0a7bq', { headers: { Origin: PAGE } }), n.send)).status, 405);
});

test('ntfy.sh busy or hanging on the shared address is tried again', async function () {
    let n = ntfy(429, 0, 200);
    let res = await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, {}, noPause);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(n.sent.length, 3);
    assert.ok(n.sent[0].init.signal, 'each try is cut short if it hangs');
});

test('ntfy.sh busy or down for good is said so, with the page still able to read the answer', async function () {
    let n = ntfy(429);
    let res = await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, {}, noPause);
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), PAGE);
    assert.strictEqual(n.sent.length, 4, 'after four tries');

    n = ntfy(0);
    res = await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, {}, noPause);
    assert.strictEqual(res.status, 502);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), PAGE);
});

test('a refusal is not tried again', async function () {
    const n = ntfy(403);
    assert.strictEqual((await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, {}, noPause)).status, 502);
    assert.strictEqual(n.sent.length, 1);
});

test('an ntfy.sh token, when one is set, goes with the request', async function () {
    let n = ntfy();
    await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, { NTFY_TOKEN: 'tk_example' }, noPause);
    assert.strictEqual(n.sent[0].init.headers.Authorization, 'Bearer tk_example');
    n = ntfy();
    await handle(post('/vlctv-k3j9x0a7bq', 'https://example.com/a.mp4'), n.send, {}, noPause);
    assert.strictEqual(n.sent[0].init.headers.Authorization, undefined);
});
