import { useCallback, useEffect, useMemo, useState } from 'react';
import { styleFor } from './notifApps';
import {
  ArrowLeft,
  Bell,
  Check,
  Clipboard,
  File,
  HardDrive,
  History,
  Keyboard,
  Laptop,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Settings,
  Smartphone,
  Trash2,
  Unlink,
  Wifi,
  WifiOff,
  X,
  ZapOff,
} from 'lucide-react';
import {
  loadToastPrefs,
  saveToastPrefs,
  TOAST_POSITIONS,
  TOAST_DURATIONS,
  type ToastPrefs,
} from './toastPrefs';
import { publishToastPrefs } from './Toasts';
import ClipboardPage from './ClipboardPage';
import { QRCodeSVG } from 'qrcode.react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import {
  formatBytes, mergeClip, timeAgo,
  type ClipEntry, type FileReceived, type Pairing, type PairedDevice,
  type PhoneNotification, type SettingsView, type SyncStatus,
} from './types';

const placeholder: Pairing = {
  deviceId: '',
  deviceName: 'This PC',
  host: '—',
  port: 47123,
  nonce: '',
  publicKey: '',
  expiresAt: 0,
};

const TABS = [
  { id: 'clipboard', label: 'Clipboard', icon: Clipboard },
  { id: 'devices', label: 'Devices', icon: Smartphone },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'files', label: 'Files', icon: File },
  { id: 'settings', label: 'Settings', icon: Settings },
] as const;

type PairingPhase = 'idle' | 'scanning' | 'done';

function accelerator(e: React.KeyboardEvent): string | null {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  const code = e.code;
  let key = '';
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F[0-9]{1,2}$/.test(code)) key = code;
  else if (code === 'Space') key = 'Space';
  else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Insert', 'Delete'].includes(code)) key = code;
  if (!key || mods.length === 0) return null;
  return [...mods, key].join('+');
}

function prettyKeys(hotkey: string): string[] {
  return hotkey.split('+').map(p =>
    p === 'CommandOrControl' ? 'Ctrl' : p === 'Super' ? 'Win' : p,
  );
}

/** Matches `notif-out` in styles.css. */
const NOTIF_EXIT_MS = 240;

function NotificationRow({ n, leaving, onDismiss }: {
  n: PhoneNotification; leaving: boolean; onDismiss: () => void;
}) {
  const app = styleFor(n);
  const Icon = app.icon;
  return (
    <li
      className={`notif-row${leaving ? ' leaving' : ''}`}
      style={{ '--app-accent': app.accent, '--app-ink': app.ink } as React.CSSProperties}
    >
      <span className="disc" aria-hidden="true"><Icon size={19} /></span>
      <div className="notif-body">
        <div className="notif-top">
          <span>{n.appName || app.label}</span>
          <span>{timeAgo(Math.floor(n.postedAt / 1000))}</span>
        </div>
        <span className="notif-title">{n.title}</span>
        {n.text && <span className="notif-text">{n.text}</span>}
      </div>
      <button
        className="icon-btn"
        title="Dismiss on phone"
        onClick={onDismiss}
        aria-label="Dismiss notification on phone"
      >
        <X size={15} />
      </button>
    </li>
  );
}

