/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* An ext4 drive on an S95B (issue #237): tizen.filesystem lists the drive
 * but listFiles on it never answers.  The background service's Node fs can
 * read it, so the folder is asked of the service when the TV stays quiet
 * or errors, and its files are served by the service. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var vm     = require('vm');
var path   = require('path');
var os     = require('os');

global.FileTypes = require('../../tizen-app/js/filetypes.js');
global.SubMatch  = require('../../tizen-app/js/sub-match.js');
var Browser = require('../../tizen-app/js/browser.js');

var ROOT = '/opt/media/USBDriveA1';
function tvFolder(p, listFiles) { return { fullPath: p, listFiles: listFiles }; }

/* A DriveService whose service answers with `answer` (entries or an Error). */
function stubDrives(answer) {
    var DS = require('../../tizen-app/js/drive-service.js');
    var asked = [], known = {};
    global.DriveService = {
        handles:  DS.handles,
        known:    function (p) { return !!known[DS.dir(p).fullPath.split('/').slice(0, 4).join('/')]; },
        remember: function (p) { known[p.split('/').slice(0, 4).join('/')] = true; },
        dir:      function (p) { var d = DS.dir(p); d.listFiles = function (ok, fail) { global.DriveService.list(p, ok, fail); }; return d; },
        list:     function (p, ok, fail) {
            asked.push(p);
            setTimeout(function () { answer instanceof Error ? fail(answer) : ok(answer); }, 1);
        }
    };
    return asked;
}
function svcEntry(name) { return { name: name, isDirectory: false, fullPath: ROOT + '/' + name, fileSize: 3, viaService: true, toURI: function () { return 'http://127.0.0.1:8127/local/file?path=x'; } }; }

test.afterEach(function () { delete global.DriveService; });

test('the TV stays quiet: the service lists the folder, and onSilent is not called', function (t, done) {
    var asked = stubDrives([svcEntry('film.mkv')]), silent = 0;
    Browser.listDir(tvFolder(ROOT, function () {}), function (err, entries) {
        assert.ifError(err);
        assert.deepStrictEqual(asked, [ROOT]);
        assert.strictEqual(entries[0].name, 'film.mkv');
        assert.strictEqual(entries[0].uri, 'http://127.0.0.1:8127/local/file?path=x');
        setTimeout(function () { assert.strictEqual(silent, 0); done(); }, 40);
    }, { waitMs: 30, serviceAfterMs: 5, onSilent: function () { silent++; } });
});

test('once the service had to answer for a drive, its folders go there straight away', function (t, done) {
    stubDrives([svcEntry('a.mkv')]);
    Browser.listDir(tvFolder(ROOT, function () {}), function (err) {
        assert.ifError(err);
        var tvAsked = 0;
        Browser.listDir(tvFolder(ROOT + '/Films', function () { tvAsked++; }), function (err2, entries) {
            assert.ifError(err2);
            assert.strictEqual(tvAsked, 0, 'the TV is not asked again');
            assert.strictEqual(entries.length, 1);
            done();
        }, { serviceAfterMs: 1000 });
    }, { serviceAfterMs: 5 });
});

test('the TV errors: the service is asked at once', function (t, done) {
    var asked = stubDrives([svcEntry('a.mkv')]);
    Browser.listDir(tvFolder(ROOT, function (ok, fail) { fail(new Error('IOError')); }), function (err, entries) {
        assert.ifError(err);
        assert.strictEqual(asked.length, 1);
        assert.strictEqual(entries.length, 1);
        done();
    }, { serviceAfterMs: 10000 });
});

test('both fail: the TV\'s error is passed on', function (t, done) {
    stubDrives(new Error('service unreachable'));
    Browser.listDir(tvFolder(ROOT, function (ok, fail) { fail(new Error('IOError')); }), function (err) {
        assert.strictEqual(err.message, 'IOError');
        done();
    }, { serviceAfterMs: 10000 });
});

test('the TV answers in time: the service is never asked', function (t, done) {
    var asked = stubDrives([svcEntry('other.mkv')]);
    Browser.listDir(tvFolder(ROOT, function (ok) { ok([{ name: 'a.mkv', isDirectory: false, fullPath: ROOT + '/a.mkv' }]); }),
        function (err, entries) {
            assert.ifError(err);
            assert.strictEqual(entries[0].name, 'a.mkv');
            setTimeout(function () { assert.strictEqual(asked.length, 0); done(); }, 30);
        }, { serviceAfterMs: 10 });
});

test('a folder off the USB drives is never sent to the service', function (t, done) {
    var asked = stubDrives([]);
    Browser.listDir(tvFolder('/opt/usr/home/owner/media/Videos', function (ok, fail) { fail(new Error('IOError')); }),
        function (err) {
            assert.strictEqual(err.message, 'IOError');
            assert.strictEqual(asked.length, 0);
            done();
        }, { serviceAfterMs: 1 });
});

test('a service-backed File: its path, URL and parent', function () {
    var DS = require('../../tizen-app/js/drive-service.js');
    var d = DS.dir('file://' + ROOT + '/Films/');
    assert.strictEqual(d.fullPath, ROOT + '/Films');
    assert.strictEqual(d.isDirectory, true);
    assert.strictEqual(d.parent.fullPath, ROOT);
    assert.strictEqual(d.parent.parent, null, 'nothing above the top of the drive');
    assert.strictEqual(DS.handles('/opt/usr/home/owner/media'), false);
    assert.ok(DS.isFileUrl('http://127.0.0.1:8127/local/file?path=%2Fopt%2Fmedia%2FUSBDriveA1%2Fa.mkv'));
    assert.ok(!DS.isFileUrl('http://127.0.0.1:8127/smb/stream?path=a'));
});

/* ── the service side ── */

var SRC = fs.readFileSync(path.join(__dirname, '../../tizen-app/service/service.js'), 'utf8');
function loadService(mounts, mountTable) {
    var handlers = [];
    var fakeHttp = { createServer: function (fn) {
        handlers.push(fn);
        return { listen: function (p, h, cb) { if (typeof cb === 'function') cb(); }, on: function () {}, close: function () {} };
    } };
    var sandbox = {
        module: { exports: {} },
        Buffer: Buffer, console: { log: function () {} },
        setTimeout: setTimeout, clearTimeout: clearTimeout,
        process: { on: function () {} },
        require: function (name) { return name === 'http' ? fakeHttp : require(name); }
    };
    vm.runInNewContext(SRC, sandbox);
    sandbox.MOUNTS_DIR = mounts;
    if (mountTable) sandbox.MOUNT_TABLE = mountTable;
    return handlers[0];
}
function call(handler, method, url, headers, cb) {
    var out = { code: 0, headers: null, body: '' };
    var req = { method: method, url: url, headers: headers || {}, socket: { remoteAddress: '127.0.0.1' }, on: function () {} };
    var res = {
        writeHead: function (code, h) { out.code = code; out.headers = h; },
        write: function (b) { out.body += String(b); return true; },
        end: function (b) { if (b) out.body += String(b); cb(out); },
        on: function () {}, once: function () {}, emit: function () {}, removeListener: function () {}
    };
    handler(req, res);
}

function makeMounts() {
    var dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-')));
    fs.mkdirSync(path.join(dir, 'USBDriveA1', 'Films'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'USBDriveA1', 'Films', 'a b.mkv'), '0123456789');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'no');
    try { fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, 'USBDriveA1', 'off-drive')); } catch (e) {}
    return dir;
}

