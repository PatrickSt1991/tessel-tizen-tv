'use strict';

/* js/webui-bridge.js — the TV's end of the web remote.  What is tested here is
 * the handshake with the background service: an app updated on a TV whose
 * previous service still holds the port must say so instead of pressing a
 * button that ends in a 404. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var I18n   = require('./helpers/i18n.js');

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/js/webui-bridge.js'), 'utf8');
var KEY = '4821';

/* A service that answers /smb/ping with `ping` and records every request it
 * was sent.  ping = undefined means nothing answers on the port at all. */
function load(opts) {
    opts = opts || {};
    var settings = { webuiEnabled: true, webuiKey: KEY };
    Object.keys(opts.settings || {}).forEach(function (k) { settings[k] = opts.settings[k]; });
    var sent = [];
    var started = 0;         // how often SMB.ensureService was asked

    function reply(x, status, body) {
        x.readyState = 4; x.status = status;
        x.responseText = typeof body === 'string' ? body : JSON.stringify(body);
        if (x.onreadystatechange) x.onreadystatechange();
    }
    function FakeXHR() {}
    FakeXHR.prototype.open = function (m, u) { this.url = u; };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function (body) {
        sent.push({ url: this.url, body: body });
        if (/\/smb\/ping$/.test(this.url)) {
            if (opts.ping === undefined) return reply(this, 0, '');
            return reply(this, 200, opts.ping);
        }
        if (/\/webui\/api\/arm$/.test(this.url)) return reply(this, 200, { ok: true, urls: ['http://tv/webui?key=x'] });
        if (/\/webui\/api\/poll$/.test(this.url)) return reply(this, 200, { ok: true, commands: [] });
        return reply(this, 200, { ok: true });
    };

    var sandbox = {
        XMLHttpRequest: FakeXHR,
        setTimeout: function () { return 0; }, clearTimeout: function () {},
        Math: Math, Date: Date, JSON: JSON, String: String, Number: Number,
        Settings: {
            get: function (k) { return settings[k]; },
            set: function (k, v) { settings[k] = v; }
        },
        I18n: I18n,
        document: { getElementById: function () { return null; } },
        SMB: {
            getBase: function () { return 'http://127.0.0.1:8127'; },
            ensureService: function (cb) { started++; if (cb) cb(opts.startFails ? new Error('no service') : null); }
        },
        module: { exports: {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return { WebUI: sandbox.module.exports, sent: sent, settings: settings,
             starts: function () { return started; } };
}

test('a service of this build answers the handshake and the key is minted', function () {
    var t = load({ ping: { ok: true, features: ['webui'] } });
    var err = 'never called', urls = null;
    t.WebUI.arm(function (e, u) { err = e; urls = u; });
    assert.strictEqual(err, null);
    assert.deepStrictEqual(urls, ['http://tv/webui?key=x']);
    assert.strictEqual(t.settings.webuiEnabled, true);
    assert.ok(/^[0-9]{4}$/.test(t.settings.webuiKey), t.settings.webuiKey);
    assert.ok(t.sent.some(function (r) { return /\/webui\/api\/arm$/.test(r.url); }));
});

test('a service from before the web remote is reported, not armed', function () {
    var t = load({ ping: { ok: true, servers: [] } });   // no features list at all
    var err = 'never called';
    t.WebUI.arm(function (e) { err = e; });
    assert.ok(err && err.message === I18n.t('webui.staleService'), err && err.message);
    assert.ok(!t.sent.some(function (r) { return /\/webui\/api\/arm$/.test(r.url); }));
    assert.strictEqual(t.settings.webuiKey, KEY, 'the stored key is left alone');
});

test('a service that lists other features, but not this one, counts as old', function () {
    var t = load({ ping: { ok: true, features: ['dlna'] } });
    var err = 'never called';
    t.WebUI.arm(function (e) { err = e; });
    assert.strictEqual(err.message, I18n.t('webui.staleService'));
});

test('nothing answers: the service is started, then asked again', function () {
    var t = load({ ping: undefined });
    var err = 'never called';
    t.WebUI.arm(function (e) { err = e; });
    assert.strictEqual(t.starts(), 1, 'the service was started');
    assert.strictEqual(err, null);
    assert.ok(t.sent.some(function (r) { return /\/webui\/api\/arm$/.test(r.url); }),
              'the key goes to the service once it answers');
});

test('when the service will not start, the launcher\'s own error is what is shown', function () {
    var t = load({ ping: undefined, startFails: true });
    var err = 'never called';
    t.WebUI.arm(function (e) { err = e; });
    assert.strictEqual(err.message, 'no service');
});

test('init re-arms the stored key, so the links keep working after a restart', function () {
    var t = load({ ping: { ok: true, features: ['webui'] } });
    t.WebUI.init();
    var arm = t.sent.filter(function (r) { return /\/webui\/api\/arm$/.test(r.url); })[0];
    assert.ok(arm, 'the service was told the key');
    assert.strictEqual(JSON.parse(arm.body).key, KEY);
    assert.strictEqual(t.settings.webuiKey, KEY, 'the stored key is reused, not replaced');
});

test('init replaces a key from before the four-digit code', function () {
    var t = load({ ping: { ok: true, features: ['webui'] }, settings: { webuiKey: 'k'.repeat(24) } });
    t.WebUI.init();
    var arm = t.sent.filter(function (r) { return r.url.indexOf('/webui/api/arm') > 0; })[0];
    assert.ok(arm, 'the old key was not handed over');
    assert.notStrictEqual(JSON.parse(arm.body).key, 'k'.repeat(24));
    assert.ok(/^[0-9]{4}$/.test(t.settings.webuiKey), t.settings.webuiKey);
});

test('init on an older service arms nothing and starts no poll', function () {
    var t = load({ ping: { ok: true } });
    t.WebUI.init();
    assert.deepStrictEqual(t.sent.map(function (r) { return r.url.replace('http://127.0.0.1:8127', ''); }),
                           ['/smb/ping']);
    assert.strictEqual(t.starts(), 0);
});
