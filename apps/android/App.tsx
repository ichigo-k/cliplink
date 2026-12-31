// Must be first: noble's randomBytes needs crypto.getRandomValues
import 'react-native-get-random-values';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Platform,
  type AppStateStatus,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import * as IntentLauncher from 'expo-intent-launcher';
import { hashHex, identityFromB64, secretToB64, type Identity } from '@cliplink/crypto';
import { MAX_IMAGE_PAYLOAD_BYTES, parsePairingOffer, type PairingOffer } from '@cliplink/protocol';
import { base64ToBytes, bytesToBase64, pngSize } from './src/bytes';
import { ActivityList, type ActivityItem } from './src/Activity';
import { newIdentity, SyncClient, type Status } from './src/client';
import {
  startBackgroundSync,
  stopBackgroundSync,
  updateBackgroundStatus,
} from './src/backgroundSync';
import {
  isAccessibilityServiceEnabled,
  openAccessibilitySettings,
  isBatteryUnrestricted,
  requestBatteryUnrestricted,
  onClipboardChanged,
  onClipboardImageChanged,
} from './src/clipboardService';
import {
  isNotificationListenerEnabled,
  openNotificationListenerSettings,
  dismissNotification,
  onNotificationPosted,
  onNotificationRemoved,
} from './src/notificationService';
import {
  drainPendingShare,
  onShareReceived,
  MAX_SHARE_BYTES,
  type SharedItem,
} from './src/shareService';
import { SettingsScreen } from './src/SettingsScreen';
import { useUpdater, type Updater } from './src/useUpdater';
import { C, DEEP_GRADIENT, LIVE_GRADIENT } from './src/theme';
import {
  Button, DeviceCard, Enter, Icon, Pills, RoundAction, SectionHead, Text, type IconName,
} from './src/ui';

/** How long after writing a received image we treat clipboard events as our own. */
const SELF_WRITE_GRACE_MS = 2500;

const IDENTITY_KEY = 'cliplink.identity';
const OFFER_KEY = 'cliplink.offer';
const LAST_HOST_KEY = 'cliplink.lastHost';
const LAST_CLIP_KEY = 'cliplink.lastClip';
const MAX_ACTIVITY = 30;
/** How many of those the home screen shows. */
const RECENT = 4;

const TABS = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
] as const satisfies readonly { id: string; label: string; icon: IconName }[];
type Tab = (typeof TABS)[number]['id'];

const DIRECTIONS = [
  { id: 'all', label: 'All' },
  { id: 'in', label: 'From PC' },
  { id: 'out', label: 'To PC' },
] as const;

type Toast = { message: string; type: 'success' | 'error' | 'info' };

const PHONE_NAME: string =
  (Platform.constants as { Model?: string } | undefined)?.Model ?? 'Android phone';

/** Formats the PC can put on its clipboard; anything else goes as a file. */
function isClipboardImage(mime: string, size: number): boolean {
  return /^image\/(png|jpe?g)$/.test(mime) && size <= MAX_IMAGE_PAYLOAD_BYTES;
}

/**
 * Work a closed screen left running. Android can drop the screen while the
 * background service keeps the app alive, and syncing should carry on until a
 * new screen takes over.
 */