test('/local/list lists a folder on a drive, without links off the drive', function (t, done) {
    var m = makeMounts();
    if (m.charAt(0) !== '/') return done();
    var h = loadService(m);
    call(h, 'GET', '/local/list?path=' + encodeURIComponent(m + '/USBDriveA1'), {}, function (r) {
        assert.strictEqual(r.code, 200, r.body);
        var names = JSON.parse(r.body).entries.map(function (e) { return e.name + (e.dir ? '/' : ''); }).sort();
        assert.ok(names.indexOf('Films/') >= 0, names.join());
        assert.ok(names.indexOf('off-drive') < 0, 'a link off the drive is not listed');
        call(h, 'GET', '/local/list?path=' + encodeURIComponent(m + '/USBDriveA1/Films'), {}, function (r2) {
            var e = JSON.parse(r2.body).entries[0];
            assert.deepStrictEqual([e.name, e.dir, e.size], ['a b.mkv', false, 10]);
            done();
        });
    });
});

test('/local/list and /local/file refuse anything but a path on a drive', function (t, done) {
    var m = makeMounts();
    if (m.charAt(0) !== '/') return done();
    var h = loadService(m);
    var bad = ['/etc', m, m + '/USBDriveA1/../secret.txt', m + '/USBDriveA1/./Films'];
    (function next(i) {
        if (i >= bad.length) {
            return call(h, 'GET', '/local/file?path=' + encodeURIComponent(m + '/USBDriveA1/off-drive'), {}, function (r) {
                assert.notStrictEqual(r.code, 200, 'a link off the drive is not followed');
                done();
            });
        }
        call(h, 'GET', '/local/list?path=' + encodeURIComponent(bad[i]), {}, function (r) {
            assert.strictEqual(r.code, 403, bad[i] + ': ' + r.body);
            call(h, 'GET', '/local/file?path=' + encodeURIComponent(bad[i]), {}, function (r2) {
                assert.strictEqual(r2.code, 403, bad[i]);
                next(i + 1);
            });
        });
    })(0);
});

