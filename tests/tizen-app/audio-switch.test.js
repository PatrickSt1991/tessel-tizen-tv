/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE. */
'use strict';

/* Switching the audio track on AVPlay (issue #196).  Older TVs go on
 * playing the old track's buffered sound, so the switch is followed by a
 * seek; a seek lands on the keyframe before its target, which the viewer
 * sees as a step back of a second or two.  Picking the track that is
 * already playing has nothing to switch, so it does nothing. */

var assert = require('assert');
var test   = require('node:test');

global.document = {
    getElementById: function () { return null; },
    createElement:  function () { return {}; }
};
global.AssStyle = require('../../tizen-app/js/ass-style.js');
var Player = require('../../tizen-app/js/player.js');

test('the track that is already playing is not switched to', function () {
    assert.equal(Player.audioSwitchNeeded(1, 1), false);
    assert.equal(Player.audioSwitchNeeded(0, 0), false);
});

test('another track is switched to', function () {
    assert.equal(Player.audioSwitchNeeded(0, 1), true);
    assert.equal(Player.audioSwitchNeeded(2, 0), true);
});

test('an unknown current track is switched away from', function () {
    assert.equal(Player.audioSwitchNeeded(-1, 0), true);
});
