# Desktop and phone apps

[简体中文](apps.md) · English

Both apps use the same service and the same inbox: delegate on your computer, decide on your phone, and accept back on your computer.

## Desktop app

| System | Installer | Notes |
|---|---|---|
| macOS 14 or newer (Apple silicon and Intel) | `.dmg` | It opens on macOS 13 too, but the system can't keep each server's sign-in there, so you sign in again after every quit |
| Windows 10 / 11 | `.exe` | Windows 10 needs the [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) first; Windows 11 includes it. The local TNA runs in WSL: coding agents and the policy hook both need a POSIX environment. You can install it without WSL too, to connect to a TNA running elsewhere |
| Linux | `.AppImage`, `.deb` | Needs GTK 4.14 and WebKitGTK 6.0 or newer, which means Ubuntu 24.04, Debian 13 or Fedora 40 and later. The `.deb` pulls both in |

When the apps build for a version, its installers are attached to that version under [GitHub Releases](https://github.com/sundjly/TNA-agent/releases). If they aren't there, that version's build didn't finish. Windows use the system's own web engine, so the installers are a few tens of megabytes. The Node.js the server needs is included, so you don't need to install it. You still need git and a signed-in agent. If you have none, enter a model API key on the welcome page and use the built-in pi.

- The first time you open it, it finds your installed agents and asks you to pick a repository. After that it goes straight to the inbox. Drag a folder into the window to register another repository.
- Agents keep working after you close the window. While a task is running, it keeps the computer from sleeping. The badge is the number of items waiting for you.
- It shares `~/.tna` with the `tna` command: tasks created on the command line show up in the app too. From the app you can install the `tna` command into your terminal.
- You can connect more servers (your team's, or another computer). Each gets its own window, and sign-ins aren't shared between them. Clicking a `tna://pair` pairing link on a web page or in a document connects too, but the app asks you first: before it connects to a server it hasn't connected to, it shows you the address and the name the link gives it, and it also asks before it takes a server you've already connected to its pairing page with a code from a link. Cancel if you didn't mean to connect.
- "Export" and "Save" in a page ask where to save first; cancel and nothing is downloaded.
- The app tells you when there's a new version. On macOS and as an AppImage it downloads in the background and asks whether to restart into it. On Windows, and on Linux when unpacked into a folder, updating replaces files the local TNA is using, so it stops the server, downloads and restarts only after you click "Update and restart"; for that minute or two the window can't be closed and the app can't quit, and if a TNA is still running on this computer (it didn't stop, or you started it from a terminal) the update is skipped this time. An app installed from the `.deb` can't replace itself, so it tells you to download the new installer.
- From Ubuntu 24.04 on, the system only lets a program sandbox its page processes when an AppArmor profile allows it. The `.deb` ships that profile (`/etc/apparmor.d/tna-desktop`), so the sandbox stays on. An AppImage, or the app unpacked into a folder, can't ship one: when it finds at startup that the sandbox can't be created, it turns the sandbox off, starts anyway, and writes a `web sandbox off` line to `tna.log`. To keep the sandbox on with the AppImage, use the `.deb` instead, or write a profile like that one for the AppImage's path.

## Phone app

iOS and Android. There are four tabs: Inbox, Tasks, Delegate and Settings. You answer decisions right where they appear. To look at evidence and diffs, it opens the web view, signed in automatically.

### Pairing

1. On your computer, open Settings → Phones and devices and choose how the phone connects. A QR code appears. From a terminal:

   ```bash
   tna remote set network
   ```

   ```bash
   tna device pair
   ```

2. Scan the code in the phone app. If you can't scan it, enter the address and the pairing code by hand. A code works once and expires in 10 minutes.

You don't need the app: scan the same code with your phone's camera, and the web version opens in the browser.

On a phone you can only accept R0 and R1 tasks. You can read R2 and R3 tasks, request changes and reject them, but accepting takes a computer. This is only a limit in the interface, not a security boundary.

### When you're not on the same network

On the same network, the app connects directly. When it can't, it switches to the **relay** automatically, and switches back to a direct connection when you get home. The relay runs in your own Cloudflare account (the free plan is enough) or on your own server. It only carries ciphertext and can't see your tasks or code:

```bash
tna relay deploy
```

Once it's deployed, scan the code again. For the details, your own domain and your own server, see [relay.en.md](relay.en.md).

You can do without a relay: install [Tailscale](https://tailscale.com) on both ends, and the app switches by itself to an address that works. Or use your own domain and a reverse proxy:

```bash
tna remote set proxy --url https://tna.example.com
```

Addresses on the public internet must use https.

### Without the app: add to the iPhone Home Screen

With a relay set up, scan the pairing code with the camera and tap Share → Add to Home Screen in Safari. You get a full-screen TNA. Push is wired up too, but neither adding to the Home Screen nor push has been tried on a real iPhone yet. In Chrome on Android, it's "Install app". This route means trusting whoever runs the relay; see [relay.en.md](relay.en.md#who-can-see-what).

### When you're offline

You see the last content and when it's from. Anything you delegate now is saved on the phone first and sent in order once you reconnect, without duplicates. If one needs you to choose which task it belongs to, it is kept until you choose. Decisions can't be answered offline, because they may have expired.

### Notifications

Turn them on under Settings in the app.

- **System push**: it goes through Expo to Apple and Google and isn't end-to-end encrypted, so by default it carries only the category, the task ID and the number of items waiting, not the task content. For configuration, see [http-api.md (Chinese)](http-api.md#14-%E6%89%8B%E6%9C%BA%E4%B8%8E%E6%A1%8C%E9%9D%A2%E8%AE%BE%E5%A4%87).
- **Builds without system push** (ones you build yourself, or phones without Google services): the phone checks in by itself every so often. The system decides how often, so it can be anywhere from ten-odd minutes to tens of minutes late.

### Security

- Each device has its own credential, stored in the system keychain. It isn't included in cloud backups, and web pages can't get at it either. The device is signed in as you. You can remove any single device from your computer at any time, and it stops working immediately.
- The connection between the app and your computer is end-to-end encrypted, on the local network and through the relay alike. The exception: on a direct local-network connection, the embedded full web interface is plain http. On Wi-Fi you don't trust, use `tna remote set relay`.
- Local network addresses change hands. When the app switches to an address, it first makes the other side prove that it knows this device, and sends the credential only when that checks out.
- You can turn on app lock: opening the app, and coming back after a minute away, both require Face ID, a fingerprint or the screen lock passcode.
- From the phone you can't change the remote access switches, and you can't issue pairing codes to other devices.

## Build it yourself

```bash
npm ci && cd apps/desktop && npm run dist
```

The desktop app is written in Go with [MyGo](https://github.com/egoist/mygo) and needs Go 1.27 or newer. The installers are written to `apps/desktop/out/`. To build for another system, pass `-platform` to `go tool mygo build`.

```bash
cd apps/mobile && npm ci && npx expo run:ios
```

For Android, use `npx expo run:android`. You need Xcode 26.4 or newer, or Android SDK 37. Push needs your own Expo project: set `TNA_EXPO_PROJECT_ID` before building, and for Android also point `GOOGLE_SERVICES_JSON` at `google-services.json`.

On every change, CI really installs, opens and walks through the desktop app on all three systems and the phone app in both kinds of phone simulator. See [`apps.yml`](../../.github/workflows/apps.yml) for how.