test('/local/file serves a Range', function (t, done) {
    var m = makeMounts();
    if (m.charAt(0) !== '/') return done();
    var h = loadService(m);
    call(h, 'HEAD', '/local/file?path=' + encodeURIComponent(m + '/USBDriveA1/Films/a b.mkv'), { range: 'bytes=2-5' }, function (r) {
        assert.strictEqual(r.code, 206);
        assert.strictEqual(r.headers['Content-Range'], 'bytes 2-5/10');
        assert.strictEqual(r.headers['Content-Length'], '4');
        done();
    });
});

/* ── 1.52.2: the service is started, and asked what the drive is, before
 * the TV is asked for a folder.  On the S95B the folder stayed on
 * "Loading…": the service was only started once listFiles had hung. ── */

/* A fresh DriveService over a fake SMB + XMLHttpRequest.  fsAnswer: what
 * /local/fs says ('ext4', 'vfat', …), or an Error for a service without it. */
function freshDrives(o) {
    var file = require.resolve('../../tizen-app/js/drive-service.js');
    delete require.cache[file];
    var log = { ensure: 0, urls: [] };
    global.SMB = {
        serviceBase: function () { return 'http://127.0.0.1:8127'; },
        ensureService: function (cb) {
            log.ensure++;
            if (o.startMs === Infinity) return;
            setTimeout(function () { cb(o.startErr || null); }, o.startMs || 1);
        }
    };
    global.XMLHttpRequest = function () {
        var x = this;
        x.open = function (m, url) { x.url = url; };
        x.send = function () {
            log.urls.push(x.url.replace(/^http:\/\/[^/]+/, ''));
            setTimeout(function () {
                if (/\/local\/fs\?/.test(x.url)) {
                    if (o.fs instanceof Error) { x.status = 404; x.responseText = 'not found'; }
                    else { x.status = 200; x.responseText = JSON.stringify({ ok: true, fs: o.fs }); }
                } else {
                    x.status = 200;
                    x.responseText = JSON.stringify({ ok: true, entries: [{ name: 'film.mkv', dir: false, size: 3, mtime: 0 }] });
                }
                x.onload();
            }, 1);
        };
    };
    var DS = require(file);
    delete require.cache[file];
    global.DriveService = DS;
    return log;
}
test.afterEach(function () { delete global.SMB; delete global.XMLHttpRequest; });

test('an ext4 drive: the TV is never asked, the service lists it', function (t, done) {
    var log = freshDrives({ fs: 'ext4' }), tvAsked = 0;
    global.DriveService.prepare();
    Browser.listDir(tvFolder(ROOT, function () { tvAsked++; }), function (err, entries) {
        assert.ifError(err);
        assert.strictEqual(tvAsked, 0, 'listFiles is not called on a drive it hangs on');
        assert.strictEqual(entries[0].name, 'film.mkv');
        assert.ok(entries[0].file.viaService);
        assert.deepStrictEqual(log.urls, ['/local/fs?path=' + encodeURIComponent(ROOT), '/local/list?path=' + encodeURIComponent(ROOT)]);
        // A folder further down goes straight to the service, without asking again.
        Browser.listDir(tvFolder(ROOT + '/Films', function () { tvAsked++; }), function (err2) {
            assert.ifError(err2);
            assert.strictEqual(tvAsked, 0);
            assert.strictEqual(log.urls.length, 3);
            done();
        });
    });
});

