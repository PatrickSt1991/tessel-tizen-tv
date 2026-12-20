// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

//go:build !linux

package transcode

import "os/exec"

// dieWithParent is Linux/Android only; elsewhere ffmpeg ends with its input.
func dieWithParent(cmd *exec.Cmd) {}
