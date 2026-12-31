import { generateIdentity, hashHex, open, openBytes, seal, sealBytes, sessionKey, type Identity } from '@cliplink/crypto';
import { candidateHosts, FEATURE_CLIP_ACK, HEARTBEAT_INTERVAL_MS, socketUrlFor, type PairingOffer } from '@cliplink/protocol';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import { discoverHosts } from './discovery';

type InboundFrame = {
  type?: string;
  id?: string;
  code?: string;
  sentAt?: number;
  replayed?: boolean;
  features?: string[];
  publicKey?: string;
  deviceName?: string;
  message?: string;
  origin?: string;
  payload?: string;
  contentType?: string;
  hosts?: string[];
  // File transfer fields
  transferId?: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  totalChunks?: number;
  chunkIndex?: number;
  ok?: boolean;
  error?: string;
  // Notification dismiss uses key
  key?: string;
};

export type Status =
  | { state: 'idle' }
  | { state: 'connecting'; host: string }
  | { state: 'connected'; deviceName: string }
  | { state: 'error'; message: string; detail?: string };

export type ClipMeta = {
  /** Copied on the PC, in Unix seconds. */
  sentAt: number;
  /** Delivered late, because the phone was away when it was copied. */
  replayed: boolean;
};

export type ClientEvents = {
  onStatus: (status: Status) => void;
  /** An address the PC just answered on. */
  onHost: (host: string) => void;
  onClip: (text: string, meta: ClipMeta) => void;
  onImageClip: (png: Uint8Array, meta: ClipMeta) => void;
  /** How many copies are still waiting to reach the PC. */
  onQueueChange: (waiting: number) => void;
  onFileStart: (transferId: string, fileName: string, totalChunks: number, mimeType: string) => void;
  onFileChunk: (transferId: string, chunkIndex: number, totalChunks: number, data: Uint8Array) => void;
  onFileComplete: (transferId: string) => void;
  onNotificationDismiss: (key: string) => void;
};

type OutboxClip = { id: string; sentAt: number; contentType: string; data: string | Uint8Array };

// Reconnect delay backs off: 2s → 4s → 8s → capped at 30s
const BASE_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
/** A PC on the same network answers in milliseconds; do not wait on a dead IP. */
const CONNECT_TIMEOUT_MS = 4_000;
/**
 * Heartbeats that may go unanswered before the link counts as dead. Counted
 * rather than timed: encrypting a large image or a phone that dozed stalls the
 * clock without anything being wrong with the connection.
 */
const MAX_MISSED_PINGS = 2;
const PROBE_TIMEOUT_MS = 4_000;
const MAX_OUTBOX_CLIPS = 20;
const MAX_OUTBOX_BYTES = 30 * 1024 * 1024;
const MAX_RECENT_IDS = 64;
const FILE_CHUNK_BYTES = 256 * 1024;
/** Android's socket closes itself with 16 MB unsent, so files pause well short. */
const CHUNKS_PER_BATCH = 12;

/**
 * Talks to the desktop over the LAN.
 *
 * Connecting: each round asks the network where the PC is now, then tries that
 * address, the last one that worked, and those from the pairing code. A round
 * that fails is retried with back-off, or at once when the network changes.
 *
 * Sending: clips wait in an outbox until the PC confirms them, so a copy made
 * while the connection is down, or dying unnoticed, still arrives.
 */
export class SyncClient {
  private socket: WebSocket | null = null;
  private key: Uint8Array | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private netInfoUnsub: (() => void) | null = null;
  private closed = false;
  private readonly deviceId: string;
  /** Addresses the PC reported on the last handshake. */
  private reportedHosts: string[] = [];
  private everConnected = false;
  private reconnectDelay = BASE_RECONNECT_MS;
  private lastNetworkId: string | null = null;
  private lastInbound = 0;
  private missedPings = 0;
  /** Bumped to abandon a connection round that is still in progress. */
  private round = 0;
  private outbox: OutboxClip[] = [];
  private pcAcksClips = false;
  private recentIds: string[] = [];
  private clipCounter = 0;
  private pongWaiters: (() => void)[] = [];