export default function App() {
  const [pairing, setPairing] = useState(placeholder);
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('clipboard');
  const [history, setHistory] = useState<ClipEntry[]>([]);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [toastPrefs, setToastPrefs] = useState<ToastPrefs>(loadToastPrefs);
  const [update, setUpdate] = useState('');
  const [copied, setCopied] = useState('');
  const [recording, setRecording] = useState(false);
  const [hotkeyError, setHotkeyError] = useState('');
  const [startupError, setStartupError] = useState('');
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmUnpair, setConfirmUnpair] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<PhoneNotification[]>([]);
  const [leavingKeys, setLeavingKeys] = useState<ReadonlySet<string>>(new Set());
  const [sync, setSync] = useState<SyncStatus>({ online: [], pending: [] });
  const [tooLarge, setTooLarge] = useState<Set<string>>(new Set());
  const [dropping, setDropping] = useState(false);
  const [sendResult, setSendResult] = useState('');
  const [filesReceived, setFilesReceived] = useState<FileReceived[]>([]);

  // Pairing flow state
  const [pairingPhase, setPairingPhase] = useState<PairingPhase>('idle');
  const [justPaired, setJustPaired] = useState<PairedDevice | null>(null);

  const payload = useMemo(() => JSON.stringify({ app: 'ClipLink', version: 1, ...pairing }), [pairing]);
  const secondsLeft = pairing.expiresAt ? pairing.expiresAt - now : 0;
  const expired = pairing.expiresAt > 0 && secondsLeft <= 0;
  const paired = settings?.pairedDevices ?? [];
  const online = paired.filter(d => sync.online.includes(d.deviceId));
  const connected = online.length > 0;
  const pending = useMemo(() => new Set(sync.pending), [sync.pending]);
  const status = connected
    ? { title: 'Connected', detail: online.map(d => d.deviceName).join(', ') }
    : paired.length
      ? { title: 'Phone not connected', detail: pending.size ? `${pending.size} waiting to send` : 'Copies will wait for it' }
      : { title: 'No phone paired', detail: 'Pair one to start syncing' };

  const refreshPairing = useCallback(() => { invoke<Pairing>('create_pairing').then(setPairing).catch(() => { }); }, []);
  const refreshSettings = useCallback(() => { invoke<SettingsView>('get_settings').then(setSettings).catch(() => { }); }, []);

  useEffect(() => { if (expired) refreshPairing(); }, [expired, refreshPairing]);

  useEffect(() => {
    refreshPairing();
    refreshSettings();
    invoke<ClipEntry[]>('get_history').then(setHistory).catch(() => { });
    invoke<SyncStatus>('get_sync_status').then(setSync).catch(() => { });
    // Someone with nothing paired needs the pairing page, not an empty list.
    invoke<SettingsView>('get_settings')
      .then(s => { if (!s.pairedDevices.length) setTab('devices'); })
      .catch(() => { });

    const stopClip = listen<ClipEntry>('clip', e => {
      setHistory(prev => mergeClip(prev, e.payload, 500));
    });
    const stopTooLarge = listen<string>('clip_too_large', e => {
      setTooLarge(prev => new Set(prev).add(e.payload));
    });
    const stopSync = listen<SyncStatus>('sync_status', e => {
      setSync(e.payload);
      refreshSettings();
    });

    const stopPaired = listen<PairedDevice>('device_paired', e => {
      refreshSettings();
      setJustPaired(e.payload);
      setPairingPhase('done');
      setTimeout(() => {
        setPairingPhase('idle');
        setJustPaired(null);
      }, 2500);
    });

    // Refresh when a device is unpaired or renamed from settings
    const stopUnpaired = listen<string>('device_unpaired', () => refreshSettings());
    const stopChanged = listen<void>('settings_changed', () => refreshSettings());

    // Phone notifications mirrored to PC
    const stopNotif = listen<PhoneNotification>('phone_notification', e => {
      setNotifications(prev => {
        // Deduplicate by key
        const filtered = prev.filter(n => n.key !== e.payload.key);
        return [e.payload, ...filtered].slice(0, 50);
      });
    });

    // Files received from phone
    const stopFile = listen<FileReceived>('file_received', e => {
      setFilesReceived(prev => [e.payload, ...prev].slice(0, 20));
    });

    const tick = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);

    return () => {
      stopClip.then(fn => fn());
      stopTooLarge.then(fn => fn());
      stopSync.then(fn => fn());
      stopPaired.then(fn => fn());
      stopUnpaired.then(fn => fn());
      stopChanged.then(fn => fn());
      stopNotif.then(fn => fn());
      stopFile.then(fn => fn());
      clearInterval(tick);
    };
  }, [refreshPairing, refreshSettings]);

  // Files dropped anywhere on the window go to the phone.
  useEffect(() => {
    let stop: Promise<() => void> | undefined;
    try {
      stop = getCurrentWebview().onDragDropEvent(async ({ payload }) => {
        setDropping(payload.type === 'enter' || payload.type === 'over');
        if (payload.type !== 'drop' || !payload.paths.length) return;
        setTab('files');
        setSendResult('Sending…');
        try {
          for (const path of payload.paths) await invoke('send_file', { path });
          setSendResult(payload.paths.length === 1
            ? 'File sent to your phone.'
            : `${payload.paths.length} files sent to your phone.`);
        } catch (err) {
          setSendResult(String(err));
        }
      });
    } catch { /* running in a plain browser */ }
    return () => { stop?.then(fn => fn()); };
  }, []);

  function openPairingScreen() {
    refreshPairing();
    setPairingPhase('scanning');
  }

  function closePairingScreen() {
    setPairingPhase('idle');
  }

  async function checkUpdate() {
    setUpdate('Checking…');
    try {
      const u = await check();
      if (!u) return setUpdate('ClipLink is up to date.');
      setUpdate(`Downloading ${u.version}…`);
      await u.downloadAndInstall();
      await relaunch();
    } catch (e) {
      setUpdate(`Could not reach the update server. ${String(e)}`);
    }
  }

  async function copyBack(entry: ClipEntry) {
    try {
      await invoke('copy_entry', { id: entry.id });
      setCopied(entry.id);
      setTimeout(() => setCopied(c => (c === entry.id ? '' : c)), 1400);
    } catch { /* backend surfaces its own failure */ }
  }

  async function togglePin(entry: ClipEntry) {
    await invoke(entry.pinned ? 'unpin_entry' : 'pin_entry', { id: entry.id }).catch(() => { });
    invoke<ClipEntry[]>('get_history').then(setHistory).catch(() => { });
  }

  async function deleteEntry(entry: ClipEntry) {
    await invoke('delete_entry', { id: entry.id }).catch(() => { });
    setHistory(prev => prev.filter(c => c.id !== entry.id));
  }

  async function captureHotkey(e: React.KeyboardEvent) {
    e.preventDefault();
    const combo = accelerator(e);
    if (!combo) return;
    setRecording(false);
    setHotkeyError('');
    try {
      await invoke('set_hotkey', { hotkey: combo });
      setSettings(s => s ? { ...s, hotkey: combo } : s);
    } catch (err) {
      setHotkeyError(String(err));
    }
  }

  // ─── New feature commands ────────────────────────────────────────────────

  async function toggleStartup(enabled: boolean) {
    setStartupError('');
    try {
      await invoke('set_launch_at_startup', { enabled });
    } catch (err) {
      setStartupError(String(err));
    }
    // Re-read instead of assuming the click won. get_settings reports the state
    // Windows is actually in, so a write that failed leaves the toggle showing
    // the truth rather than the intention.
    refreshSettings();
  }

  async function changeHistoryLimit(limit: number) {
    try {
      await invoke('set_history_limit', { limit });
      setSettings(s => s ? { ...s, historyLimit: limit } : s);
      setHistory(h => h.slice(0, limit));
    } catch { /* silently ignore */ }
  }

  /**
   * Writes toast preferences and tells the toast window, which lives in its own
   * webview and would otherwise keep the old values until the next launch.
   */
  function changeToastPrefs(patch: Partial<ToastPrefs>) {
    setToastPrefs(prev => {
      const next = { ...prev, ...patch };
      saveToastPrefs(next);
      publishToastPrefs(next);
      return next;
    });
  }

  async function doClearHistory() {
    try {
      await invoke('clear_history');
      setHistory([]);
    } catch { /* silently ignore */ }
  }

  async function dismissPhoneNotification(key: string) {
    try {
      await invoke('dismiss_phone_notification', { key });
      removeNotifications([key]);
    } catch { /* silently ignore */ }
  }

  /** Lets the rows close before they go. */
  function removeNotifications(keys: string[]) {
    setLeavingKeys(prev => new Set([...prev, ...keys]));
    setTimeout(() => {
      setNotifications(prev => prev.filter(n => !keys.includes(n.key)));
      setLeavingKeys(prev => new Set([...prev].filter(k => !keys.includes(k))));
    }, NOTIF_EXIT_MS);
  }

  function clearNotifications() {
    removeNotifications(notifications.map(n => n.key));
  }

  async function doUnpairDevice(deviceId: string) {
    try {
      await invoke('unpair_device', { deviceId });
      refreshSettings();
    } catch { /* silently ignore */ }
  }

  function startRename(d: PairedDevice) {
    setConfirmUnpair(null);
    setRenamingId(d.deviceId);
    setRenameValue(d.deviceName);
  }

  async function doRenameDevice(deviceId: string) {
    const trimmed = renameValue.trim();
    if (!trimmed) { setRenamingId(null); return; }
    try {
      await invoke('rename_device', { deviceId, name: trimmed });
      setRenamingId(null);
      refreshSettings();
    } catch { /* silently ignore */ }
  }

  // ─── Pairing overlay ─────────────────────────────────────────────────────
  const showPairingModal = pairingPhase !== 'idle';

  return (
    <>
      {dropping && (
        <div className="drop-hint" aria-hidden="true">
          {connected ? 'Drop to send to your phone' : 'Connect your phone to send files'}
        </div>
      )}
      <div className="app">

        {/* ── Sidebar rail ── */}
        <nav className="rail">
          <div className="wordmark">
            <img src="/icon.png" alt="" width={22} height={22} />
            ClipLink
          </div>

          <div className="rail-nav">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                className={tab === id ? 'active' : ''}
                onClick={() => { setTab(id); if (id !== 'devices') closePairingScreen(); }}
                aria-current={tab === id ? 'page' : undefined}
              >
                <Icon size={15} />
                {label}
              </button>
            ))}
          </div>

          <button
            className={`rail-status ${connected ? 'on' : ''}`}
            onClick={() => setTab('devices')}
          >
            <span>
              {status.title}
              {connected ? <Wifi size={16} aria-hidden="true" /> : <WifiOff size={16} aria-hidden="true" />}
            </span>
            <strong>{status.detail}</strong>
          </button>
        </nav>

        {/* ── Main content ── */}
        <main>

          {/* ════ PAIRING MODAL ════ */}
          {tab === 'devices' && showPairingModal && (
            <div className="pairing-modal" aria-modal="true">

              {/* Back button — hidden when done */}
              {pairingPhase !== 'done' && (
                <button className="pairing-back" onClick={closePairingScreen}>
                  <ArrowLeft size={16} />
                  Back
                </button>
              )}

              {pairingPhase === 'done' ? (
                /* ── Success state ── */
                <div className="pairing-success">
                  <div className="pairing-success-icon">
                    <Check size={32} strokeWidth={2.5} />
                  </div>
                  <h2 className="pairing-success-title">Device connected!</h2>
                  <p className="pairing-success-sub">
                    {justPaired?.deviceName ?? 'Your phone'} is now linked.
                  </p>
                </div>
              ) : (
                /* ── QR state ── */
                <div className="pairing-content">
                  <p className="pairing-label">
                    Scan with the ClipLink app
                  </p>

                  {/* QR code */}
                  <div className={`pairing-qr ${expired ? 'stale' : ''}`}>
                    <QRCodeSVG value={payload} size={220} bgColor="#ffffff" fgColor="#0b0f0d" level="M" />
                  </div>

                  <div className="pairing-timer">
                    {expired
                      ? <span className="pairing-expired">Code expired —</span>
                      : secondsLeft > 0
                        ? `Expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`
                        : '\u00a0'}
                    {expired && (
                      <button className="pairing-refresh-btn" onClick={refreshPairing}>
                        <RefreshCw size={12} /> Refresh
                      </button>
                    )}
                  </div>

                  <ol className="pairing-steps">
                    <li>Put your phone on the same Wi-Fi as this PC.</li>
                    <li>Open ClipLink on the phone and tap Scan pairing code.</li>
                  </ol>
                </div>
              )}
            </div>
          )}

          {/* ════ DEVICES TAB — empty state (centred, full area) ════ */}
          {tab === 'devices' && !showPairingModal && !settings?.pairedDevices.length && (
            <div className="devices-empty">
              <div className="pair-art" aria-hidden="true">
                <div className="pair-art-pc"><Laptop size={24} />Your PC</div>
                <div className="pair-art-phone"><Smartphone size={24} />Your phone</div>
              </div>
              <h2 className="devices-empty-title">Pair your phone</h2>
              <p className="devices-empty-sub">
                Copy on one device and paste on the other. Everything stays on your own network.
              </p>
              <button className="btn btn-primary devices-empty-cta" onClick={openPairingScreen}>
                <Smartphone size={15} />
                Connect a device
              </button>
            </div>
          )}

          {/* ════ DEVICES TAB — device list ════ */}
          {tab === 'devices' && !showPairingModal && !!settings?.pairedDevices.length && (
            <section className="page">
              <header className="page-head page-head-row">
                <div>
                  <h1>Devices</h1>
                  <p>
                    {connected
                      ? 'Copies sync as you make them.'
                      : 'Your phone reconnects by itself when it is on the same network.'}
                  </p>
                </div>
                <button className="btn btn-primary" onClick={openPairingScreen}>
                  <Plus size={14} />
                  Pair device
                </button>
              </header>

              <ul className="dev-list">
                {settings.pairedDevices.map(d => {
                  const online = sync.online.includes(d.deviceId);
                  const renaming = renamingId === d.deviceId;
                  const confirming = confirmUnpair === d.deviceId;

                  return (
                    <li key={d.deviceId} className={`device-card ${online ? 'online' : ''}`}>
                      <div className="device-top">
                        {renaming ? (
                          <input
                            className="dev-rename"
                            value={renameValue}
                            autoFocus
                            maxLength={40}
                            aria-label="Device name"
                            onChange={e => setRenameValue(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') doRenameDevice(d.deviceId);
                              if (e.key === 'Escape') setRenamingId(null);
                            }}
                            onBlur={() => doRenameDevice(d.deviceId)}
                          />
                        ) : (
                          <button
                            className="dev-name"
                            title="Double-click to rename"
                            onDoubleClick={() => startRename(d)}
                          >
                            {d.deviceName}
                          </button>
                        )}
                        {online ? <Wifi size={22} aria-hidden="true" /> : <WifiOff size={22} aria-hidden="true" />}
                      </div>

                      <div className="device-bottom">
                        <span className="device-facts">
                          <span>
                            {online ? 'Connected' : d.lastSeen ? `Last connected ${timeAgo(d.lastSeen)}` : 'Never connected'}
                          </span>
                          {d.lastHost && !confirming && <strong>{d.lastHost}</strong>}
                        </span>
                        {confirming ? (
                          <div className="dev-confirm">
                              <button
                              className="btn btn-danger"
                              onClick={() => { doUnpairDevice(d.deviceId); setConfirmUnpair(null); }}
                            >
                              Disconnect
                            </button>
                            <button className="btn" onClick={() => setConfirmUnpair(null)}>
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="dev-actions">
                            <button
                              className="icon-btn"
                              onClick={() => startRename(d)}
                              title="Rename device"
                              aria-label={`Rename ${d.deviceName}`}
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              className="icon-btn danger"
                              onClick={() => setConfirmUnpair(d.deviceId)}
                              title="Disconnect device"
                              aria-label={`Disconnect ${d.deviceName}`}
                            >
                              <Unlink size={13} />
                            </button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>

              <p className="dev-hint">
                Double-click a name to rename it. After disconnecting, you&apos;ll need to scan a
                new code to pair it again.
              </p>
            </section>
          )}

          {/* ════ CLIPBOARD TAB ════ */}
          {tab === 'clipboard' && (
            <ClipboardPage
              history={history}
              thisDevice={pairing.deviceId}
              pending={pending}
              tooLarge={tooLarge}
              copiedId={copied}
              shortcut={settings ? prettyKeys(settings.hotkey) : []}
              onCopy={copyBack}
              onPin={togglePin}
              onDelete={deleteEntry}
            />
          )}

          {/* ════ NOTIFICATIONS TAB ════ */}
          {tab === 'notifications' && (
            <section className="page">
              <header className="page-head page-head-row">
                <div>
                  <h1>Notifications</h1>
                  <p>Mirrored from your phone in real time.</p>
                </div>
                {notifications.length > 0 && (
                  <button className="btn" onClick={clearNotifications}>
                    <Trash2 size={13} /> Clear all
                  </button>
                )}
              </header>

              {notifications.length === 0 ? (
                <div className="empty">
                  <p>Notifications from your phone will appear here once the app is granted Notification access.</p>
                </div>
              ) : (
                <ul className="clips notif-list">
                  {notifications.map(n => (
                    <NotificationRow
                      key={n.key}
                      n={n}
                      leaving={leavingKeys.has(n.key)}
                      onDismiss={() => dismissPhoneNotification(n.key)}
                    />
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* ════ FILES TAB ════ */}
          {tab === 'files' && (
            <section className="page">
              <header className="page-head page-head-row">
                <div>
                  <h1>Files</h1>
                  <p>
                    Drop files on this window to send them to your phone. Files from your phone
                    are saved in Downloads.
                  </p>
                  {sendResult && <p role="status">{sendResult}</p>}
                </div>
                {filesReceived.length > 0 && (
                  <button className="btn" onClick={() => setFilesReceived([])}>
                    <Trash2 size={13} /> Clear list
                  </button>
                )}
              </header>

              {filesReceived.length === 0 ? (
                <div className="empty">
                  <p>To send a file here, share it to ClipLink from any app on your phone.</p>
                </div>
              ) : (
                <ul className="rows-list">
                  {filesReceived.map((f, i) => (
                    <li key={i} className="row">
                      <button
                        className="row-main"
                        onClick={() => invoke('open_path', { path: f.path }).catch(() => { })}
                      >
                        <span className="disc" aria-hidden="true"><File size={18} /></span>
                        <span className="row-body">
                          <span className="row-text">{f.fileName}</span>
                          <span className="row-meta">
                            <span>{f.deviceName}</span>
                            <span>{formatBytes(f.size)}</span>
                          </span>
                        </span>
                        <span className="row-hint">Open</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* ════ SETTINGS TAB ════ */}
          {tab === 'settings' && (
            <section className="page">
              <header className="page-head">
                <h1>Settings</h1>
              </header>

              {/* Launch at startup */}
              <div className="panel setting">
                <div>
                  <h2 className="setting-label">
                    <Power size={14} />
                    Launch at startup
                  </h2>
                  <p className="muted" style={{ fontSize: 13 }}>
                    Start ClipLink automatically when Windows boots.
                  </p>
                  {startupError && <p className="error">{startupError}</p>}
                </div>
                <button
                  className={`toggle ${settings?.launchAtStartup ? 'on' : ''}`}
                  onClick={() => toggleStartup(!settings?.launchAtStartup)}
                  aria-pressed={settings?.launchAtStartup}
                  aria-label="Toggle launch at startup"
                >
                  <span className="toggle-thumb" />
                </button>
              </div>

              {/* Hotkey */}
              <div className="panel setting">
                <div>
                  <h2 className="setting-label">
                    <Keyboard size={14} />
                    Quick panel shortcut
                  </h2>
                  <p className="muted" style={{ fontSize: 13 }}>
                    Opens the compact overlay over whatever you are doing.
                  </p>
                </div>
                <button
                  className={`hotkey ${recording ? 'recording' : ''}`}
                  onClick={() => { setRecording(true); setHotkeyError(''); }}
                  onBlur={() => setRecording(false)}
                  onKeyDown={recording ? captureHotkey : undefined}
                  aria-label="Hotkey picker"
                >
                  {recording
                    ? 'Press keys…'
                    : settings
                      ? prettyKeys(settings.hotkey).map(k => <kbd key={k}>{k}</kbd>)
                      : '—'}
                </button>
                {hotkeyError && <p className="error">{hotkeyError}</p>}
                <p className="muted note">Win+K and Win+V are reserved by Windows.</p>
              </div>

              {/* History limit */}
              <div className="panel setting setting-col">
                <div className="setting-row-top">
                  <div>
                    <h2 className="setting-label">
                      <History size={14} />
                      Clipboard history size
                    </h2>
                    <p className="muted" style={{ fontSize: 13 }}>
                      How many items to keep. Current:{' '}
                      <strong style={{ color: 'var(--text)' }}>{settings?.historyLimit ?? 50}</strong>
                    </p>
                  </div>
                  <button
                    className="btn"
                    onClick={doClearHistory}
                    title="Clear all clipboard history"
                  >
                    <Trash2 size={13} />
                    Clear history
                  </button>
                </div>
                <input
                  type="range"
                  className="range-slider"
                  min={10} max={500} step={10}
                  value={settings?.historyLimit ?? 50}
                  onChange={e => changeHistoryLimit(Number(e.target.value))}
                  aria-label="History limit"
                />
                <div className="range-labels">
                  <span>10</span><span>250</span><span>500</span>
                </div>
              </div>

              {/* Desktop notifications */}
              <div className="panel setting setting-col">
                <div className="setting-row-top">
                  <div>
                    <h2 className="setting-label">
                      <Bell size={14} />
                      Desktop notifications
                    </h2>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Pop up when your phone sends a notification, a file arrives,
                      or a link is copied across.
                    </p>
                  </div>
                  <button
                    className={`toggle ${toastPrefs.enabled ? 'on' : ''}`}
                    onClick={() => changeToastPrefs({ enabled: !toastPrefs.enabled })}
                    aria-pressed={toastPrefs.enabled}
                    aria-label="Toggle desktop notifications"
                  >
                    <span className="toggle-thumb" />
                  </button>
                </div>

                {toastPrefs.enabled && (
                  <>
                    <div className="toast-pref">
                      <span className="toast-pref__label">Position</span>
                      <div className="pos-grid" role="radiogroup" aria-label="Notification position">
                        {TOAST_POSITIONS.map(p => (
                          <button
                            key={p.value}
                            role="radio"
                            aria-checked={toastPrefs.position === p.value}
                            className={`pos-cell ${toastPrefs.position === p.value ? 'on' : ''}`}
                            onClick={() => changeToastPrefs({ position: p.value })}
                            title={p.label}
                          >
                            <span className="pos-dot" />
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="toast-pref">
                      <span className="toast-pref__label">Show for</span>
                      <div className="seg">
                        {TOAST_DURATIONS.map(secs => (
                          <button
                            key={secs}
                            className={`seg-item ${toastPrefs.durationMs === secs * 1000 ? 'on' : ''}`}
                            onClick={() => changeToastPrefs({ durationMs: secs * 1000 })}
                          >
                            {secs}s
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Updates */}
              <div className="panel setting">
                <div>
                  <h2 className="setting-label">
                    <RefreshCw size={14} />
                    Updates
                  </h2>
                  <p className="muted" style={{ fontSize: 13 }}>
                    ClipLink installs signed releases from GitHub automatically.
                  </p>
                </div>
                <button className="btn" onClick={checkUpdate}>
                  <RefreshCw size={13} />
                  Check now
                </button>
                {update && <p className="muted note">{update}</p>}
              </div>

              {/* This device */}
              <div className="panel setting">
                <div>
                  <h2 className="setting-label">
                    <HardDrive size={14} />
                    This device
                  </h2>
                  <p className="muted" style={{ fontSize: 13 }}>{settings?.deviceName ?? '—'}</p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--text-2)' }}>
                  {connected ? <Wifi size={13} /> : <ZapOff size={13} />}
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                    {pairing.host}:{pairing.port}
                  </span>
                </div>
              </div>

              {/* Devices are managed on the Devices page, not buried in here. */}
              {!!settings?.pairedDevices.length && (
                <div className="panel setting">
                  <div>
                    <h2 className="setting-label">
                      <Smartphone size={14} />
                      Paired devices
                    </h2>
                    <p className="muted" style={{ fontSize: 13 }}>
                      {settings.pairedDevices.length} device
                      {settings.pairedDevices.length === 1 ? '' : 's'} · rename or disconnect them
                      on the Devices page.
                    </p>
                  </div>
                  <button className="btn" onClick={() => setTab('devices')}>
                    <Smartphone size={13} />
                    Open Devices
                  </button>
                </div>
              )}
            </section>
          )}

        </main>
      </div>
    </>
  );
}
