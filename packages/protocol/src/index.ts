export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 47123;
export const SYNC_PATH = '/v1/sync';
export const MAX_TEXT_PAYLOAD_BYTES = 1024 * 1024;         // 1 MB
export const MAX_IMAGE_PAYLOAD_BYTES = 10 * 1024 * 1024;   // 10 MB
export const MAX_FILE_CHUNK_BYTES = 256 * 1024;            // 256 KB per chunk
export const MAX_PAYLOAD_BYTES = MAX_IMAGE_PAYLOAD_BYTES;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const IDLE_TIMEOUT_MS = 60_000;

/** Advertised in the handshake by peers that acknowledge every clip. */
export const FEATURE_CLIP_ACK = 'clip-ack';

export type ErrorCode =
  | 'nonce_expired'
  | 'nonce_unknown'
  | 'version_unsupported'
  | 'not_paired'
  | 'decrypt_failed'
  | 'payload_too_large';

export type PairingOffer = {
  app: 'ClipLink';
  version: number;
  deviceId: string;
  deviceName: string;
  /** Best guess. Prefer `hosts`, which lists every address worth trying. */
  host: string;
  hosts?: string[];
  port: number;
  nonce: string;
  publicKey: string;
  expiresAt: number;
};

/**
 * Addresses to try, in order. A PC can sit behind several adapters (VPN, WSL,
 * Docker) and only one of them is on the same network as the phone.
 */
export function candidateHosts(offer: PairingOffer): string[] {
  const all = [...(offer.hosts ?? []), offer.host].filter(Boolean);
  return [...new Set(all)];
}

export type Hello = {
  type: 'hello';
  nonce: string;
  deviceId: string;
  deviceName: string;
  publicKey: string;
  features?: string[];
};

export type HelloAck = {
  type: 'hello-ack';
  deviceId: string;
  deviceName: string;
  publicKey: string;
  hosts?: string[];
  features?: string[];
};

export type Clip = {
  type: 'clip';
  id: string;
  origin: string;
  contentType: string;
  hash: string;
  sentAt: number;
  payload: string;
  /** A late delivery: must not overwrite something copied locally since. */
  replayed?: boolean;
};

/** Confirms a clip arrived. Until then the sender keeps it queued. */
export type ClipAck = { type: 'clip-ack'; id: string };

export type Ping = { type: 'ping' };
export type ProtocolError = { type: 'error'; code: ErrorCode; message: string };

/**
 * Initiates a file transfer. Sent before the first chunk.
 * The receiver replies with file-ack to accept or reject.
 */
export type FileStart = {
  type: 'file-start';
  transferId: string;
  fileName: string;
  fileSize: number;   // total bytes
  mimeType: string;
  totalChunks: number;
};

/** A single encrypted chunk of a file. */
export type FileChunk = {
  type: 'file-chunk';
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  payload: string;    // base64(encrypted chunk bytes)
};

/** Sent by the receiver to acknowledge completion or signal an error. */
export type FileAck = {
  type: 'file-ack';
  transferId: string;
  ok: boolean;
  error?: string;
};

/** Sent by the phone to mirror a notification on the PC. */
export type NotificationMsg = {
  type: 'notification';
  key: string;
  packageName: string;
  appName: string;
  title: string;
  text: string;
  postedAt: number;
};

/** Sent by the PC to dismiss a mirrored notification on the phone. */
export type NotificationDismiss = {
  type: 'notification-dismiss';
  key: string;
};

export type Message = Hello | HelloAck | Clip | ClipAck | Ping | ProtocolError | FileStart | FileChunk | FileAck | NotificationMsg | NotificationDismiss;

/**
 * Validates a scanned QR payload. Returns the offer, or a reason it was
 * rejected — the caller shows that reason to the user, so it is phrased for
 * humans rather than logs.
 */
export function parsePairingOffer(raw: string, now = Date.now()): { ok: true; offer: PairingOffer } | { ok: false; reason: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "That QR code isn't a ClipLink pairing code." };
  }

  const o = data as Partial<PairingOffer>;
  if (o?.app !== 'ClipLink') return { ok: false, reason: "That QR code isn't a ClipLink pairing code." };
  if (o.version !== PROTOCOL_VERSION) return { ok: false, reason: 'This phone and PC are running different ClipLink versions. Update both.' };
  if (!o.host || !o.port || !o.nonce || !o.publicKey || !o.deviceId) return { ok: false, reason: 'That pairing code is incomplete. Refresh it on your PC.' };
  if (typeof o.expiresAt === 'number' && o.expiresAt * 1000 < now) return { ok: false, reason: 'That pairing code expired. Refresh it on your PC.' };

  return { ok: true, offer: o as PairingOffer };
}

export function socketUrl(offer: Pick<PairingOffer, 'host' | 'port'>): string {
  return socketUrlFor(offer.host, offer.port);
}

export function socketUrlFor(host: string, port: number): string {
  return `ws://${host}:${port}${SYNC_PATH}`;
}

export function isMessage(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && typeof (value as Message).type === 'string';
}

/**
 * Tracks hashes of content this device just wrote to its own clipboard, so the
 * clipboard watcher can tell "the user copied this" apart from "we applied this
 * from the other device" and not echo it back. See the loop-prevention section
 * of README.md.
 */
export class EchoSuppressor {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs = 5_000) { }

  suppress(hash: string, now = Date.now()): void {
    this.seen.set(hash, now + this.ttlMs);
  }

  /** True if this change came from us. Consumes the entry. */
  shouldIgnore(hash: string, now = Date.now()): boolean {
    const expiry = this.seen.get(hash);
    if (expiry === undefined) return false;
    this.seen.delete(hash);
    return expiry >= now;
  }
}
