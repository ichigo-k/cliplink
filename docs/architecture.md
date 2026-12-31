# ClipLink architecture

The Windows app is the server. It listens on `0.0.0.0:47123`, watches the
clipboard, and shows a QR code. The Android app is the client: it scans the
code, connects over the LAN, and holds the socket open.

See `packages/protocol/README.md` for the wire format.

## Pairing

The QR code carries a short-lived nonce and the PC's X25519 public key. The
phone connects, sends `hello` with its own public key, and both sides derive a
shared secret through HKDF-SHA256. Clip payloads are sealed with
XChaCha20-Poly1305.

The desktop stores each phone's public key after a successful pair, so
reconnecting later does not need another QR scan. The nonce is single-use and
expires after five minutes, which is what stops someone who photographed your
screen from pairing an hour later.

## Direction asymmetry

The two directions are not symmetric, and this is a platform constraint rather
than a design choice.

**PC → phone is automatic.** A background thread checks the Windows clipboard
sequence number every 250 ms and pushes changes to every paired phone.

**Phone → PC is automatic only while ClipLink is open.** Since Android 10, an
app can only read the clipboard while it holds input focus. Outside the app the
phone sends on an explicit action: "Send to PC" in the text selection menu, the
Quick Settings tile, or the share sheet. The optional accessibility service
tries to catch background copies, but many Android versions block it.

The ADB `READ_CLIPBOARD_IN_BACKGROUND` grant was rejected because it does not
survive on every ROM.

## Finding the PC again

The address in the QR code goes stale whenever the PC changes network. The phone
tries the last address that worked, the one from the QR code, and whatever
answers a UDP broadcast on port 47123, and repeats until one connects. It checks
the PC's public key against the one it paired with, so another machine at the
same address is refused.

## Delivery

Clips carry an ID and stay queued on the sender until the other side confirms
them, so copies made while the link is down arrive when it returns. A repeated
ID is confirmed but not applied twice. The queues are in memory: closing either
app drops what was still waiting there.

## Loop prevention

Without a guard, a copy on A applies to B, whose own watcher then sends it back
to A, forever. Two rules stop it:

1. A receiver ignores any clip whose `origin` is itself.
2. Before writing received text to the system clipboard, the receiver records
   that text's SHA-256 in a five-second suppression set. Its clipboard watcher
   drops one change matching that hash, then forgets it.

Rule 2 carries the weight. Rule 1 alone breaks as soon as a user re-copies the
same text by hand — which must sync, and does, because the suppression entry is
consumed on first use.

## Limits

Images on the clipboard are capped at 10 MB. Mirrored notifications are sent
unencrypted. Bluetooth-assisted discovery is not built.
