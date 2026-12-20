# Private Collection Tracker (PCT)

Share a static web app (PWA) **directly from your machine to someone's phone**,
with no hosting of the payload, no accounts and no VPN. Built for a family
collection tracker (e.g. Yakari albums): you send the app once, then push tiny
updates whenever the collection changes.

UI is in French (family-facing); this document is in English.

## How it works

```
  Your machine                                Their phone
  ┌──────────────┐    QR (offer)              ┌─────────────────┐
  │ sender page  │ ─────────────────────────▶ │ receiver page   │
  │ (localhost)  │ ◀───────────────────────── │ (static host)   │
  └──────┬───────┘    QR (answer)             └────────┬────────┘
         │                                             │
         │        WebRTC DataChannel (DTLS)            │
         └────────────────────────────────────────────▶│
                                   Cache API + service worker
                                   → offline app, home-screen icon
```

1. **Manual QR handshake** (offer/answer, also copy-pasteable as text): no
   signaling server, no account. SDP is minimized, deflated and base64url-encoded
   to keep the QR scannable.
2. **Direct transfer** over an encrypted WebRTC DataChannel. Files are chunked
   (16 KB), acknowledged one by one and verified with SHA-256 on receipt.
3. **Offline install**: the receiver stores files in the Cache API; a service
   worker serves the app under `receiver/app/`. "Add to Home Screen" turns it
   into an installable PWA that works in airplane mode.
4. **Updates**: in *merge* mode the receiver compares SHA-256 hashes with the
   installed manifest and tells the sender which files to skip — unchanged files
   are never retransmitted.

## Privacy model

- **The payload never touches a server.** Transfer is device-to-device, encrypted
  end-to-end (DTLS-SRTP).
- **No signaling infrastructure**: QR codes are exchanged manually (in person,
  or through a channel you already trust).
- **STUN is optional.** Leave the STUN field empty on the same Wi-Fi and no
  server is contacted at all. Otherwise STUN only sees the IP/port mapping
  needed for NAT traversal — never file contents.
- **The receiver page is generic.** It contains no collection data and works
  with any payload; it only needs to be hosted once, on any static HTTPS host.
- **Treat QR codes as secrets**: they contain session credentials (ICE
  ufrag/pwd, DTLS fingerprint). Only share them with the intended person.

## Repository layout

| Path | Role |
|---|---|
| `sender/` | Sender console — runs locally on your machine (`localhost`) |
| `receiver/` | Receiver loader + `sw.js` — hosted once on any static HTTPS host |
| `shared/pct.js` | Protocol: signaling pack/unpack, manifests, hashing, MIME |
| `shared/net.js` | WebRTC helpers: ICE gathering, backpressure, message inbox |
| `shared/qr.js` | QR display and camera scanning |
| `shared/qrcode.js`, `shared/jsQR.js` | Vendored QR libraries (see notices) |
| `demo/` | Synthetic demo payload for end-to-end tests (no real data) |
| `tools/optimize.py` | Converts a static build to a small WebP payload |
| `tests/` | Node unit tests for the protocol module |

## Quick start

1. **Host the receiver once.** For example with GitHub Pages: *Settings →
   Pages → Deploy from a branch*, root folder. The loader lives at
   `https://<user>.github.io/<repo>/receiver/`. Any static HTTPS host works.
2. **Run the sender locally**:
   ```bash
   python3 -m http.server 8000
   # open http://localhost:8000/sender/
   ```
3. **Try the demo.** On the sender: *Charger la démo* → *Créer le QR d'offre*.
   On the phone: open the receiver URL, scan the offer QR, show the answer QR
   back to the sender. After the transfer, tap *Ouvrir l'application*, then
   *Add to Home Screen*. Enable airplane mode: the app still works.

## Sending a real tracker (Yakari example)

```bash
cd gadgets/yakari-tracker
python3 scripts/build.py                 # produces dist/
pip install pillow
python3 tools/optimize.py dist /tmp/yakari-web
```

Then on the sender page: *Choisir un dossier…* → select `/tmp/yakari-web` →
*Installation complète* for the first send.

Measured on the real Yakari tracker: **31.4 MB → 2.96 MB** (42 covers converted
to WebP, HTML references rewritten automatically).

Do **not** commit real payloads to this repo — they are meant to stay private.

## Pushing updates

1. Tick the new album in your usual admin flow, rebuild and re-optimize.
2. Send again with *Mise à jour (fusion)* selected.
3. The receiver skips files whose SHA-256 is unchanged. For this tracker only
   `index.html` changes, so an update is typically a few dozen KB.

If the loader itself (`receiver/`, `shared/`) evolves, recipients simply reload
the loader page once; the installed app and its cache are left untouched.

## Limitations

- **Live transfer**: both devices must be online at the same time (no
  store-and-forward).
- **NAT**: STUN covers typical home networks; restrictive/symmetric NATs may
  need a TURN server (not implemented). Same-Wi-Fi transfers need no STUN.
- **iOS storage eviction**: Safari may purge offline data of apps not opened
  for a long time. Fix: re-receive the latest bundle (your sender still has it).
- **Camera requires a secure context**: HTTPS for the receiver, `localhost`
  for the sender. If QR scanning fails, use the text-code fallback.
- No encryption at rest beyond the phone's own storage: anyone with unlocked
  access to the phone can open the app.

## Development

No build step, no runtime dependencies. Protocol unit tests:

```bash
node --test        # 14 tests (signaling, manifests, hashing, chunking)
```

Browser-to-browser WebRTC itself must be tested on real devices (see Quick
start); the sandbox CI cannot exercise camera/WebRTC paths.

## Third-party code

Vendored QR libraries: **qrcode-generator** (MIT) and **jsQR** (Apache-2.0).
See `THIRD_PARTY_NOTICES.md` and `licenses/`.
