# TV Remote for Samsung Smart TVs

A remote control for your Samsung TV (Tizen, 2016 or newer) that runs in any browser: on this
Mac, or on your phone as a home-screen app.

## Where it runs: daffy

The remote runs on **daffy** (192.168.178.12, FreeBSD) in `/home/ben/TV_remote` and starts
automatically when daffy boots (an `@reboot` line in `crontab -l`).

- Remote page: <http://192.168.178.12:3000>
- Control it on daffy: `~/TV_remote/tvremote.sh start | stop | restart | status`
- Log: `~/TV_remote/remote.log`

To copy changes from this Mac to daffy and restart:

```sh
rsync -a --exclude .git --exclude .DS_Store --exclude tv-config.json --exclude remote.log \
  ~/Documents/20261206_TV_remote/ ben@192.168.178.12:TV_remote/
ssh ben@192.168.178.12 TV_remote/tvremote.sh restart
```

## Start it by hand (any computer)

```sh
cd ~/Documents/20261206_TV_remote
npm install   # only the first time
npm start
```

The terminal shows two addresses:

- **On this Mac:** <http://localhost:3000>
- **On your phone:** `http://<your Mac's IP>:3000` (the phone must be on the same Wi-Fi)

The TV is found automatically. To set it by hand, use `TV_IP=192.168.178.30 npm start`.

### First connection

The first time the app connects, the TV asks whether to allow **"Mac Remote"**. Choose
**Allow**. The app saves the TV's access token in `tv-config.json`, and the TV won't ask again.
If you missed the prompt, tap **Try again** in the app.

### Install on your phone

- **iPhone:** open the address in Safari, then tap Share › *Add to Home Screen*.
- **Android:** open it in Chrome, then tap ⋮ › *Add to Home screen* (or *Install app*).

## Switching the TV on

The power button turns the TV off. Turning it **on** uses Wake-on-LAN, which you must enable once
on the TV: **Settings › General › Network › Expert Settings › Power On with Mobile**.

## Keyboard shortcuts (on the Mac)

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| Arrows | Navigate | `+` / `-` | Volume |
| Enter | OK | `M` | Mute |
| Esc / Backspace | Back | PgUp / PgDn | Channel |
| `H` | Home | `0`–`9` | Numbers |
| `S` | Source | Space | Play / pause |

## Troubleshooting

- **"Access denied on the TV"**: open **Settings › General › External Device Manager ›
  Device Connection Manager › Device List** on the TV, allow *Mac Remote* (or delete it), then
  tap **Try again**.
- **The TV is not found / its address changed**: delete the `"ip"` line from `tv-config.json`
  and restart. To stop the address from changing, give the TV a fixed address in the FRITZ!Box:
  *Heimnetz › Netzwerk ›* edit the TV › *Diesem Netzwerkgerät immer die gleiche IPv4-Adresse
  zuweisen*.
- **The phone can't open the page**: check that it is on the same Wi-Fi as the Mac. If macOS
  asks whether `node` may accept incoming connections, allow it.

The remote only works while `npm start` is running on the Mac.

## Files

| File | Purpose |
| --- | --- |
| `server.js` | Finds the TV, keeps the connection to it, and serves the page |
| `public/index.html` | The remote control page |
| `tv-config.json` | The TV's address and access token (created automatically; keep it private) |
| `remote.log` | What the server did, for troubleshooting |
| `tvremote.sh` | Starts and stops the server in the background on daffy |
