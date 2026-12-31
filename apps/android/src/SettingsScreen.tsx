/**
 * Settings — version, update controls, and what the app is doing on your behalf.
 *
 * Updates used to be reachable only through a badge that appeared in the header
 * when a check happened to find something. That left no way to ask "am I on the
 * latest?", and no way to retry when the silent download had failed. Everything
 * about updating is visible and manually driveable from here.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';
import { C } from './theme';
import { Button, Text } from './ui';
import { notificationsAllowed, requestNotificationPermission } from './updater';
import type { Updater } from './useUpdater';

const REPO_URL = 'https://github.com/ichigo-k/cliplink';

export function SettingsScreen({
  updater,
}: {
  updater: Updater;
}) {
  const { phase, installed, checkedAt, check, download, install } = updater;
  const [notifyOk, setNotifyOk] = useState<boolean | null>(null);

  useEffect(() => {
    notificationsAllowed().then(setNotifyOk);
  }, []);

  const askNotifications = useCallback(async () => {
    const granted = await requestNotificationPermission();
    setNotifyOk(granted);
    // Denied twice and Android stops showing the dialog at all; the only route
    // left is the OS settings page for the app.
    if (!granted) Linking.openSettings().catch(() => { });
  }, []);

  const busy = phase.kind === 'checking' || phase.kind === 'downloading';
  const latest =
    phase.kind === 'available' || phase.kind === 'downloading' || phase.kind === 'ready'
      ? phase.update.version
      : phase.kind === 'upToDate'
        ? installed
        : null;

  return (
    <>
      {/* ── Updates ── */}
      <Text style={S.sectionLabel}>Updates</Text>
      <View style={S.card}>
        <View style={S.rows}>
          <View style={S.row}>
            <Text style={S.key}>Installed version</Text>
            <Text style={S.val}>v{installed}</Text>
          </View>
          <View style={S.row}>
            <Text style={S.key}>Latest version</Text>
            <Text style={S.val}>{latest ? `v${latest}` : '—'}</Text>
          </View>
          <View style={S.row}>
            <Text style={S.key}>Last checked</Text>
            <Text style={S.val}>{checkedAt ? relativeTime(checkedAt) : 'Never'}</Text>
          </View>
        </View>

        <Text style={[S.status, phase.kind === 'failed' && S.statusBad]}>
          {statusLine(phase, installed)}
        </Text>

        {phase.kind === 'downloading' && (
          <View style={S.barTrack}>
            <View style={[S.barFill, { width: `${Math.round(phase.progress * 100)}%` }]} />
          </View>
        )}

        {/* The install path never re-downloads: the APK is already verified
            complete on disk, so this is just the system installer prompt. */}
        {phase.kind === 'ready' && (
          <Button label={`Install v${phase.update.version} now`} onPress={install} icon="arrow" />
        )}

        {(phase.kind === 'available' || phase.kind === 'failed') && !!phase.update && (
          <Button
            label={phase.kind === 'failed' ? 'Try again' : `Download v${phase.update.version}`}
            onPress={download}
            icon="arrow"
          />
        )}

        <Button kind="outline" label="Check for updates" onPress={() => check({ manual: true })} busy={busy} />
      </View>

      {/* ── Release notes ── */}
      {'update' in phase && !!phase.update?.notes && (
        <>
          <Text style={S.sectionLabel}>What&apos;s new in v{phase.update.version}</Text>
          <View style={S.card}>
            <Text style={S.notes}>{phase.update.notes.trim()}</Text>
          </View>
          </>
        )}

        {/* ── Sending without opening the app ── */}
        <Text style={S.sectionLabel}>Send from any app</Text>
        <View style={S.card}>
          <Text style={S.body}>
            With ClipLink turned on under Accessibility, what you copy is sent for you. You can
            also select text in any app, then choose Send to PC from the menu that pops up.
            It may be behind the three dots.
          </Text>
          <Text style={S.body}>
            For anything already copied, add the Send to PC tile: open Quick Settings, tap the
            pencil, and drag it in.
          </Text>
        </View>

        {/* ── Notifications ── */}
        <Text style={S.sectionLabel}>Notifications</Text>
        <View style={S.card}>
          <Text style={S.body}>
            {notifyOk === false
              ? 'Notifications are turned off, so ClipLink cannot tell you when a new '
              + 'version is available. You can still check on this screen any time.'
              : 'ClipLink notifies you once per version when an update is available, '
              + 'and keeps a notification up while it is syncing in the background.'}
          </Text>
          {notifyOk === false && (
            <Button kind="outline" label="Turn on notifications" onPress={askNotifications} />
          )}
        </View>

        {/* ── About ── */}
        <Text style={S.sectionLabel}>About</Text>
        <View style={S.card}>
          <View style={S.rows}>
            <View style={S.row}>
              <Text style={S.key}>Encryption</Text>
              <Text style={S.val}>XChaCha20-Poly1305</Text>
            </View>
            <View style={S.row}>
              <Text style={S.key}>Updates from</Text>
              <Text style={S.val}>GitHub releases</Text>
            </View>
          </View>
          <Button
            kind="outline"
            label="View source on GitHub"
            onPress={() => Linking.openURL(REPO_URL).catch(() => { })}
          />
        </View>

    </>
  );
}

/* ── Helpers ── */

function statusLine(phase: Updater['phase'], installed: string): string {
  switch (phase.kind) {
    case 'checking':
      return 'Checking for updates…';
    case 'upToDate':
      return `ClipLink v${installed} is the latest version.`;
    case 'available':
      return `Version ${phase.update.version} is available to download.`;
    case 'downloading':
      return `Downloading v${phase.update.version} — ${Math.round(phase.progress * 100)}%`;
    case 'ready':
      return `Version ${phase.update.version} is downloaded and ready to install.`;
    case 'failed':
      return phase.message;
    default:
      return 'Tap below to check for a new version.';
  }
}

function relativeTime(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return 'Just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/* ── Styles ── */

const S = StyleSheet.create({
  sectionLabel: { fontSize: 19, fontWeight: '500', letterSpacing: -0.2 },
  card: { borderRadius: 16, borderWidth: 1, borderColor: C.edge, padding: 18, gap: 14, marginTop: -10 },

  rows: { gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  key: { color: C.muted, fontSize: 14 },
  val: { fontSize: 14, fontWeight: '500', flexShrink: 1 },

  status: { color: C.muted, fontSize: 14, lineHeight: 20 },
  statusBad: { color: C.danger },
  body: { color: C.muted, fontSize: 14, lineHeight: 20 },
  notes: { fontSize: 14, lineHeight: 20 },

  barTrack: { height: 6, borderRadius: 3, backgroundColor: C.raised, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: 3, backgroundColor: C.mint },
});
