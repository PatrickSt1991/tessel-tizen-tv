// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.

// Package pair implements the TV handshake. It reuses the app's existing
// pairing-code transport (see the TV app's url-drop.js): the TV mints a long
// code and shows it; here we publish this server's LAN URL + token to the
// derived topic so the TV can discover and save it.
//
// The announcement goes to two places. Tessel's own relay (send-relay/ in the
// repository) is where a TV from 1.58.1 looks first. ntfy.sh is where every TV
// before that looks, and was the only place until ntfy.sh said, in December
// 2026, that more of its anonymous use may be closed off. One of the two taking
// it is enough for a pairing.
//
// A SEPARATE topic suffix ("-srv") is used so a server announcement never
// collides with the "Get URL from device" play feature, which polls the bare
// "vlctv-<code>" topic.
package pair

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// Variables so the tests can point them at a server of their own.
var (
	relayBase = "https://tessel-send.patrick-stel.workers.dev"
	ntfyBase  = "https://ntfy.sh"
)

// Announce is the JSON the TV receives and stores.
type Announce struct {
	Type  string `json:"type"`  // always "vlc-tv-transcode-server"
	URL   string `json:"url"`   // e.g. "http://192.168.1.50:8200"
	Token string `json:"token"` // sent back on /play
	Name  string `json:"name"`  // friendly box name
}

// topicFor maps a TV pairing code to the server-announce topic.
func topicFor(code string) string { return "vlctv-" + code + "-srv" }

// Publish posts this server's details to the TV's pairing topic.
func Publish(ctx context.Context, code, serverURL, token string) error {
	code = strings.TrimSpace(code)
	if code == "" {
		return fmt.Errorf("empty pairing code")
	}
	ann := Announce{Type: "vlc-tv-transcode-server", URL: serverURL, Token: token, Name: Hostname()}
	body, _ := json.Marshal(ann)

	// Both at once: neither waits for the other, and a TV of either age finds it.
	type result struct {
		where string
		err   error
	}
	results := make(chan result, 2)
	go func() { results <- result{"the relay", post(ctx, relayBase, code, body)} }()
	go func() { results <- result{"ntfy.sh", post(ctx, ntfyBase, code, body)} }()
	var failed []string
	for i := 0; i < 2; i++ {
		r := <-results
		if r.err != nil {
			failed = append(failed, r.where+": "+r.err.Error())
		}
	}
	if len(failed) == 2 {
		return fmt.Errorf("could not publish the pairing (%s)", strings.Join(failed, "; "))
	}
	return nil
}

// post sends the announcement to one of the two places.
func post(ctx context.Context, base, code string, body []byte) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/"+topicFor(code), bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	// ntfy keeps the last message cached so the TV can pull it on demand later.
	req.Header.Set("Cache", "yes")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("answered %s", resp.Status)
	}
	return nil
}

// LocalURL guesses this box's LAN URL by checking which source address the OS
// would use to reach the internet — that's the interface the TV reaches us on.
func LocalURL(port int) string {
	ip := outboundIP()
	if ip == "" {
		ip = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s:%d", ip, port)
}

func outboundIP() string {
	// No packets are actually sent for a UDP "connect"; it just resolves the
	// route and picks the local source address.
	c, err := net.Dial("udp", "8.8.8.8:80")
	if err != nil {
		return ""
	}
	defer c.Close()
	if a, ok := c.LocalAddr().(*net.UDPAddr); ok {
		return a.IP.String()
	}
	return ""
}

// Hostname is the friendly name shown next to this box — in the pairing
// announcement, and in the list a scanning TV puts on screen.
//
// TESSEL_NAME overrides it. The Android app sets it to the phone's model,
// because os.Hostname() there just says "localhost".
func Hostname() string {
	if n := strings.TrimSpace(os.Getenv("TESSEL_NAME")); n != "" {
		return n
	}
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "Tessel transcode server"
	}
	return h
}