test('a FAT drive: the TV lists it as before, and is asked what it is only once', function (t, done) {
    var log = freshDrives({ fs: 'vfat' });
    global.DriveService.prepare();
    function tv(ok) { ok([{ name: 'a.mkv', isDirectory: false, fullPath: ROOT + '/a.mkv' }]); }
    Browser.listDir(tvFolder(ROOT, tv), function (err, entries) {
        assert.ifError(err);
        assert.strictEqual(entries[0].name, 'a.mkv');
        assert.ok(!entries[0].file.viaService);
        Browser.listDir(tvFolder(ROOT + '/Films', tv), function (err2) {
            assert.ifError(err2);
            assert.deepStrictEqual(log.urls, ['/local/fs?path=' + encodeURIComponent(ROOT)]);
            done();
        });
    });
});

test('a service that can\'t be started: the TV lists the drive, at once from then on', function (t, done) {
    var log = freshDrives({ startErr: new Error('SMB service did not start') }), calls = 0;
    function tv(ok) { calls++; ok([]); }
    Browser.listDir(tvFolder(ROOT, tv), function (err) {
        assert.ifError(err);
        var sync = false;
        Browser.listDir(tvFolder(ROOT, function (ok) { sync = true; ok([]); }), function () {});
        assert.ok(sync, 'no waiting for a service that is down');
        assert.strictEqual(log.ensure, 1);
        assert.strictEqual(calls, 1);
        done();
    });
});

test('a service from before 1.52.2 has no /local/fs: the TV lists the drive', function (t, done) {
    freshDrives({ fs: new Error('404') });
    var tvAsked = 0;
    Browser.listDir(tvFolder(ROOT, function (ok) { tvAsked++; ok([]); }), function (err) {
        assert.ifError(err);
        assert.strictEqual(tvAsked, 1);
        done();
    });
});

test('opening a folder while the service starts does not start it a second time', function (t, done) {
    var log = freshDrives({ fs: 'ext4', startMs: 20 });
    global.DriveService.prepare();
    Browser.listDir(tvFolder(ROOT, function () { assert.fail('the TV is not asked'); }), function (err) {
        assert.ifError(err);
        assert.strictEqual(log.ensure, 2, 'once to start it, once by the listing after it was up');
        done();
    });
    assert.strictEqual(log.ensure, 1, 'the listing waits for the start already under way');
});

test('/local/fs tells what a drive is from the mount table', function (t, done) {
    var m = makeMounts();
    if (m.charAt(0) !== '/') return done();
    var table = path.join(m, 'mounts');
    fs.writeFileSync(table,
        'rootfs / rootfs rw 0 0\n' +
        '/dev/sda1 ' + m + '/USBDriveA1 ext4 rw,relatime 0 0\n' +
        '/dev/sdb1 ' + (m + '/USB Drive B1').replace(/ /g, '\\040') + ' vfat rw 0 0\n');
    fs.mkdirSync(path.join(m, 'USB Drive B1'));
    var sandboxHandler = loadService(m, table);
    call(sandboxHandler, 'GET', '/local/fs?path=' + encodeURIComponent(m + '/USBDriveA1/Films'), {}, function (r) {
        assert.strictEqual(JSON.parse(r.body).fs, 'ext4', r.body);
        call(sandboxHandler, 'GET', '/local/fs?path=' + encodeURIComponent(m + '/USB Drive B1'), {}, function (r2) {
            assert.strictEqual(JSON.parse(r2.body).fs, 'vfat', r2.body);
            call(sandboxHandler, 'GET', '/local/fs?path=%2Fetc', {}, function (r3) {
                assert.strictEqual(r3.code, 403);
                done();
            });
        });
    });
});
