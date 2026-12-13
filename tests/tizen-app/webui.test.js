'use strict';

/* The web remote (service/webui.js): the one thing on the service a phone may
 * reach.  It must stay shut without the key the TV minted, and it must hand the
 * TV exactly the commands the phone queued. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');

var DIR  = path.join(__dirname, '../../tizen-app/service');
var SRC  = fs.readFileSync(path.join(DIR, 'service.js'), 'utf8');
var KEY  = '4821';

function load() {
    var handlers = [];
    var fakeHttp = { createServer: function (fn) {
        handlers.push(fn);
        return { listen: function (p, h, cb) { if (cb) cb(); }, on: function () {}, close: function () {} };
    } };
    var sandbox = {
        module: { exports: {} },
        Buffer: Buffer, console: { log: function () {} },
        setTimeout: setTimeout, clearTimeout: clearTimeout,
        process: { on: function () {} },
        require: function (name) {
            if (name === 'http') return fakeHttp;
            if (name === './webui.js') return require(path.join(DIR, 'webui.js'));
            return require(name);
        }
    };
    vm.runInNewContext(SRC, sandbox);
    require(path.join(DIR, 'webui.js')).reset();
    return handlers[0];
}

function call(handler, method, url, body, peer) {
    var out = { code: 0, body: '', type: '' };
    var listeners = {};
    var req = { method: method, url: url, headers: {},
                socket: { remoteAddress: peer || '127.0.0.1' },
                on: function (ev, fn) { listeners[ev] = fn; } };
    var res = {
        writeHead: function (code, headers) {
            out.code = code;
            out.type = (headers && headers['Content-Type']) || '';
        },
        end: function (b) { out.body = String(b === undefined ? '' : b); }
    };
    handler(req, res);
    // A refused request never reads its body, so there is no listener to feed.
    if (body !== undefined && listeners.data) { listeners.data(JSON.stringify(body)); listeners.end(); }
    return out;
}

var PHONE = '192.168.2.55';

/* The page puts the key in every URL it calls (webui-page.js), so the calls a
 * test makes on the phone's behalf carry it the same way. */
function phone(u) { return u + (u.indexOf('?') < 0 ? '?' : '&') + 'key=' + KEY; }

test('the page is served to the TV without disarming anything', function () {
    var h = load();
    var r = call(h, 'GET', '/webui');
    assert.strictEqual(r.code, 200);
    assert.ok(/text\/html/.test(r.type), r.type);
    assert.ok(r.body.indexOf('<title>Tessel Remote</title>') > 0);
});

test('a phone without the key is refused on every route but the page that asks for it', function () {
    var h = load();
    // The page is the form that asks for the four digits; it carries no data.
    assert.strictEqual(call(h, 'GET', '/webui', undefined, PHONE).code, 200);
    ['/webui/api/state', '/webui/api/poll', '/webui/api/command', '/webui/api/list'].forEach(function (u) {
        var r = call(h, 'GET', u, undefined, PHONE);
        assert.strictEqual(r.code, 403, u);
        assert.strictEqual(r.body, 'Forbidden', u);
    });
    // Minted on loopback only: a phone cannot arm the remote itself.
    assert.strictEqual(call(h, 'POST', '/webui/api/arm', { key: KEY }, PHONE).code, 403);
});