  constructor(
    private readonly offer: PairingOffer,
    private readonly identity: Identity,
    private readonly deviceName: string,
    private readonly events: ClientEvents,
    /** Last known working IP. */
    private lastHost?: string,
  ) {
    this.deviceId = `android-${hashHex(identity.publicKeyB64).slice(0, 8)}`;
  }

  get connected(): boolean {
    return this.key !== null && this.socket?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.closed = false;
    this.netInfoUnsub ??= NetInfo.addEventListener(state => this.onNetwork(state));
    void this.runRound();
  }

  /** Checks a connection that may have died while the phone slept. */
  wake(): void {
    if (this.closed) return;
    if (!this.connected) {
      // Do not cut short an attempt that is already under way.
      if (this.reconnect) this.restart();
      return;
    }
    const asked = Date.now();
    const round = this.round;
    this.pongWaiters.push(() => { });
    this.sendFrame({ type: 'ping' });
    setTimeout(() => {
      if (round === this.round && this.lastInbound < asked) this.restart();
    }, PROBE_TIMEOUT_MS);
  }

  /** Drops whatever is in flight and looks for the PC again now. */
  private restart(): void {
    this.dropSocket();
    this.reconnectDelay = BASE_RECONNECT_MS;
    void this.runRound();
  }

  private onNetwork(state: NetInfoState): void {
    if (!state.isConnected) return;
    const details = state.details as { ssid?: string; ipAddress?: string } | null;
    // Not only Wi-Fi: a phone that is itself the hotspot reports "cellular".
    const id = `${state.type}:${details?.ssid ?? ''}:${details?.ipAddress ?? ''}`;
    const previous = this.lastNetworkId;
    this.lastNetworkId = id;
    if (previous !== null && previous !== id) this.restart();
  }

