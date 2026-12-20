# Send URLs to the TV from another device

Typing stream URLs on a TV remote is miserable. This feature lets you paste a
URL from your **phone, tablet or laptop** and pull it onto the TV with one
button, with no account and no app on the device.

## How it works

A `.wgt` in the retail WebView can't listen on a socket, so the TV can never be
a server. Instead the TV is a *client*: the device page sends the URL to a free
public pub/sub topic on [ntfy.sh](https://ntfy.sh) (no account, no signup), and
when you press **📲 Get URL from device** on the TV, it does a single GET of
that topic and plays the most recent URL.

```
 device page (GitHub Pages)  ──POST──▶  send relay  ──POST──▶  ntfy.sh/vlctv-<code>  ◀──GET──  Tessel
```

The relay in the middle is there because ntfy.sh refuses what a web page on
another site posts to it (`403 blocked`, since December 2026, issue #256). It
is a Cloudflare Worker of some sixty lines, `send-relay/worker.js`: it takes a
pairing topic and one address from the device page and hands them to ntfy.sh,
server to server. It stores nothing. The TV reads from ntfy.sh directly, so
every installed version of the app works with it.

Pairing: each TV mints a long random code once. It's shown in **Settings →
Cast from another device**, together with a QR code. Scan the QR (or enter the
code once — the browser remembers it) and you're paired. The topic is
`vlctv-<code>`.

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
Put it in `RELAY` in `docs/index.html`.

ntfy.sh counts requests per address it is called from, and a Worker calls from
addresses it shares with every other Worker, some of which are over ntfy's
limit at any moment. The relay tries a send up to four times, which got 18 of
20 through when measured; the page asks to try again for the rest. To take the
shared address out of it, make a free account on ntfy.sh, create an access
token there and give it to the Worker: `npx wrangler secret put NTFY_TOKEN`.
The requests then count against that account. The Worker only answers the pages
listed in `ORIGINS` at the top of `worker.js`: add yours there if you host the
device page under another name. The free Workers plan is far more than this
needs.

Without the page, an address can still be sent by hand:
`curl -d "https://example.com/video.mp4" https://ntfy.sh/vlctv-<code>`.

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

A public ntfy topic is readable by anyone who knows the code, which is why the
code is long and random. Fine for public stream URLs — don't push anything
secret through it.

## Own the pipe instead (optional)

ntfy self-hosts as a single binary, **or** flip to the built-in n8n adapter in
`js/url-drop.js`:

1. Set `N8N_FETCH_URL` to an n8n webhook that returns `{"url":"…"}` for the
   latest drop (keyed by the `code` query param the TV appends).
2. Change `var adapter = ntfyAdapter;` to `var adapter = n8nAdapter;`.
3. Point the device page's POST at your n8n "store" webhook instead of the relay.

Trade-off: every user then depends on your n8n instance, so for the public OSS
build ntfy is the better default.