const leftRunning: (() => void)[] = [];

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const insets = useSafeAreaInsets();
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [lastHost, setLastHost] = useState<string | undefined>(undefined);
  const [status, setStatus] = useState<Status>({ state: 'idle' });
  const [scanning, setScanning] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [waiting, setWaiting] = useState(0);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<Tab>('home');
  const [direction, setDirection] = useState<(typeof DIRECTIONS)[number]['id']>('all');
  const [permission, requestPermission] = useCameraPermissions();
  const [toast, setToast] = useState<Toast | null>(null);
  const [manualSent, setManualSent] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [accessibilityEnabled, setAccessibilityEnabled] = useState(true); // optimistic
  const [batteryUnrestricted, setBatteryUnrestricted] = useState(true); // optimistic
  const [notifListenerEnabled, setNotifListenerEnabled] = useState(true); // optimistic

  const updater = useUpdater();

  const client = useRef<SyncClient | null>(null);
  const handledScan = useRef(false);
  /**
   * Hash of the clip both devices last agreed on, sent or received. Stored, so
   * opening the app does not push an old clipboard over a newer one on the PC.
   */
  const lastClip = useRef('');
  /** When the user last copied something here, in Unix seconds. */
  const lastLocalCopy = useRef(0);
  /** Size of the last image the PC gave us; Android re-encodes the bytes. */
  const appliedImage = useRef<{ width: number; height: number } | null>(null);
  /**
   * Timestamp until which an incoming clipboard image is ours, not the user's.
   *
   * Applying an image from the PC writes to the system clipboard, which makes
   * the accessibility service fire as though the user had copied it. Text is
   * caught exactly by comparing against lastClip, but an image does not
   * survive the round trip byte-identical, since Android re-encodes it, so
   * neither that check nor the desktop's content-hash suppressor can catch the
   * bounce. A brief window after our own write is the guard that does work.
   */
  const selfWriteUntilRef = useRef(0);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // In-progress file transfers from PC: transferId → { chunks, total, fileName, mimeType }
  const fileBuffers = useRef<Map<string, {
    chunks: Map<number, Uint8Array>;
    total: number;
    fileName: string;
    mimeType: string;
  }>>(new Map());

  const unmounting = useRef(false);
  // First, so it runs before the effects below both on mount and on unmount.
  useEffect(() => {
    unmounting.current = false;
    leftRunning.splice(0).forEach(stop => stop());
    return () => { unmounting.current = true; };
  }, []);
  /** Runs `stop` now, or leaves the work going if only the screen went away. */
  const stopOrLeave = useCallback((stop: () => void) => {
    if (unmounting.current) leftRunning.push(stop);
    else stop();
  }, []);

  /* ── Toast ── */
  const showToast = useCallback((message: string, type: Toast['type'] = 'success') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ message, type });
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }, []);

  const rememberClip = useCallback((data: string | Uint8Array) => {
    lastClip.current = hashHex(data);
    SecureStore.setItemAsync(LAST_CLIP_KEY, lastClip.current).catch(() => { });
  }, []);

  const log = useCallback((item: Omit<ActivityItem, 'id' | 'at'>) => {
    const at = Date.now();
    setActivity(prev => [
      { ...item, id: `${at}-${Math.random()}`, at },
      ...prev.filter(p => !item.text || p.text !== item.text),
    ].slice(0, MAX_ACTIVITY));
  }, []);

  /** Sends text the user copied here. False if it is waiting for the PC. */
  const sendText = useCallback((text: string): boolean => {
    rememberClip(text);
    lastLocalCopy.current = Math.floor(Date.now() / 1000);
    log({ direction: 'out', text });
    return client.current?.send(text) ?? false;
  }, [log, rememberClip]);

  const sendImage = useCallback((bytes: Uint8Array, mime: string): boolean => {
    rememberClip(bytes);
    lastLocalCopy.current = Math.floor(Date.now() / 1000);
    log({ direction: 'out', image: `data:${mime};base64,${bytesToBase64(bytes)}` });
    return client.current?.sendImage(bytes) ?? false;
  }, [log, rememberClip]);

  /* ── Bootstrap ── */
  useEffect(() => {
    (async () => {
      const storedSecret = await SecureStore.getItemAsync(IDENTITY_KEY);
      if (storedSecret) {
        setIdentity(identityFromB64(storedSecret));
      } else {
        const fresh = newIdentity();
        await SecureStore.setItemAsync(IDENTITY_KEY, secretToB64(fresh));
        setIdentity(fresh);
      }
      lastClip.current = (await SecureStore.getItemAsync(LAST_CLIP_KEY)) ?? '';
      // Before the offer: setting that is what starts the connection.
      setLastHost((await SecureStore.getItemAsync(LAST_HOST_KEY)) ?? undefined);
      const storedOffer = await SecureStore.getItemAsync(OFFER_KEY);
      if (storedOffer) {
        try { setOffer(JSON.parse(storedOffer)); }
        catch { await SecureStore.deleteItemAsync(OFFER_KEY); }
      }
    })();
  }, []);

  /* ── Accessibility service — check on mount and when app foregrounds ── */
  useEffect(() => {
    const check = async () => {
      const [acc, battery, notif] = await Promise.all([
        isAccessibilityServiceEnabled(),
        isBatteryUnrestricted(),
        isNotificationListenerEnabled(),
      ]);
      setAccessibilityEnabled(acc);
      setBatteryUnrestricted(battery);
      setNotifListenerEnabled(notif);
    };
    check();
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') check();
    });
    return () => sub.remove();
  }, []);

  /* ── Forward phone notifications to the PC via WebSocket ── */
  useEffect(() => {
    const unsubPosted = onNotificationPosted((n) => {
      client.current?.sendNotification(n);
    });
    const unsubRemoved = onNotificationRemoved((key) => {
      client.current?.sendNotificationRemoved(key);
    });
    return () => stopOrLeave(() => { unsubPosted(); unsubRemoved(); });
  }, [stopOrLeave]);

  /* ── Copies made in other apps ── */
  useEffect(() => {
    const stop = onClipboardChanged((text) => {
      if (text && client.current && hashHex(text) !== lastClip.current) sendText(text);
    });
    return () => stopOrLeave(stop);
  }, [sendText, stopOrLeave]);

  useEffect(() => {
    const stop = onClipboardImageChanged((image) => {
      const drop = () => FileSystem.deleteAsync(image.path, { idempotent: true }).catch(() => { });
      if (!client.current || Date.now() < selfWriteUntilRef.current
        || !isClipboardImage(image.mime, image.size)) { drop(); return; }

      // The native side has already copied the bytes somewhere we own, so this
      // read cannot be raced by the source app revoking its grant.
      FileSystem.readAsStringAsync(image.path, { encoding: FileSystem.EncodingType.Base64 })
        .then((b64) => {
          const bytes = base64ToBytes(b64);
          const ours = appliedImage.current;
          const size = image.mime === 'image/png' && ours ? pngSize(bytes) : null;
          // Still the image the PC sent, which Android has re-encoded.
          if (size && size.width === ours?.width && size.height === ours.height) return;
          if (hashHex(bytes) !== lastClip.current) sendImage(bytes, image.mime);
        })
        .catch(() => { /* an unreadable copy is not worth surfacing */ })
        .finally(drop);
    });
    return () => stopOrLeave(stop);
  }, [sendImage, stopOrLeave]);

  /* ── Hardware back closes a sub-screen rather than quitting the app ── */
  useEffect(() => {
    if (tab === 'home' && !scanning) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (scanning) setScanning(false);
      else setTab('home');
      return true; // handled — don't let Android pop the activity
    });
    return () => sub.remove();
  }, [tab, scanning]);

  /* ── Socket lifecycle ── */
  useEffect(() => {
    if (!offer || !identity) return;

    // Start the foreground service immediately — before the connection
    // attempt. This is the key fix: the service must be alive *before*
    // we go to the background, not only once connected. If we only start
    // it on 'connected' and then the socket drops while backgrounded,
    // the service gets stopped on the 'error' state, Android suspends the
    // JS bridge, and the scheduled reconnect never fires. By keeping the
    // service alive for the entire paired session (start here, stop only
    // on unmount/unpair), the JS thread stays warm through all reconnects.
    startBackgroundSync().then(() => updateBackgroundStatus('connecting'));

    const sync = new SyncClient(offer, identity, PHONE_NAME, {
      onStatus: (s) => {
        setStatus(s);
        if (s.state === 'connected') {
          updateBackgroundStatus('connected', s.deviceName);
        } else if (s.state === 'connecting') {
          updateBackgroundStatus('connecting');
        } else if (s.state === 'error') {
          updateBackgroundStatus('reconnecting');
        }
      },
      onHost: (host) => {
        setLastHost(host);
        SecureStore.setItemAsync(LAST_HOST_KEY, host).catch(() => { });
      },
      onQueueChange: setWaiting,
      onClip: async (text, meta) => {
        log({ direction: 'in', text });
        // Copied on the PC a while ago, and something newer was copied here.
        if (meta.replayed && meta.sentAt < lastLocalCopy.current) return;

        // Text survives the round trip byte-for-byte, so remembering it is an
        // exact guard against the write below bouncing straight back.
        rememberClip(text);
        try {
          await Clipboard.setStringAsync(text);
          showToast('Copied from your PC', 'info');
        } catch {
          showToast('Could not write to the clipboard', 'error');
        }
        // Open a fresh link from the PC, but never a backlog of them.
        const url = text.trim();
        if (!meta.replayed && /^https?:\/\//.test(url)) Linking.openURL(url).catch(() => { });
      },
      onImageClip: async (png, meta) => {
        const b64 = bytesToBase64(png);
        log({ direction: 'in', image: `data:image/png;base64,${b64}` });
        if (meta.replayed && meta.sentAt < lastLocalCopy.current) return;

        selfWriteUntilRef.current = Date.now() + SELF_WRITE_GRACE_MS;
        appliedImage.current = pngSize(png);
        rememberClip(png);
        try {
          await Clipboard.setImageAsync(b64);
          showToast('Image copied from your PC', 'info');
        } catch {
          showToast('Could not copy the image', 'error');
        }
      },
      onFileStart: (transferId, fileName, totalChunks, mimeType) => {
        fileBuffers.current.set(transferId, {
          chunks: new Map(),
          total: totalChunks,
          fileName,
          mimeType,
        });
        showToast(`Receiving ${fileName}…`, 'info');
      },
      onFileChunk: async (transferId, chunkIndex, totalChunks, data) => {
        const buf = fileBuffers.current.get(transferId);
        if (!buf) return;
        buf.chunks.set(chunkIndex, data);

        // All chunks received — reassemble and save
        if (buf.chunks.size === totalChunks) {
          const parts = Array.from({ length: totalChunks }, (_, i) => buf.chunks.get(i)!);
          const assembled = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
          let offset = 0;
          for (const part of parts) { assembled.set(part, offset); offset += part.length; }
          fileBuffers.current.delete(transferId);

          try {
            const b64 = bytesToBase64(assembled);
            // The name comes off the network, so it must stay a plain name.
            const safeName = buf.fileName.replace(/[/\\:%?#]/g, '_');
            const dest = `${FileSystem.documentDirectory}${safeName}`;
            await FileSystem.writeAsStringAsync(dest, b64, {
              encoding: FileSystem.EncodingType.Base64,
            });
            // Send ack
            client.current?.sendFileAck(transferId, true);
            log({ direction: 'in', fileName: buf.fileName, filePath: dest, mimeType: buf.mimeType });
            showToast(`${buf.fileName} saved ✓`, 'success');
          } catch (e) {
            client.current?.sendFileAck(transferId, false, String(e));
            showToast(`Failed to save ${buf.fileName}`, 'error');
          }
        }
      },
      onFileComplete: (transferId) => {
        fileBuffers.current.delete(transferId);
      },
      onNotificationDismiss: (key) => {
        // PC dismissed the mirrored notification — dismiss it on the phone too
        dismissNotification(key);
      },
    }, lastHost);
    client.current = sync;
    sync.connect();
    return () => {
      // The next screen starts its own service, so only the socket is closed.
      if (unmounting.current) { leftRunning.push(() => sync.close()); return; }
      sync.close();
      client.current = null;
      stopBackgroundSync();
    };
    // lastHost is only a starting hint; it changing must not reconnect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer, identity, showToast, log, rememberClip]);

  /* ── Send on opening the app, the one moment Android always allows a read ── */
  const isConnected = status.state === 'connected';

  const tryAutoSend = useCallback(async () => {
    if (!client.current?.connected) return;
    try {
      if (await Clipboard.hasImageAsync()) {
        const img = await Clipboard.getImageAsync({ format: 'png' });
        if (!img?.data) return;
        const ours = appliedImage.current;
        if (ours?.width === img.size.width && ours?.height === img.size.height) return;
        // The library returns a data: URL, not bare base64.
        const bytes = base64ToBytes(img.data.slice(img.data.indexOf(',') + 1));
        if (hashHex(bytes) === lastClip.current || bytes.length > MAX_IMAGE_PAYLOAD_BYTES) return;
        appliedImage.current = null;
        if (sendImage(bytes, 'image/png')) showToast('Image sent to your PC');
        return;
      }
      const text = await Clipboard.getStringAsync();
      if (!text || hashHex(text) === lastClip.current) return;
      if (sendText(text)) showToast('Sent to your PC');
    } catch { /* the clipboard is unreadable right now; the next focus retries */ }
  }, [sendImage, sendText, showToast]);

  useEffect(() => {
    if (isConnected) tryAutoSend();
  }, [isConnected, tryAutoSend]);

  useEffect(() => {
    const active = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') client.current?.wake();
    });
    // 'active' comes before the window has focus, when reads still return empty.
    const focus = AppState.addEventListener('focus', () => { tryAutoSend(); });
    return () => { active.remove(); focus.remove(); };
  }, [tryAutoSend]);

  /* ── Share sheet: text, images, documents, multi-select ── */

  /**
   * Sends one shared item. Files are read off the cache copy the native side
   * made for us, so the sender's content:// grant no longer matters.
   */
  const sendSharedItem = useCallback(async (item: SharedItem): Promise<boolean> => {
    const c = client.current;
    if (!c) return false;

    // Text and images queue themselves, so they count as handled either way.
    if (item.kind === 'text') {
      sendText(item.text);
      return true;
    }

    if (item.size > MAX_SHARE_BYTES) {
      showToast(`${item.name} is too large to send`, 'error');
      // Consumed deliberately — retrying will not make it smaller.
      return true;
    }

    try {
      const b64 = await FileSystem.readAsStringAsync(item.path, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const bytes = base64ToBytes(b64);

      // An image goes over the clipboard channel so it lands on the PC
      // clipboard ready to paste; everything else is a file transfer.
      let ok = true;
      if (isClipboardImage(item.mime, item.size)) {
        sendImage(bytes, item.mime);
      } else {
        ok = await c.sendFile(bytes, item.name, item.mime);
        if (ok) log({ direction: 'out', fileName: item.name });
      }

      if (ok) FileSystem.deleteAsync(item.path, { idempotent: true }).catch(() => { });
      return ok;
    } catch {
      showToast(`Could not read ${item.name}`, 'error');
      return true; // Unreadable is permanent — do not retry forever.
    }
  }, [log, sendImage, sendText, showToast]);

  /**
   * Sends a batch, waiting for the socket if the app was launched by the share
   * itself and the connection has not come up yet.
   */
  const handleShared = useCallback(async (items: SharedItem[]) => {
    if (!items.length) return;

    let attempts = 0;
    const queue = [...items];
    while (queue.length && attempts < 20) {
      const item = queue[0];
      if (await sendSharedItem(item)) {
        queue.shift();
        attempts = 0;
      } else {
        attempts++;
        await new Promise(r => setTimeout(r, 600));
      }
    }

    const sent = items.length - queue.length;
    if (sent > 0) {
      const what = sent === 1 ? '1 item' : `${sent} items`;
      showToast(client.current?.connected
        ? `Sent ${what} to your PC`
        : `${what} will send when your PC is back`, client.current?.connected ? 'success' : 'info');
    }
    if (queue.length) {
      showToast('Could not reach your PC — is it running?', 'error');
    }
  }, [sendSharedItem, showToast]);

  // Cold launch: whatever the share sheet queued before React was ready.
  useEffect(() => {
    drainPendingShare().then(handleShared);
  }, [handleShared]);

  // Already running: Android reuses the activity and the module emits.
  useEffect(() => onShareReceived(handleShared), [handleShared]);

  /* ── QR scan ── */
  const onScan = useCallback(async ({ data }: { data: string }) => {
    if (handledScan.current) return;
    handledScan.current = true;
    const result = parsePairingOffer(data);
    if (!result.ok) {
      setNotice(result.reason);
      setTimeout(() => { handledScan.current = false; }, 1500);
      return;
    }
    setScanning(false);
    setNotice('');
    await SecureStore.setItemAsync(OFFER_KEY, JSON.stringify(result.offer));
    setOffer(result.offer);
    handledScan.current = false;
  }, []);

  const startScanning = useCallback(async () => {
    if (!permission?.granted) {
      const granted = await requestPermission();
      if (!granted.granted) {
        setNotice('ClipLink needs the camera to scan the pairing code.');
        return;
      }
    }
    handledScan.current = false;
    setNotice('');
    setScanning(true);
  }, [permission, requestPermission]);

  const sendClipboard = useCallback(async () => {
    if (await Clipboard.hasImageAsync().catch(() => false)) {
      appliedImage.current = null;
      lastClip.current = '';
      return tryAutoSend();
    }
    const text = await Clipboard.getStringAsync();
    if (!text) return showToast('Your clipboard is empty', 'error');
    if (sendText(text)) {
      setManualSent(true);
      setTimeout(() => setManualSent(false), 1600);
    } else {
      showToast('Saved. It will send when your PC is back.', 'info');
    }
  }, [sendText, showToast, tryAutoSend]);

  const unpair = useCallback(async () => {
    await SecureStore.deleteItemAsync(OFFER_KEY);
    await SecureStore.deleteItemAsync(LAST_HOST_KEY);
    setOffer(null);
    setLastHost(undefined);
    setStatus({ state: 'idle' });
    setActivity([]);
    setWaiting(0);
    lastClip.current = '';
  }, []);

  /** Copies an activity item back to this phone's clipboard, or opens a file. */
  const reuse = useCallback(async (item: ActivityItem): Promise<boolean> => {
    try {
      if (item.filePath) {
        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
          data: await FileSystem.getContentUriAsync(item.filePath),
          type: item.mimeType,
          flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
        });
        return false;
      }
      if (item.image) {
        selfWriteUntilRef.current = Date.now() + SELF_WRITE_GRACE_MS;
        await Clipboard.setImageAsync(item.image.slice(item.image.indexOf(',') + 1));
        return true;
      }
      if (item.text) {
        await Clipboard.setStringAsync(item.text);
        return true;
      }
    } catch {
      showToast(item.filePath ? 'No app can open this file' : 'Could not copy that', 'error');
    }
    return false;
  }, [showToast]);

  /* ── Scanner screen ── */
  if (scanning) {
    return (
      <View style={S.scanRoot}>
        <StatusBar style="light" />
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={onScan}
        />
        <View style={S.scanDim} pointerEvents="none" />
        <View style={S.reticle} pointerEvents="none" />
        <View style={[S.scanOverlay, { paddingBottom: insets.bottom + 28 }]}>
          <Text style={S.scanHint}>Point at the QR code on your PC</Text>
          {!!notice && <Text style={S.errorText}>{notice}</Text>}
          <Button label="Cancel" onPress={() => setScanning(false)} />
        </View>
      </View>
    );
  }

  const updateBadge = badgeFor(updater.phase);
  const shown = activity.filter(i => direction === 'all' || i.direction === direction);

  return (
    <View style={[S.root, { paddingTop: insets.top }]}>
      <StatusBar style="light" />

      {toast && (
        <Enter
          key={toast.message}
          from={-24}
          style={[S.toast, { top: insets.top + 10 }, toast.type === 'error' && S.toastError]}
        >
          <Text style={S.toastText}>{toast.message}</Text>
        </Enter>
      )}

      <ScrollView key={tab} contentContainerStyle={S.grow1} showsVerticalScrollIndicator={false}>
        <Enter style={S.scroll}>
        {tab === 'home' && (
          <>
            <View style={S.header}>
              <Text style={S.brand}>ClipLink</Text>
              {!!updateBadge && (
                <Pressable
                  style={S.updateBadge}
                  onPress={() => setTab('settings')}
                  accessibilityRole="button"
                  accessibilityLabel="Update available"
                >
                  {updateBadge.busy
                    ? <ActivityIndicator size={12} color={C.text} />
                    : <Text style={S.updateBadgeText}>{updateBadge.label}</Text>}
                </Pressable>
              )}
            </View>

            {!offer ? (
              <Welcome notice={notice} onScan={startScanning} />
            ) : (
              <>
                <View style={S.card}>
                  <View>
                    <Text style={S.cardLabel}>Status</Text>
                    <View style={S.statusRow}>
                      <Text style={S.status} numberOfLines={1}>{statusTitle(status)}</Text>
                      {status.state === 'connecting'
                        ? <ActivityIndicator size="small" color={C.muted} />
                        : <View style={[S.dot, { backgroundColor: isConnected ? C.green : C.danger }]} />}
                    </View>
                    <Text style={S.body}>{statusDetail(status, offer)}</Text>
                    {!isConnected && waiting > 0 && (
                      <Text style={S.waiting}>
                        {waiting === 1 ? '1 copy is' : `${waiting} copies are`} waiting to send
                      </Text>
                    )}
                  </View>

                  {confirmUnpair ? (
                    <>
                      <Text style={S.confirm}>
                        Disconnect from {offer.deviceName}? You&apos;ll need to scan a new code to
                        pair again.
                      </Text>
                      <View style={S.btnRow}>
                        <Button
                          kind="danger"
                          label="Disconnect"
                          style={S.grow}
                          onPress={() => { setConfirmUnpair(false); unpair(); }}
                        />
                        <Button
                          kind="outline"
                          label="Keep paired"
                          style={S.grow}
                          onPress={() => setConfirmUnpair(false)}
                        />
                      </View>
                    </>
                  ) : (
                    <View style={S.actions}>
                      <RoundAction
                        icon={manualSent ? 'check' : 'send'}
                        label={manualSent ? 'Sent' : 'Send copy'}
                        onPress={sendClipboard}
                      />
                      <RoundAction
                        icon="refresh"
                        label="Reconnect"
                        busy={status.state === 'connecting'}
                        onPress={() => {
                          client.current?.wake();
                          if (isConnected) showToast('Already connected', 'info');
                        }}
                      />
                      <RoundAction icon="scan" label="New code" onPress={startScanning} />
                      <RoundAction icon="unlink" label="Disconnect" onPress={() => setConfirmUnpair(true)} />
                    </View>
                  )}
                  {!!notice && <Text style={S.errorText}>{notice}</Text>}
                </View>

                {(!accessibilityEnabled || !batteryUnrestricted) && (
                  <View style={S.section}>
                    <SectionHead title="Finish setup" />
                    <View style={S.card}>
                      {!accessibilityEnabled && (
                        <SetupRow
                          title="Send copies from any app"
                          detail="Without this, copies only send while ClipLink is open. Turn on ClipLink under Accessibility. If the switch is greyed out, open App info, tap the three dots, then Allow restricted settings."
                          onPress={openAccessibilitySettings}
                        />
                      )}
                      {!batteryUnrestricted && (
                        <SetupRow
                          title="Stay connected in the background"
                          detail="Stops Android closing ClipLink to save battery when you leave it."
                          onPress={requestBatteryUnrestricted}
                        />
                      )}
                    </View>
                  </View>
                )}

                <DeviceCard name={offer.deviceName} address={lastHost ?? offer.host} online={isConnected} />

                <View style={S.section}>
                  <SectionHead
                    title="Recent"
                    action={activity.length > RECENT ? 'View all' : undefined}
                    onAction={() => setTab('history')}
                  />
                  <ActivityList
                    items={activity.slice(0, RECENT)}
                    onPress={reuse}
                    empty="Nothing yet. Copy something on your PC to try it."
                  />
                </View>

                {!notifListenerEnabled && (
                  <View style={S.section}>
                    <SectionHead title="Optional" />
                    <View style={S.card}>
                      <SetupRow
                        title="Show notifications on your PC"
                        detail="They cross your network unencrypted, so use this on networks you trust."
                        onPress={openNotificationListenerSettings}
                      />
                    </View>
                  </View>
                )}
              </>
            )}
          </>
        )}

        {tab === 'history' && (
          <>
            <Text style={S.pageTitle}>History</Text>
            {activity.length > 0 && (
              <Pills options={DIRECTIONS} value={direction} onChange={setDirection} />
            )}
            <ActivityList
              items={shown}
              onPress={reuse}
              empty={activity.length ? 'Nothing here yet.' : 'What you copy on either device shows up here.'}
            />
          </>
        )}

        {tab === 'settings' && (
          <>
            <Text style={S.pageTitle}>Settings</Text>
            <SettingsScreen updater={updater} />
          </>
        )}
        </Enter>
      </ScrollView>

      <View style={[S.tabBar, { paddingBottom: insets.bottom }]} accessibilityRole="tablist">
        {TABS.map(t => (
          <Pressable
            key={t.id}
            style={S.tab}
            onPress={() => setTab(t.id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === t.id }}
          >
            <Icon name={t.icon} size={22} color={tab === t.id ? C.mint : C.muted} />
            <Text style={[S.tabText, tab === t.id && S.tabTextOn]}>{t.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** Shown until a PC is paired. */
function Welcome({ notice, onScan }: { notice: string; onScan: () => void }) {
  return (
    <View style={S.welcome}>
      <View style={S.art} importantForAccessibility="no-hide-descendants">
        <ArtCard label="Your PC" icon="laptop" gradient={DEEP_GRADIENT} style={S.artBack} />
        <ArtCard label="Your phone" icon="phone" gradient={LIVE_GRADIENT} style={S.artFront} />
      </View>
      <Text style={S.headline}>Copy here.{'\n'}Paste there.</Text>
      <Text style={S.lead}>
        Open ClipLink on your PC, go to Devices, choose Pair device, then scan the code it shows.
        Everything stays on your own network.
      </Text>
      {!!notice && <Text style={S.errorText}>{notice}</Text>}
      <Button label="Scan pairing code" icon="arrow" onPress={onScan} />
    </View>
  );
}

function ArtCard({ label, icon, gradient, style }: {
  label: string; icon: IconName; gradient: string; style: object;
}) {
  return (
    <View style={[S.artCard, { experimental_backgroundImage: gradient }, style]}>
      <Icon name={icon} size={28} color="#07201c" />
      <Text style={S.artLabel}>{label}</Text>
    </View>
  );
}

function SetupRow({ title, detail, onPress }: { title: string; detail: string; onPress: () => void }) {
  return (
    <View style={S.setupRow}>
      <View style={S.grow}>
        <Text style={S.setupTitle}>{title}</Text>
        <Text style={S.setupDetail}>{detail}</Text>
      </View>
      <Pressable
        style={S.enable}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`Enable: ${title}`}
      >
        <Text style={S.enableText}>Enable</Text>
      </Pressable>
    </View>
  );
}

/* ── Helpers ── */

/** The header pill, or null when there is no newer version to act on. */
function badgeFor(phase: Updater['phase']): { label: string; busy: boolean } | null {
  switch (phase.kind) {
    case 'available': return { label: `v${phase.update.version}`, busy: false };
    case 'downloading': return { label: '', busy: true };
    case 'ready': return { label: 'Install', busy: false };
    default: return null;
  }
}

function statusTitle(status: Status): string {
  switch (status.state) {
    case 'connected': return 'Connected';
    case 'connecting': return 'Connecting';
    case 'error': return 'Not connected';
    default: return 'Starting';
  }
}

function statusDetail(status: Status, offer: PairingOffer): string {
  switch (status.state) {
    case 'connected': return `What you copy on ${offer.deviceName} appears here automatically.`;
    case 'connecting': return `Looking for ${offer.deviceName} at ${status.host}`;
    case 'error': return [status.message, status.detail].filter(Boolean).join(' ');
    default: return `Paired with ${offer.deviceName}`;
  }
}

/* ── Styles ── */

const S = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.void },
  grow1: { flexGrow: 1 },
  scroll: { padding: 18, paddingBottom: 32, gap: 24, flexGrow: 1 },
  grow: { flex: 1 },

  toast: {
    position: 'absolute', left: 18, right: 18, zIndex: 100, elevation: 8,
    backgroundColor: C.raised, borderRadius: 12, borderWidth: 1, borderColor: C.edge, padding: 14,
  },
  toastError: { backgroundColor: C.dangerBg },
  toastText: { fontSize: 14, fontWeight: '500', textAlign: 'center' },

  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 40 },
  brand: { fontSize: 22, fontWeight: '600', letterSpacing: -0.4 },
  updateBadge: {
    borderWidth: 1, borderColor: C.edge, borderRadius: 12, minHeight: 40, minWidth: 44,
    paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center',
  },
  updateBadgeText: { fontSize: 14, fontWeight: '500' },
  pageTitle: { fontSize: 30, fontWeight: '600', letterSpacing: -0.6, marginTop: 4 },

  card: { borderRadius: 16, borderWidth: 1, borderColor: C.edge, padding: 18, gap: 20 },
  cardLabel: { fontSize: 16, fontWeight: '500' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 2, marginBottom: 6 },
  status: { flexShrink: 1, fontSize: 30, fontWeight: '500', letterSpacing: -0.6 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  body: { color: C.muted, fontSize: 14, lineHeight: 20 },
  confirm: { fontSize: 14, lineHeight: 20 },
  waiting: { color: C.amber, fontSize: 14, fontWeight: '500', marginTop: 8 },
  actions: { flexDirection: 'row', gap: 4 },
  btnRow: { flexDirection: 'row', gap: 10 },
  errorText: { color: C.danger, fontSize: 14, lineHeight: 20 },
  section: { gap: 10 },

  setupRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  setupTitle: { fontSize: 15, fontWeight: '500' },
  setupDetail: { color: C.muted, fontSize: 13, lineHeight: 18, marginTop: 3 },
  enable: { backgroundColor: C.mint, borderRadius: 22, minHeight: 44, paddingHorizontal: 18, justifyContent: 'center' },
  enableText: { color: C.onMint, fontSize: 14, fontWeight: '600' },

  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderTopColor: C.edge, backgroundColor: C.void },
  tab: { flex: 1, height: 60, alignItems: 'center', justifyContent: 'center', gap: 4 },
  tabText: { color: C.muted, fontSize: 12, fontWeight: '500' },
  tabTextOn: { color: C.mint },

  welcome: { flex: 1, justifyContent: 'flex-end', gap: 16 },
  art: { flexGrow: 1, flexShrink: 1, minHeight: 300, marginHorizontal: -18, overflow: 'hidden' },
  artCard: {
    position: 'absolute', width: 290, height: 178, borderRadius: 18, padding: 18,
    justifyContent: 'space-between',
  },
  artFront: { top: 34, right: -26, transform: [{ rotate: '-14deg' }] },
  artBack: { top: 142, left: -30, paddingLeft: 52, transform: [{ rotate: '9deg' }] },
  artLabel: { color: '#07201c', fontSize: 17, fontWeight: '600' },
  headline: { fontSize: 40, lineHeight: 44, fontWeight: '600', letterSpacing: -1 },
  lead: { color: C.muted, fontSize: 15, lineHeight: 22, marginBottom: 6 },

  /* Scanner */
  scanRoot: { flex: 1, backgroundColor: '#000' },
  scanDim: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.55)' },
  reticle: {
    position: 'absolute', top: '26%', left: '12%', width: '76%', aspectRatio: 1,
    borderRadius: 24, borderWidth: 2.5, borderColor: C.mint,
  },
  scanOverlay: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: 28, gap: 14 },
  scanHint: { fontSize: 17, fontWeight: '600', textAlign: 'center' },
});