  private async runRound(): Promise<void> {
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = null;
    const round = ++this.round;
    const stale = () => this.closed || round !== this.round;

    this.events.onStatus({ state: 'connecting', host: 'your network' });
    const found = await discoverHosts(this.offer.deviceId, this.offer.port);
    if (stale()) return;

    const hosts = [...new Set([
      ...found,
      ...(this.lastHost ? [this.lastHost] : []),
      ...this.reportedHosts,
      ...candidateHosts(this.offer),
    ])];
    for (const host of hosts) {
      this.events.onStatus({ state: 'connecting', host });
      const opened = await this.tryHost(host);
      if (stale() || opened) return;
    }

    this.events.onStatus({
      state: 'error',
      message: this.everConnected
        ? `Lost the connection to ${this.offer.deviceName}. Retrying…`
        : `Could not find ${this.offer.deviceName} on this network.`,
      detail: 'Check that both devices are on the same Wi-Fi and ClipLink is running on the PC. '
        + 'School and hotel Wi-Fi often blocks this; a phone hotspot works.',
    });
    this.reconnect = setTimeout(() => void this.runRound(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
  }

  /** Resolves true once the handshake completes, false if this host is no good. */
  private tryHost(host: string): Promise<boolean> {
    return new Promise(resolve => {
      const socket = new WebSocket(socketUrlFor(host, this.offer.port));
      this.socket = socket;
      let settled = false;
      let ready = false;

      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ready = ok;
        if (!ok) socket.close();
        resolve(ok);
      };
      const timer = setTimeout(() => settle(false), CONNECT_TIMEOUT_MS);

      socket.onopen = () => socket.send(JSON.stringify({
        type: 'hello',
        nonce: this.offer.nonce,
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        publicKey: this.identity.publicKeyB64,
        features: [FEATURE_CLIP_ACK],
      }));

      socket.onmessage = event => {
        if (this.socket !== socket) return;
        this.lastInbound = Date.now();
        this.missedPings = 0;
        const frame = parseFrame(String(event.data));
        if (!frame) return;
        if (frame.type !== 'hello-ack') return this.handle(frame);
        // The key from the QR code is what proves this is the paired PC and not
        // something else that answered on its address.
        if (frame.publicKey !== this.offer.publicKey) return settle(false);
        settle(true);
        this.onReady(host, frame);
      };

      socket.onerror = () => settle(false);
      socket.onclose = () => {
        settle(false);
        if (!ready || this.socket !== socket || this.closed) return;
        this.restart();
      };
    });
  }

  private onReady(host: string, frame: InboundFrame): void {
    this.key = sessionKey(this.identity, this.offer.publicKey);
    this.everConnected = true;
    this.reconnectDelay = BASE_RECONNECT_MS;
    this.lastHost = host;
    this.reportedHosts = frame.hosts ?? [];
    this.pcAcksClips = frame.features?.includes(FEATURE_CLIP_ACK) ?? false;
    this.startHeartbeat();
    this.events.onHost(host);
    this.events.onStatus({ state: 'connected', deviceName: frame.deviceName ?? 'Windows PC' });
    for (const clip of [...this.outbox]) this.transmit(clip, true);
  }

  private dropSocket(): void {
    this.round++;
    this.stopHeartbeat();
    this.key = null;
    const socket = this.socket;
    this.socket = null; // first, so its onclose is ignored
    socket?.close();
    this.releaseWaiters();
  }

  private sendFrame(frame: object): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  private handle(message: InboundFrame): void {
    if (message.type === 'ping') {
      this.pongWaiters.shift()?.();
      return;
    }

    if (message.type === 'clip-ack' && message.id) {
      this.outbox = this.outbox.filter(c => c.id !== message.id);
      this.events.onQueueChange(this.outbox.length);
      return;
    }

    if (message.type === 'error') {
      // Anything else is about one frame, not the pairing, so carry on.
      const unpaired = ['nonce_expired', 'nonce_unknown', 'not_paired', 'version_unsupported'];
      if (!unpaired.includes(message.code ?? '')) return;
      this.closed = true;
      this.dropSocket();
      this.events.onStatus({
        state: 'error',
        message: 'Your PC no longer recognises this phone.',
        detail: 'Tap Re-pair and scan a new code from ClipLink on your PC.',
      });
      return;
    }

    if (message.type === 'clip' && this.key && message.payload) {
      if (message.origin === this.deviceId) return;
      const isImage = message.contentType?.startsWith('image/') ?? false;
      const content = isImage ? openBytes(this.key, message.payload) : open(this.key, message.payload);
      if (content === null) return;

      if (message.id) {
        // Confirmed even when it is a repeat: the PC missed the first one.
        this.sendFrame({ type: 'clip-ack', id: message.id });
        if (this.recentIds.includes(message.id)) return;
        this.recentIds = [...this.recentIds, message.id].slice(-MAX_RECENT_IDS);
      }
      const meta = { sentAt: message.sentAt ?? 0, replayed: message.replayed ?? false };
      if (typeof content === 'string') this.events.onClip(content, meta);
      else this.events.onImageClip(content, meta);
      return;
    }

    if (message.type === 'file-start' && message.transferId) {
      this.events.onFileStart(
        message.transferId,
        message.fileName ?? 'file',
        message.totalChunks ?? 0,
        message.mimeType ?? 'application/octet-stream',
      );
      return;
    }

    if (message.type === 'file-chunk' && this.key && message.transferId && message.payload) {
      const bytes = openBytes(this.key, message.payload);
      if (bytes !== null) {
        this.events.onFileChunk(
          message.transferId,
          message.chunkIndex ?? 0,
          message.totalChunks ?? 0,
          bytes,
        );
        // Send ack when all chunks received — App.tsx handles reassembly
        // and calls onFileComplete; we just send the wire ack here when told
      }
      return;
    }

    if (message.type === 'file-ack' && message.transferId) {
      if (message.ok) this.events.onFileComplete(message.transferId);
      return;
    }

    if (message.type === 'notification-dismiss' && message.key) {
      this.events.onNotificationDismiss(message.key);
      return;
    }
  }

  /** Queues text for the PC. True if it went out now, false if it is waiting. */
  send(text: string): boolean {
    return this.enqueue('text/plain', text);
  }

  /** Same, for an image of at most MAX_IMAGE_PAYLOAD_BYTES. */
  sendImage(bytes: Uint8Array): boolean {
    return this.enqueue('image/png', bytes);
  }

  private enqueue(contentType: string, data: string | Uint8Array): boolean {
    const clip: OutboxClip = {
      id: `${this.deviceId}-${Date.now()}-${this.clipCounter++}`,
      sentAt: Math.floor(Date.now() / 1000),
      contentType,
      data,
    };
    this.outbox.push(clip);
    let bytes = this.outbox.reduce((sum, c) => sum + c.data.length, 0);
    while (this.outbox.length > MAX_OUTBOX_CLIPS || (bytes > MAX_OUTBOX_BYTES && this.outbox.length > 1)) {
      bytes -= this.outbox.shift()!.data.length;
    }
    const sent = this.transmit(clip, false);
    this.events.onQueueChange(this.outbox.length);
    // A copy is the moment a dead link matters, so do not wait for the timers.
    // Not after an image: its upload would hold up the reply being waited for.
    if (!sent || typeof data === 'string') this.wake();
    return sent;
  }

  private transmit(clip: OutboxClip, replayed: boolean): boolean {
    if (!this.key) return false;
    const sent = this.sendFrame({
      type: 'clip',
      id: clip.id,
      origin: this.deviceId,
      contentType: clip.contentType,
      hash: hashHex(clip.data),
      sentAt: clip.sentAt,
      payload: typeof clip.data === 'string' ? seal(this.key, clip.data) : sealBytes(this.key, clip.data),
      ...(replayed ? { replayed } : {}),
    });
    // An older PC never confirms, so handing it over is all we can wait for.
    if (sent && !this.pcAcksClips) {
      this.outbox = this.outbox.filter(c => c.id !== clip.id);
      this.events.onQueueChange(this.outbox.length);
    }
    return sent;
  }

  /** Sends a file to the PC. False if the connection was not up to the end. */
  async sendFile(data: Uint8Array, fileName: string, mimeType: string): Promise<boolean> {
    const key = this.key;
    if (!key || !this.connected) return false;

    // At least one chunk, or an empty file would never complete on the PC.
    const totalChunks = Math.max(1, Math.ceil(data.length / FILE_CHUNK_BYTES));
    const transferId = `${this.deviceId}-file-${Date.now()}-${this.clipCounter++}`;
    this.sendFrame({ type: 'file-start', transferId, fileName, fileSize: data.length, mimeType, totalChunks });

    for (let i = 0; i < totalChunks; i++) {
      const chunk = data.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES);
      const sent = this.key === key
        && this.sendFrame({ type: 'file-chunk', transferId, chunkIndex: i, totalChunks, payload: sealBytes(key, chunk) });
      if (!sent) return false;
      if ((i + 1) % CHUNKS_PER_BATCH === 0 || i === totalChunks - 1) await this.drained();
    }
    return this.key === key;
  }

