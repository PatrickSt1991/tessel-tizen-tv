# Reading the app's log

Every debug line the app writes goes to the browser console, tagged `[vlctv]`,
and needs nothing switched on first. To see it live:

1. In Apps2Samsung, open **Installed apps → Tessel → Debug**. This starts the
   app in debug mode and opens `chrome://inspect` for you.
2. Click **inspect** on the Tessel entry. A DevTools window opens; type `vlctv`
   in the console's filter box to hide the TV's own noise.
3. Reproduce the problem. Warnings and errors show in red, and the Errors
   filter picks them out.

The SMB code logs under the `[SMB]` tag: what was saved (server, port, share,
user, password length), why the share browser sent you back to Settings, the
service launch, and the connection itself. Lines starting `svc` come from the
background service that speaks SMB2, or SMB1 to a server that has nothing
newer (its `NEGOTIATE` / `SESSION_SETUP` / `TREE_CONNECT` trail and socket
errors; `SMB1_TRY` marks the switch, and SMB1 lines start `SMB1_`); the service runs as a separate process
and does not show up in `chrome://inspect`, so the app pulls its log and
forwards it after each connection step.

If you'd rather capture a session without DevTools attached, **Settings → Debug
logging** POSTs the same lines to an HTTP listener on your PC. It ships off.

To save a log for later instead, plug in a USB stick and use **Settings → Debug
logging → Save debug log to USB**. It writes the last 2000 lines of this session
to `tessel-log-<date>-<time>.txt` at the top of the stick, with the app version
and TV model at the head, so a problem can be reported after the fact with no
listener running.

## When the app closes by itself

A log held in memory goes when the app does, so the newest 600 lines are also
kept on the TV as they are written. If a session ends without the app being
closed or put in the background, its log is still there at the next start:
**Settings → Debug logging → Save the log of the session that closed
unexpectedly** writes it to `tessel-log-<date>-<time>-crash.txt`, named after
when that session started. The row only shows when there is such a log. The
last three sessions that ended that way are kept and go into the one file,
oldest first, so a second crash does not take the place of the first.

The lines are kept in files in the app's own folder, one line added at a
time. Not in localStorage: the TV's browser engine writes that to disk five
seconds after the first change and then at most once a minute, and an app the
TV ends loses the rest. The first line of a log says where it was kept
(`log kept in file`); `localStorage` there means the folder could not be
written, and the last minute before a crash may be missing.

The same goes for everything else the app remembers (settings, servers,
favourites, what was watched): `js/durable-store.js` keeps each entry as a
file as well and puts back what localStorage lost. The first line of a log
says so too: `storage also kept in files`, with the number of entries put
back when there were any, or `storage in localStorage only` and why.