test('the page asks for the code when it has none, and keeps the one that works', function () {
    var html = require(path.join(DIR, 'webui-page.js')).html;
    assert.ok(html.indexOf('id="code"') > 0, 'the code field');
    assert.ok(html.indexOf('id="btnPair"') > 0, 'the connect button');
    assert.ok(html.indexOf("localStorage.getItem(STORE)") > 0, 'the code is remembered');
    assert.ok(html.indexOf("var STORE = 'tesselRemoteKey'") > 0, 'the code is remembered under one name');
    // Nothing is drawn from a page that has no code: it asks first.
    assert.ok(/if \(!KEY\) \{/.test(html));
});

test('the four-digit key the TV mints is what opens the page, and anything else is refused', function () {
    var h = load();
    assert.strictEqual(call(h, 'POST', '/webui/api/arm', { key: '123' }).code, 400);      // too short
    assert.strictEqual(call(h, 'POST', '/webui/api/arm', { key: 'abcd' }).code, 400);     // not digits
    var armed = call(h, 'POST', '/webui/api/arm', { key: KEY });
    assert.strictEqual(armed.code, 200, armed.body);
    var state = JSON.parse(armed.body);
    assert.strictEqual(state.armed, true);
    assert.ok(state.urls.some(function (u) { return u.indexOf('key=' + KEY) > 0; }), armed.body);

    assert.strictEqual(call(h, 'GET', '/webui/api/state?key=' + KEY, undefined, PHONE).code, 200);
    assert.strictEqual(call(h, 'GET', '/webui/api/state?key=0000', undefined, PHONE).code, 403);
    assert.strictEqual(call(h, 'GET', '/webui/api/state?key=' + KEY.slice(1), undefined, PHONE).code, 403);
});

test('a burst of wrong keys shuts the door instead of letting four digits be guessed', function () {
    var h = load();
    call(h, 'POST', '/webui/api/arm', { key: KEY });
    assert.strictEqual(call(h, 'GET', '/webui/api/state?key=' + KEY, undefined, PHONE).code, 200);
    // 20 wrong tries: the last still answers 403, and the right key now waits.
    for (var i = 0; i < 20; i++) {
        assert.strictEqual(call(h, 'GET', '/webui/api/state?key=0000', undefined, PHONE).code, 403, 'try ' + i);
    }
    assert.strictEqual(call(h, 'GET', '/webui/api/state?key=' + KEY, undefined, PHONE).code, 403);
    // The TV itself is never locked out: the guard only asks for a peer that is not the TV.
    assert.strictEqual(call(h, 'GET', '/webui?key=' + KEY).code, 200);
});

test('a queued command reaches the TV once, and an unknown one is refused', function () {
    var h = load();
    call(h, 'POST', '/webui/api/arm', { key: KEY });
    assert.strictEqual(call(h, 'POST', phone('/webui/api/command'), { cmd: 'nope' }, PHONE).code, 400);
    assert.strictEqual(call(h, 'POST', phone('/webui/api/command'), { cmd: 'play', arg: { url: 'http://a/b.mkv' } }, PHONE).code, 200);
    assert.strictEqual(call(h, 'POST', phone('/webui/api/command'), { cmd: 'toggle' }, PHONE).code, 200);

    var first = JSON.parse(call(h, 'GET', '/webui/api/poll').body);
    assert.deepStrictEqual(first.commands.map(function (c) { return c.cmd; }), ['play', 'toggle']);
    assert.strictEqual(first.commands[0].arg.url, 'http://a/b.mkv');

    var second = JSON.parse(call(h, 'GET', '/webui/api/poll').body);
    assert.deepStrictEqual(second.commands, []);
});

test('what the TV reports is what the page is told is playing', function () {
    var h = load();
    call(h, 'POST', '/webui/api/arm', { key: KEY });
    call(h, 'POST', phone('/webui/api/report'),
         { state: 'PLAYING', title: 'Movie.mkv', position: 60000, duration: 5400000 }, PHONE);
    var d = JSON.parse(call(h, 'GET', phone('/webui/api/state'), undefined, PHONE).body);
    assert.strictEqual(d.player.state, 'PLAYING');
    assert.strictEqual(d.player.title, 'Movie.mkv');
    assert.strictEqual(d.player.position, 60000);
    assert.strictEqual(d.bridge.alive, true);
});

test('the queue is capped, so a forgotten phone cannot pile commands up', function () {
    var h = load();
    call(h, 'POST', '/webui/api/arm', { key: KEY });
    for (var i = 0; i < 30; i++) call(h, 'POST', phone('/webui/api/command'), { cmd: 'toggle' }, PHONE);
    var d = JSON.parse(call(h, 'GET', '/webui/api/poll').body);
    assert.strictEqual(d.commands.length, 20);
});
/* An app updated on top of an older service has to be able to tell: the
 * liveness check names what this build can do (js/webui-bridge.js reads it
 * before it mints a key). */
test('the liveness check says the web remote is part of this service', function () {
    var h = load();
    var r = call(h, 'GET', '/smb/ping');
    assert.strictEqual(r.code, 200);
    var d = JSON.parse(r.body);
    assert.ok(Array.isArray(d.features), r.body);
    assert.ok(d.features.indexOf('webui') >= 0, r.body);
});

/* The page offers whatever webui.js ALLOWED says; the TV only does what the
 * bridge's switch handles. A command in one and not the other is a button that
 * quietly does nothing, so the two lists have to be the same list. */
test('every command the service accepts is a command the TV runs', function () {
    var webui = require(path.join(DIR, 'webui.js'));
    var bridge = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/webui-bridge.js'), 'utf8');
    var handled = [];
    var re = /case '([a-z-]+)'/g, m;
    while ((m = re.exec(bridge))) handled.push(m[1]);
    assert.deepStrictEqual(handled.sort(), webui.ALLOWED.slice().sort());
});
