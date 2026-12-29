# Relay: reach your computer when you're away

[简体中文](relay.md) · English

When your phone and computer are on the same network, they connect directly. When they can't, the connection switches to the relay automatically. The relay only carries ciphertext, has no accounts, and you run it yourself.

```mermaid
flowchart LR
  P[Phone / desktop app / browser] -- same network: direct, preferred --> C[TNA on your computer]
  P -- away: ciphertext --> R[Your relay]
  C -- dials out and stays connected --> R
```

Your computer dials out, so there are no ports to open, no public IP to get and no router to reconfigure.

## Set it up

### In your own Cloudflare account (the free plan is enough)

```bash
tna relay deploy
```

The first time, it opens a browser to sign in to Cloudflare. Once it's deployed, this computer starts using it automatically. Then go to Settings → Phones and devices and scan the code again.

`workers.dev` can't be opened in some places (common in mainland China). In that case, use a domain that is already hosted on Cloudflare:

```bash
tna relay deploy --domain relay.example.com
```

### On your own server

```bash
TNA_RELAY_KEY=<a random string> tna relay serve --port 8790
```

By default it listens only on `127.0.0.1`. Put a reverse proxy in front of it that has a certificate and supports WebSocket (Caddy, nginx). Then enter it on your computer:

```bash
tna remote relay https://relay.example.com --key <the same string>
```

`TNA_RELAY_KEY` only decides who can register a computer with this relay, so that other people can't use up your traffic. It has nothing to do with how the content is encrypted.

### Relay only, or no relay

`tna remote set relay` opens no local-network port and goes only through the relay. `tna remote relay` without an address stops using the relay.

## Who can see what

| | Can see | Can't see |
|---|---|---|
| The relay | Which computer, by its ID, is online, how many phones are connected, the other side's IP, and the time and size of what is sent and received | Tasks, code, credentials, URLs, which endpoint a request is for |
| Someone who gets the relay's registration key | Can use your relay | Any of your content |
| Someone who gets the pairing QR code | Can pair as one of your devices, within 10 minutes and while the code is unused | — |

- **The phone app and the desktop app don't trust the relay.** The key is in the QR code and goes straight from your computer's screen to the phone, without passing through the relay. If the relay swaps the content, impersonates your computer or replays old data, the connection is dropped.
- **The browser version has to trust whoever runs the relay.** Without the app, the shell code that opens the page is served by the relay, and a dishonest relay can change it. The interface code and the data still come from your computer through the encrypted tunnel. With your own relay this isn't a problem. With someone else's, install the app.
- Each device still needs its own credential: the tunnel key alone only lets you knock on the door, not sign in.
- On the local network, the apps' API calls go through the same encrypted tunnel too. The exception is the full web interface embedded in the app, which is still plain http on a direct local-network connection. On Wi-Fi you don't trust, use `tna remote set relay`.

## Limits

- It hasn't been deployed to a real Cloudflare account yet: the Workers version runs the same automated tests with `wrangler dev`, in workerd on the local machine.
- Each computer has at most 32 connections. With the same key, only one computer is online at a time: the one that connects later replaces the one that connected first.
- The computer honors `HTTPS_PROXY` when it connects to the relay. The phone and desktop apps use the system network and don't read proxy environment variables.
- The computer has to be on and connected to the network. The relay doesn't store messages: while the computer is offline, the phone shows the last content, and anything you delegate is saved on the phone first.

## Protocol

The outer layer is written from the documentation of [alma-relay](https://github.com/yetone/alma-relay) (MIT) protocol 2, so in theory its relays can be used too, but **interoperability has never actually been tested**, and none of its code is used. The encrypted tunnel inside is TNA's own.

### Addresses

| Form | Meaning |
|---|---|
| `relay:https://relay#key` | Through a relay |
| `e2e:http://computer:port#key` | Direct, but through the encrypted tunnel |
| `https://…` | Plain HTTPS, protected by the certificate |

The key is 43 base64url characters, 32 bytes in all: the first 16 bytes are a shared secret, and the last 16 bytes are the first half of the SHA-256 of the computer's P-256 public key. `route` (the ID the relay uses to find the computer) is derived one-way from the key: knowing `route` doesn't get you back to the key.

### Outer layer: what the relay sees

1. The computer connects to `/agent?th=<hex of sha256(route)>`, sends `{"t":"register","tokenHash","key"?}` within 10 seconds, and receives `{"t":"registered","proto":2}`. TNA's own relay also includes `"web":true`, which means it serves the browser version.
2. The phone connects to `/c/<route>/tunnel`.
3. Binary frames between the relay and the computer: `[kind: 3 binary, 4 text][ID length][ID][content]`. The ID tells which phone it is.
4. Close codes: 4000 replaced by another computer, 4002 malformed, 4003 wrong registration key (other implementations may use 4401, which is treated the same). `GET /healthz` returns the version.

### Inner layer: the encrypted tunnel `tna-tunnel/1`

- The handshake is modeled on Noise's NX plus a shared secret (its own encoding, not standard Noise messages): ephemeral key × ephemeral key and ephemeral key × the computer's long-term key (P-256), together with the shared secret, go through HKDF-SHA-256 to derive a separate key for each direction. They change on every connection, so someone who gets the key afterwards still can't decrypt old traffic they recorded.
- After that, every frame is AES-256-GCM, and the nonce is each direction's own counter. One frame missing, one frame extra or frames out of order can't be decrypted, and the connection is dropped immediately.
- The frames carry HTTP requests and responses: `READY`, `REQUEST`, `BODY`, `END`, `CANCEL`, `HEAD`, `ACK`. Bodies are cut into 64 KiB chunks. Each request stops and waits once 1 MiB is unacknowledged, so one large file can't block other requests.
- On the computer's end, requests are handed to the service that accepts only device credentials, under exactly the same rules as a direct local-network connection. There is a heartbeat every 25 seconds.

Implementation: [`web/tna/tunnel.js`](../../web/tna/tunnel.js) (shared by phone, desktop and browser), [`src/tna/devices/tunnel.ts`](../../src/tna/devices/tunnel.ts) (computer), [`src/tna/relay/server.ts`](../../src/tna/relay/server.ts) (Node relay), [`relay/worker.js`](../../relay/worker.js) (Cloudflare relay). The tests are in [`tests/tna-relay.test.ts`](../../tests/tna-relay.test.ts).
