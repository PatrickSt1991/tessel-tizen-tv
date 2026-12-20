// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package smb

import (
	"reflect"
	"testing"
)

func TestVisibleSharesDropsHiddenAndSorts(t *testing.T) {
	got := visibleShares([]string{"media", "IPC$", "Films", "ADMIN$", "", "print$", "Backup"})
	want := []string{"Backup", "Films", "media"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("visibleShares = %v, want %v", got, want)
	}
}
