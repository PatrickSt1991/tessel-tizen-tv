/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
/* Where Back goes from a local folder (issue #183): out of a pinned folder
 * to Favorites, from the top of a drive to the list of drives. */
'use strict';

var assert = require('assert');
var test   = require('node:test');
var Browser = require('../../tizen-app/js/browser.js');

var ROOT = '/opt/media/USBDriveA1';

test('the top of a drive goes to the list of drives, not to /opt/media', function () {
    // As resolve() names it, and as File.parent of a folder below it does.
    assert.strictEqual(Browser.upTarget(ROOT, ROOT, null), 'roots');
    assert.strictEqual(Browser.upTarget(ROOT + '/', ROOT, null), 'roots');
    assert.strictEqual(Browser.upTarget(ROOT, ROOT + '/', null), 'roots');
});

test('a folder below the top goes one folder up', function () {
    assert.strictEqual(Browser.upTarget(ROOT + '/Series', ROOT, null), 'parent');
    assert.strictEqual(Browser.upTarget(ROOT + '/Series/', ROOT, null), 'parent');
    // A drive whose name starts with this one's is another drive.
    assert.strictEqual(Browser.upTarget(ROOT + '0', ROOT, null), 'parent');
});

test('the pinned folder goes to Favorites, the folders inside it go up', function () {
    var pinned = ROOT + '/Series/Bleach';
    assert.strictEqual(Browser.upTarget(pinned, ROOT, pinned), 'favorites');
    assert.strictEqual(Browser.upTarget(pinned + '/', ROOT, pinned), 'favorites');
    assert.strictEqual(Browser.upTarget(pinned + '/Season 1/', ROOT, pinned), 'parent');
    // Without a virtual root on record (an older pin) it still does.
    assert.strictEqual(Browser.upTarget(pinned, null, pinned), 'favorites');
});

test('virtual-root paths, as some firmware reports them', function () {
    assert.strictEqual(Browser.upTarget('removable_sda1/', 'removable_sda1', null), 'roots');
    assert.strictEqual(Browser.upTarget('images', 'images', null), 'roots');
    assert.strictEqual(Browser.upTarget('removable_sda1/Shows', 'removable_sda1', 'removable_sda1/Shows'), 'favorites');
});

test('nothing known: one folder up, as before', function () {
    assert.strictEqual(Browser.upTarget('', '', ''), 'parent');
    assert.strictEqual(Browser.upTarget(undefined, null, null), 'parent');
    assert.strictEqual(Browser.upTarget(ROOT + '/Series', null, null), 'parent');
});

/* Back twice from two folders down (issue #200): the folders come off the
 * trail of what was opened, not off File.parent. */
function dir(path) { return { fullPath: path }; }

test('parentPath: one folder up, with or without a trailing slash', function () {
    assert.strictEqual(Browser.parentPath(ROOT + '/Series/Bleach'), ROOT + '/Series');
    assert.strictEqual(Browser.parentPath(ROOT + '/Series/'), ROOT);
    assert.strictEqual(Browser.parentPath('removable_sda1/Shows'), 'removable_sda1');
    assert.strictEqual(Browser.parentPath('removable_sda1'), '');
    assert.strictEqual(Browser.parentPath(''), '');
    assert.strictEqual(Browser.parentPath(undefined), '');
});

test('Back twice from two folders down ends at the top of the drive', function () {
    var top = dir(ROOT), series = dir(ROOT + '/Series');
    var trail = [top, series];                       // opened Series, then Bleach
    assert.strictEqual(Browser.upTrail(trail, ROOT + '/Series/Bleach'), series);
    // Listed again from File.parent, the folder's path ends in a slash.
    assert.strictEqual(Browser.upTrail(trail, ROOT + '/Series/'), top);
    assert.deepStrictEqual(trail, []);
    assert.strictEqual(Browser.upTarget(top.fullPath, ROOT, null), 'roots', 'and from there to the drives');
});

test('a trail that does not lead to this folder is dropped', function () {
    var trail = [dir(ROOT), dir(ROOT + '/Series')];
    assert.strictEqual(Browser.upTrail(trail, ROOT + '/Music/Albums'), null);
    assert.deepStrictEqual(trail, [], 'none of it is used for a later Back either');
    assert.strictEqual(Browser.upTrail([], ROOT + '/Series'), null);
    assert.strictEqual(Browser.upTrail([dir(ROOT)], ''), null);
});