  /** Resolves once the PC has read everything sent so far, or the socket drops. */
  private drained(): Promise<void> {
    return new Promise(resolve => {
      this.pongWaiters.push(resolve);
      if (!this.sendFrame({ type: 'ping' })) this.releaseWaiters();
    });
  }

  private releaseWaiters(): void {
    const waiters = this.pongWaiters;
    this.pongWaiters = [];
    waiters.forEach(release => release());
  }

  /** Send a file-ack back to the PC confirming we received a complete transfer. */
  sendFileAck(transferId: string, ok: boolean, error?: string): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: 'file-ack', transferId, ok, ...(error ? { error } : {}) }));
  }

  /**
   * Forward a phone notification to the PC.
   * Called whenever the NotificationListenerService fires onNotificationPosted.
   */
  sendNotification(n: {
    key: string;
    packageName: string;
    appName: string;
    title: string;
    text: string;
    postedAt: number;
  }): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: 'notification', ...n }));
  }

  /** Tell the PC a notification was dismissed on the phone. */
  sendNotificationRemoved(key: string): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: 'notification-dismiss', key }));
  }

  close(): void {
    this.closed = true;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.netInfoUnsub?.();
    this.netInfoUnsub = null;
    this.dropSocket();
    this.events.onStatus({ state: 'idle' });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.missedPings = 0;
    this.heartbeat = setInterval(() => {
      // A dead Wi-Fi link leaves the socket looking open, so check for replies.
      if (this.missedPings >= MAX_MISSED_PINGS) return this.restart();
      this.missedPings++;
      // Waited on like any other ping, or its echo would release drained() early.
      this.pongWaiters.push(() => { });
      this.sendFrame({ type: 'ping' });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}

function parseFrame(raw: string): InboundFrame | null {
  try { return JSON.parse(raw); } catch { return null; }
}

export function newIdentity(): Identity {
  return generateIdentity();
}
