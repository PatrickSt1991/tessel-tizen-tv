/* The relay between the "Send to TV" page and the TV (issue #256): what it
 * keeps and passes on, what it hands the TV, and what it turns away.  ntfy.sh
 * and the store are stood in for by functions that record what they got. */

import assert from 'node:assert';
import test from 'node:test';
import { handle } from '../../send-relay/worker.js';

const PAGE  = 'https://tessel.madebypatrick.nl';
const HERE  = 'https://tessel-send.example.workers.dev';
const TOPIC = '/vlctv-k3j9x0a7bq';
const T0    = 1797750000000;

/* A relay with its surroundings.  ntfy answers in turn with the statuses
 * given (the last one from then on); 0 stands for a request that fails or
 * hangs.  storeDown makes the store fail. */
function relay(opts) {
    opts = opts || {};
    const statuses = (opts.ntfy || [200]).slice();
    const r = { sent: [], kept: {}, later: [], clock: T0 };
    r.io = {
        send: async function (url, init) {
            r.sent.push({ url: url, init: init });
            const status = statuses.length > 1 ? statuses.shift() : statuses[0];
            if (!status) throw new Error('no answer');
            return new Response('{}', { status: status });
        },
        store: {
            get: async function (topic) { if (opts.storeDown) throw new Error('down'); return r.kept[topic] || null; },
            put: async function (topic, last) { if (opts.storeDown) throw new Error('down'); r.kept[topic] = last; }
        },
        env:   opts.env || {},
        later: function (p) { r.later.push(p); },
        pause: function () { return Promise.resolve(); },
        now:   function () { return r.clock; }
    };
    r.post = function (path, body, origin) {
        const headers = {};
        if (origin !== null) headers.Origin = origin || PAGE;
        return handle(new Request(HERE + path, { method: 'POST', body: body, headers: headers }), r.io);
    };
    r.get = function (path, headers) { return handle(new Request(HERE + path, { headers: headers || {} }), r.io); };
    r.settle = function () { return Promise.all(r.later); };
    return r;
}

test('an address from the page is kept for the TV and passed on to ntfy.sh without the page\'s Origin', async function () {
    const r = relay();
    const res = await r.post(TOPIC, ' https://example.com/film.mkv?a=1&b=2 \n');
    await r.settle();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), PAGE);
    assert.deepStrictEqual(r.kept['vlctv-k3j9x0a7bq'], { address: 'https://example.com/film.mkv?a=1&b=2', time: T0 });
    assert.strictEqual(r.sent.length, 1);
    assert.strictEqual(r.sent[0].url, 'https://ntfy.sh/vlctv-k3j9x0a7bq');
    assert.strictEqual(r.sent[0].init.method, 'POST');
    assert.strictEqual(r.sent[0].init.body, 'https://example.com/film.mkv?a=1&b=2');
    assert.deepStrictEqual(Object.keys(r.sent[0].init.headers).sort(), ['Content-Type', 'Title']);
});

test('the TV reads the last address here, in the shape of an ntfy.sh poll', async function () {
    const r = relay();
    await r.post(TOPIC, 'https://example.com/one.mp4');
    r.clock += 5000;
    await r.post(TOPIC, 'https://example.com/two.mp4');
    const res = await r.get(TOPIC + '/json?poll=1', { Origin: 'file://' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
    assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');
    const lines = (await res.text()).split('\n').filter(Boolean).map(function (l) { return JSON.parse(l); });
    assert.deepStrictEqual(lines, [{ event: 'message', topic: 'vlctv-k3j9x0a7bq', time: (T0 + 5000) / 1000, message: 'https://example.com/two.mp4' }]);
});

test('a code nothing was sent to reads as empty, and so does an address of yesterday', async function () {
    const r = relay();
    assert.strictEqual(await (await r.get(TOPIC + '/json?poll=1')).text(), '');
    await r.post(TOPIC, 'https://example.com/one.mp4');
    r.clock += 12 * 60 * 60 * 1000;
    const res = await r.get(TOPIC + '/json?poll=1');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), '');
});

test('a send counts as sent once it is kept, whatever ntfy.sh says', async function () {
    const r = relay({ ntfy: [429] });
    const res = await r.post(TOPIC, 'https://example.com/a.mp4');
    assert.strictEqual(res.status, 200);
    await r.settle();
    assert.strictEqual(r.sent.length, 4, 'ntfy.sh was still tried, four times, for the older apps');
    assert.match(await (await r.get(TOPIC + '/json')).text(), /a\.mp4/);
});

test('ntfy.sh busy or hanging on the shared address is tried again', async function () {
    const r = relay({ ntfy: [429, 0, 200] });
    await r.post(TOPIC, 'https://example.com/a.mp4');
    await r.settle();
    assert.strictEqual(r.sent.length, 3);
    assert.ok(r.sent[0].init.signal, 'each try is cut short if it hangs');
});

