// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

package smb

import (
	"errors"
	"fmt"
	"net"
	"reflect"
	"testing"

	"github.com/PatrickSt1991/tessel-tizen-tv/transcode-server/internal/config"
)

func TestVisibleSharesDropsHiddenAndSorts(t *testing.T) {
	got := visibleShares([]string{"media", "IPC$", "Films", "ADMIN$", "", "print$", "Backup"})
	want := []string{"Backup", "Films", "media"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("visibleShares = %v, want %v", got, want)
	}
}

// "The server does not list its shares" is only said of a server that took
// the sign-in. One that cannot be signed in to keeps its own error, so the
// setup page still says what is wrong with the host or the password.
func TestListSharesKeepsASignInFailureApartFromNoShareList(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skip("no loopback listener: ", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, aerr := ln.Accept()
			if aerr != nil {
				return
			}
			c.Close() // hangs up before any SMB is spoken
		}
	}()
	_, lerr := ListShares(&config.SMB{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port})
	if lerr == nil {
		t.Fatal("ListShares on a server that hangs up should fail")
	}
	if errors.Is(lerr, ErrNoShareList) {
		t.Fatalf("a failed sign-in was reported as a server that lists nothing: %v", lerr)
	}
}

func TestErrNoShareListCarriesTheServersOwnWords(t *testing.T) {
	err := fmt.Errorf("%w: %v", ErrNoShareList, errors.New("open srvsvc: disconnected"))
	if !errors.Is(err, ErrNoShareList) || err.Error() != "list shares: open srvsvc: disconnected" {
		t.Fatalf("got %q", err)
	}
}
