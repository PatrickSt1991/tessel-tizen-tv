# The web remote

Tessel can hand you a private link that turns any phone, tablet or PC on your
network into a remote. It shows what the TV is playing, and lets you play,
pause, seek, stop, send a link straight to the player, or browse your SMB and
WebDAV shares and play a file from them.

Nothing leaves your network. The page is served by the TV's own service on port
8127, the same one the app uses for its shares.

![The web remote on a phone](screenshots/web-remote.png)

## Turning it on

1. **Settings → Web remote** (in the *Cast* group). It reads **Off**.
2. Press it. It makes a **4-digit code**, turns itself on, and shows the code
   on the row and the address underneath: one with the TV's address on your
   network, one with `127.0.0.1` for a browser on the TV's own machine or for
   testing.
3. Open the first address on your phone and type the four digits. The phone
   remembers them, so you do this once per device.

While it is on, the button reads **On**. Press it again to turn it off: the
service stops answering the page and the code is dropped, so anything you
paired earlier stops working.

**New code for the remote** makes a different one. Every phone paired with the
old code is out. Use it if the code leaked, or if you just want a fresh one.

Four digits is short enough to type with a TV remote, so the service counts
wrong codes: twenty in a row and it stops answering for half a minute. That is
what makes a short code safe enough on a home network.

## What the page can do

| | |
|---|---|
| Play / Pause, Stop, Home | the same commands the remote's buttons send |
| − 10s, + 30s | seek, in both directions |
| Send a link | paste an HTTP / HLS / DASH / RTSP / RTMP address; it opens in the player, like *Open URL* on the TV |
| Browse files | the SMB shares and WebDAV servers the TV is connected to; pick a folder, pick a file, it plays |

The progress bar and the title come from the TV: the app polls the service while
the setting is on and reports what its player is doing, about once a second.

It cannot change the volume, and it cannot browse USB or DLNA: those are read on
the TV itself, and only SMB and WebDAV have a service the page can talk to.

## Why a link and not a password

The TV's service answers only the TV itself by default. The web remote is the
one door opened to the rest of the LAN, and the 4-digit code is what stands in
front of it: needed on every request the page makes, compared in constant time,
and after twenty wrong ones the service stops answering for half a minute.
Without it the service answers `403 Forbidden`, exactly as it does for any other
LAN request.

The page itself opens without the code — it has to, it is the form that asks for
it — but it carries nothing: no title, no share names, no player state. All of
that is behind the code.

So treat the code like a password. Anyone on your network who has it can drive
the TV and read the file lists of your shares. Turn the feature off when you are
not using it, or make a new code.

The code lives in the app's settings on the TV, so it survives a restart of the
app; the address and the code shown under the button are rebuilt from it each
time you open Settings.

## After an update

Updating the app does not replace the background service the TV already has
running: on Tizen that process keeps its port until the TV restarts, and it
still has the routes of the version before. The web remote is one of them, so
the page would answer 404 for no visible reason. The app now asks the service
what it can do (the `features` list on `/smb/ping`) before it mints a key, and
says **"The TV is still running the background service of the previous
version"** instead of pretending to work.

Close the app fully and open it again; if the message stays, restart the TV
once. Everything after that is the new service.

## If it does not work

- **"The TV is still running the background service of the previous version"**:
  see *After an update* above.
- **`403 Forbidden` in the browser**: the link lost its key (a chat app that
  stripped everything after `&`, or the feature was turned off and on again).
  Copy the link from Settings again.
- **The page loads but the TV reads "idle"**: the app is closed, or its service
  was restarted and the key is not armed. Open Settings once, or press *New
  link*.
- **The share list is empty**: the TV is not connected to the share. Connect to
  it on the TV first (*Servers*); the page only browses what the app already has
  open.
- **Nothing at all on the link with the LAN address, but `127.0.0.1` works**:
  the address came from the TV's network interface and the phone is on another
  network (a guest Wi-Fi, or the TV is on Ethernet and the phone on a separated
  VLAN). Put both on the same network.
