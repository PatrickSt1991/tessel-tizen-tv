/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* A service from the build before (issue #226): after an update the TV kept the
 * old service running, and the new page talked to old code without a sign of
 * it.  The service now says which build it is; the page asks before it
 * launches, and asks a service of another build to go. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var os     = require('os');
var vm     = require('vm');
var path   = require('path');
var cp     = require('child_process');
var I18n   = require('./helpers/i18n.js');

var ROOT    = path.join(__dirname, '../..');
var SMB_SRC = fs.readFileSync(path.join(ROOT, 'tizen-app/js/smb.js'), 'utf8');
var CONFIG_VERSION = /<widget[^>]*\sversion="([0-9.]+)"/.exec(
    fs.readFileSync(path.join(ROOT, 'tizen-app/config.xml'), 'utf8'))[1];

/* service: { version, quits } is what answers on the port now (null: nothing).
 * quits: the service knows /smb/quit.  A launch brings up this page's build. */
function setup(service, opts) {
    opts = opts || {};
    var env = { calls: [], service: service };

    function FakeXHR() {}
    FakeXHR.prototype.open = function (m, url) { this.method = m; this.url = url; };
    FakeXHR.prototype.setRequestHeader = function () {};
    FakeXHR.prototype.send = function () {
        var self = this, u = this.url;
        setTimeout(function () {
            if (/\/smb\/ping$/.test(u)) {
                env.calls.push('ping');
                if (!env.service) return self.onerror && self.onerror(new Error('refused'));
                var r = { ok: true, servers: [], dav: [] };
                if (env.service.version) r.version = env.service.version;
                self.responseText = JSON.stringify(r);
                return self.onload();
            }
            if (/\/smb\/quit$/.test(u) && env.service) {
                env.calls.push('quit');
                if (env.service.quits) { env.service = null; self.responseText = '{"ok":true}'; }
                else self.responseText = 'Not Found';
                return self.onload();
            }
            self.responseText = 'Not Found';
            self.onload();
        }, 1);
    };
    function launched() { env.calls.push('launch'); env.service = { version: opts.pageVersion || '1.52.0', quits: true }; }

    var sandbox = {
        module: { exports: {} },
        Debug: { send: function () {} },
        I18n: I18n,
        FileTypes: require('../../tizen-app/js/filetypes.js'),
        UI: { toast: function () {}, focusOn: function () {} },
        Settings: { get: function () { return false; } },
        localStorage: { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} },
        document: { readyState: 'complete', addEventListener: function () {}, getElementById: function () { return null; } },
        window: {},
        Promise: Promise,
        XMLHttpRequest: FakeXHR,
        tizen: {
            application: {
                getCurrentApplication: function () { return { appInfo: { id: 'madebypatk.vlcweb' } }; },
                getAppInfo: function () { return { version: opts.pageVersion || '1.52.0' }; },
                launch: function (id, ok) { launched(); if (ok) ok(); },
                launchAppControl: function (ctrl, id, ok) { launched(); if (ok) ok(); }
            },
            ApplicationControl: function (op) { this.operation = op; },
            systeminfo: { getPropertyValue: function () {}, getCapability: function () { return '6.0'; } }
        },
        setTimeout: setTimeout,
        clearTimeout: clearTimeout
    };
    vm.createContext(sandbox);
    vm.runInContext(SMB_SRC, sandbox);
    env.SMB = sandbox.module.exports;
    return env;
}

function only(calls, what) { return calls.filter(function (c) { return c === what; }).length; }

test('isStale: another build, or one from before 1.52, is stale', function () {
    var SMB = setup(null).SMB;
    assert.strictEqual(SMB.isStale('1.52.0', '1.52.0'), false);
    assert.strictEqual(SMB.isStale('1.51.0', '1.52.0'), true);
    assert.strictEqual(SMB.isStale(undefined, '1.52.0'), true, 'no version: before 1.52');
    assert.strictEqual(SMB.isStale('__TESSEL_VERSION__', '1.52.0'), false, 'an unbundled service');
    assert.strictEqual(SMB.isStale('1.51.0', ''), false, 'the page does not know its own version');
});

test('a service of this build that answers is used, not launched again', function (t, done) {
    var env = setup({ version: '1.52.0', quits: true });
    env.SMB.ensureService(function (err) {
        assert.ifError(err);
        assert.strictEqual(only(env.calls, 'launch'), 0);
        assert.strictEqual(only(env.calls, 'quit'), 0);
        done();
    });
});

test('nothing answers: the service is launched', function (t, done) {
    var env = setup(null);
    env.SMB.ensureService(function (err) {
        assert.ifError(err);
        assert.strictEqual(only(env.calls, 'launch'), 1);
        done();
    });
});

test('a service of the build before is asked to quit, then this build is launched', function (t, done) {
    var env = setup({ version: '1.52.0', quits: true }, { pageVersion: '1.53.0' });
    env.SMB.ensureService(function (err) {
        assert.ifError(err);
        var q = env.calls.indexOf('quit'), l = env.calls.indexOf('launch');
        assert.ok(q >= 0 && l > q, 'quit, then launch: ' + env.calls.join(' '));
        assert.strictEqual(env.service.version, '1.53.0');
        done();
    });
});

test('a service from before 1.52 cannot be told: it is used as it is, without a wait', function (t, done) {
    var env = setup({ quits: false });
    var began = Date.now();
    env.SMB.ensureService(function (err) {
        assert.ifError(err);
        assert.strictEqual(only(env.calls, 'quit'), 1, 'it was asked');
        assert.ok(Date.now() - began < 2000, 'no ten-second wait for a service that will not go');
        done();
    });
});

test('the check runs once a session: no loop of restarts', function (t, done) {
    var env = setup({ quits: false });
    env.SMB.ensureService(function () {
        env.calls.length = 0;
        env.SMB.ensureService(function (err) {
            assert.ifError(err);
            assert.strictEqual(only(env.calls, 'quit'), 0);
            assert.strictEqual(only(env.calls, 'launch'), 0);
            done();
        });
    });
});

test('the bundle carries the version of config.xml, and /smb/quit', function () {
    var out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tessel-bundle-')), 'service.js');
    cp.execFileSync(process.execPath, [path.join(ROOT, 'scripts/bundle-service.js'), out], { stdio: 'ignore' });
    var src = fs.readFileSync(out, 'utf8');
    assert.ok(src.indexOf("var SERVICE_VERSION = '" + CONFIG_VERSION + "';") >= 0, 'version written in');
    assert.strictEqual(src.indexOf('__TESSEL_VERSION__'), -1, 'no placeholder left');
    assert.ok(src.indexOf("'/smb/quit'") >= 0);
});