test('a refusal from ntfy.sh is not tried again', async function () {
    const r = relay({ ntfy: [403] });
    await r.post(TOPIC, 'https://example.com/a.mp4');
    await r.settle();
    assert.strictEqual(r.sent.length, 1);
});

test('with the store down ntfy.sh is the only way, and its answer is the answer', async function () {
    let r = relay({ storeDown: true });
    assert.strictEqual((await r.post(TOPIC, 'https://example.com/a.mp4')).status, 200);
    assert.strictEqual(r.sent.length, 1);

    r = relay({ storeDown: true, ntfy: [429] });
    let res = await r.post(TOPIC, 'https://example.com/a.mp4');
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), PAGE, 'the page can read why');

    r = relay({ storeDown: true, ntfy: [0] });
    assert.strictEqual((await r.post(TOPIC, 'https://example.com/a.mp4')).status, 502);
    assert.strictEqual((await r.get(TOPIC + '/json')).status, 503, 'and the TV is told to try again, not that nothing was sent');
});

test('an ntfy.sh token, when one is set, goes with the request', async function () {
    let r = relay({ env: { NTFY_TOKEN: 'tk_example' } });
    await r.post(TOPIC, 'https://example.com/a.mp4');
    assert.strictEqual(r.sent[0].init.headers.Authorization, 'Bearer tk_example');
    r = relay();
    await r.post(TOPIC, 'https://example.com/a.mp4');
    assert.strictEqual(r.sent[0].init.headers.Authorization, undefined);
});

test('rtsp and other schemes are addresses too', async function () {
    assert.strictEqual((await relay().post(TOPIC, 'rtsp://192.168.1.20:554/stream1')).status, 200);
});

test('the page under its old name may post as well', async function () {
    const res = await relay().post(TOPIC, 'https://example.com/a.m3u8', 'https://vlc-tizen.madebypatrick.nl');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://vlc-tizen.madebypatrick.nl');
});

test('another site, or no site at all, may not send: nothing is kept and nothing passed on', async function () {
    for (const origin of ['https://example.org', null]) {
        const r = relay();
        const res = await r.post(TOPIC, 'https://example.com/a.mp4', origin);
        assert.strictEqual(res.status, 403);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), null);
        assert.strictEqual(r.sent.length, 0);
        assert.deepStrictEqual(r.kept, {});
    }
});

test('only a pairing topic: this is not a door to the rest of ntfy.sh', async function () {
    for (const path of ['/', '/alerts', '/vlctv-', '/vlctv-ab/json', '/vlctv-k3j9x0a7bq/publish', '/vlctv-k3j9x0a7bq%2Fpublish', '/v1/account', '/%E0%A4%A']) {
        const r = relay();
        assert.strictEqual((await r.post(path, 'https://example.com/a.mp4')).status, 400, path);
        assert.strictEqual(r.sent.length, 0, path);
        assert.deepStrictEqual(r.kept, {}, path);
    }
    for (const path of ['/', '/vlctv-k3j9x0a7bq', '/alerts/json', '/vlctv-k3j9x0a7bq/json/more', '/vlctv-k3j9x0a7bq/sse'])
        assert.strictEqual((await relay().get(path)).status, 404, path);
});

test('only one address: no text, no second line, nothing oversized', async function () {
    const bad = ['', 'hello', 'example.com/film.mkv', 'https://example.com/a.mp4\nhttps://example.com/b.mp4', 'https://example.com/a b.mp4'];
    for (const body of bad) {
        const r = relay();
        assert.strictEqual((await r.post(TOPIC, body)).status, 400, JSON.stringify(body));
        assert.strictEqual(r.sent.length, 0);
        assert.deepStrictEqual(r.kept, {});
    }
    const r = relay();
    assert.strictEqual((await r.post(TOPIC, 'https://example.com/' + 'a'.repeat(5000))).status, 413);
    assert.deepStrictEqual(r.kept, {});
});

test('the browser\'s preflight is answered for the page only', async function () {
    const r = relay();
    const ok = await handle(new Request(HERE + TOPIC, { method: 'OPTIONS', headers: { Origin: PAGE } }), r.io);
    assert.strictEqual(ok.status, 204);
    assert.strictEqual(ok.headers.get('Access-Control-Allow-Origin'), PAGE);
    const no = await handle(new Request(HERE + TOPIC, { method: 'OPTIONS', headers: { Origin: 'https://example.org' } }), r.io);
    assert.strictEqual(no.status, 403);
    assert.strictEqual((await handle(new Request(HERE + TOPIC, { method: 'DELETE', headers: { Origin: PAGE } }), r.io)).status, 405);
});
