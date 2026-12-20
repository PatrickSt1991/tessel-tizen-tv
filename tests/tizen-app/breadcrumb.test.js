/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Issue #226: a trail above a list in place of the raw path. */

var assert = require('assert');
var test   = require('node:test');
var fs     = require('fs');
var path   = require('path');

var APP = path.join(__dirname, '../../tizen-app');
var Breadcrumb = require(path.join(APP, 'js/breadcrumb.js'));
var HTML = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');

test('a Windows share, a USB folder and a WebDAV address all become the same kind of trail', function () {
    assert.strictEqual(Breadcrumb.format('\\\\nas\\Media\\Video\\Films', ''), 'nas › Media › Video › Films');
    assert.strictEqual(Breadcrumb.format('/opt/media/USBDriveA1/Films/Animation', ''), 'USBDriveA1 › Films › Animation');
    assert.strictEqual(Breadcrumb.format('https://cloud.example.com/dav/My%20Films/', ''), 'cloud.example.com › dav › My Films');
    assert.strictEqual(Breadcrumb.format('smb://nas/Media/Video', ''), 'nas › Media › Video');
    assert.strictEqual(Breadcrumb.format('/opt/usr/home/owner/media/Videos', ''), 'Videos');
});

test('mixed slashes and doubled ones are all the same separator', function () {
    assert.deepStrictEqual(Breadcrumb.parts('\\\\nas\\Media/Video//Films\\'), ['nas', 'Media', 'Video', 'Films']);
});

test('the folder the list is of is the title, so it is left off the trail', function () {
    assert.strictEqual(Breadcrumb.format('\\\\nas\\Media\\Video\\Films', 'Films'), 'nas › Media › Video');
    assert.strictEqual(Breadcrumb.format('/opt/media/USBDriveA1', 'USBDriveA1'), '');
    assert.strictEqual(Breadcrumb.format('\\\\nas\\Media\\Films\\Films', 'Films'), 'nas › Media › Films', 'only the last one');
});

test('text that is no path is shown as it is', function () {
    assert.strictEqual(Breadcrumb.format('Connecting…', 'SMB'), 'Connecting…');
    assert.strictEqual(Breadcrumb.format('Pick a server', ''), 'Pick a server');
    assert.strictEqual(Breadcrumb.format('', 'Favorites'), '');
    assert.strictEqual(Breadcrumb.format(null, null), '');
    assert.strictEqual(Breadcrumb.format('/', 'Storage'), '');
});

test('a name with a per cent sign that is no escape does not break a WebDAV trail', function () {
    assert.strictEqual(Breadcrumb.format('https://nas/dav/100%/', ''), 'nas › dav › 100%');
    assert.strictEqual(Breadcrumb.format('\\\\nas\\Media\\50%20off', ''), 'nas › Media › 50%20off', 'a share name is not decoded');
});

test('the list has a place for the trail, keeps the path for the modules, and loads the script before the app', function () {
    var view = HTML.slice(HTML.indexOf('id="view-browse"'), HTML.indexOf('id="view-image"'));
    assert.ok(view.indexOf('id="browse-crumbs"') > 0);
    assert.ok(view.indexOf('id="browse-path"') > 0);
    assert.ok(view.indexOf('id="browse-crumbs"') < view.indexOf('id="browse-title"'), 'the trail is above the title');
    assert.ok(HTML.indexOf('js/breadcrumb.js') > 0 && HTML.indexOf('js/breadcrumb.js') < HTML.indexOf('js/app.js'));
});
