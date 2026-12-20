# Send URLs to the TV from another device

Typing stream URLs on a TV remote is miserable. This feature lets you paste a
URL from your **phone, tablet or laptop** and pull it onto the TV with one
button, with no account and no app on the device.

## How it works

A `.wgt` in the retail WebView can't listen on a socket, so the TV can never be
a server. Instead the TV is a *client*: the device page sends the URL to a
small relay, which keeps the last one per pairing code, and when you press
**📲 Get URL from device** on the TV, it does a single GET there and plays it.

```
 device page (GitHub Pages)  ──POST──▶  send relay  ◀──GET──  Tessel
                                            │
                                            └──POST──▶  ntfy.sh/vlctv-<code>  ◀──GET──  older versions
```

The relay is a Cloudflare Worker, `send-relay/worker.js`. It keeps one address
per code for twelve hours and nothing else, and it only takes an address from
the device page.

Until December 2026 there was no relay: the page posted to a public topic on
[ntfy.sh](https://ntfy.sh) and the TV read it there. ntfy.sh then began to
refuse what a web page on another site posts to it (`403 blocked`, issue
#256). Tessel up to 1.57 and Tessel Lite 1.1.0 only know ntfy.sh, so the relay
passes every address on to it as well, server to server. That copy does not
always arrive (see "Host the relay"), which is the reason to update. Newer
versions ask the relay first and ntfy.sh second, so an address sent to ntfy.sh
by hand still plays:

`curl -d "https://example.com/video.mp4" https://ntfy.sh/vlctv-<code>`

Pairing: each TV mints a long random code once. It's shown in **Settings →
Cast from another device**, together with a QR code. Scan the QR (or enter the
code once — the browser remembers it) and you're paired. The topic is
`vlctv-<code>`.

## Pairing a transcode server by code

The same relay carries the one message that pairs a
[transcode server](../transcode-server/README.md) by code: the server says
where on the home network it is (`POST /vlctv-<code>-srv`), and the TV with
that code reads it. The relay takes that only from a program, never from a web
page, and only if the address is one on a home network. The server tells
ntfy.sh as well, and the TV asks there second, so a server and a TV of
different ages still find each other.

## Host the device page

The page is `docs/index.html` (plus `icon.png`). Serve it over **HTTPS** at the
URL set in `PHONE_PAGE` in `js/url-drop.js` — currently:

`https://tessel.madebypatrick.nl/`

(Before 1.7.0 it was `vlc-tizen.madebypatrick.nl`. That name still redirects
to the new one, so the QR code on TVs running an older version keeps working.)

HTTPS is required: the page POSTs to the relay over HTTPS, so a plain-HTTP page is
blocked by the browser as mixed content and sending fails silently. Any static
host works — your own domain, or GitHub Pages (optionally with a custom domain
via a `CNAME` file in `docs/`).

## Host the relay

```
cd send-relay
npx wrangler login      # once
npx wrangler deploy
```

That prints the Worker's address (`https://tessel-send.<account>.workers.dev`).
It goes in three places: `RELAY` in `docs/index.html`, `RELAY_BASE` in
`tizen-app/js/url-drop.js` (and the `SERVICES` list in `js/network-access.js`),
and `DROP_RELAY` in `tizen-lite/js/core.js`. The Worker only takes an address
from the pages listed in `ORIGINS` at the top of `worker.js`: add yours there
if you host the device page under another name. The free Workers plan is far
more than this needs.

After that first time the Worker is deployed by GitHub: a merge to main that
changes `send-relay/` runs `.github/workflows/deploy-send-relay.yml`, which
tests the relay, deploys it and checks that the deployed one answers. It needs
two repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN`: in the Cloudflare dashboard, My Profile → API Tokens
  → Create Token → the "Edit Cloudflare Workers" template.
- `CLOUDFLARE_ACCOUNT_ID`: shown on the Workers overview page, and by
  `npx wrangler whoami`.

The copy to ntfy.sh, for the older versions: ntfy.sh counts requests per
address it is called from, and a Worker calls from addresses it shares with
every other Worker, some of which are over ntfy's limit at any moment. The
relay tries up to four times, which got 18 of 20 through when measured. To
take the shared address out of it, make a free account on ntfy.sh, create an
access token there and give it to the Worker:
`npx wrangler secret put NTFY_TOKEN`. The requests then count against that
account.

## Use it

1. On the TV: **Settings → Cast from another device** — scan the QR with any
   device, or note the code.
2. On the device: paste a URL, **Send to TV**.
3. On the TV: **Open Network Stream → 📲 Get URL from device** — it fills the
   field and plays.

The QR encodes the page URL with the code in the hash
(`…/tessel-tizen-tv/#<code>`), so scanning opens the page already paired. The QR
is generated **on the TV, offline** (bundled `js/qrcode.js`, MIT) — the pairing
code is never sent to a third-party QR service.

## Privacy

Whoever knows the code can read the address waiting for it, on the relay and
on ntfy.sh alike, which is why the code is long and random. Fine for public
stream URLs. Don't push anything secret through it.

## Own the pipe instead (optional)

ntfy self-hosts as a single binary, **or** flip to the built-in n8n adapter in
`js/url-drop.js`:

1. Set `N8N_FETCH_URL` to an n8n webhook that returns `{"url":"…"}` for the
   latest drop (keyed by the `code` query param the TV appends).
2. Change `var adapter = ntfyAdapter;` to `var adapter = n8nAdapter;`.
3. Point the device page's POST at your n8n "store" webhook instead of the relay.

Trade-off: every user then depends on your n8n instance, so for the public OSS
build ntfy is the better default.
