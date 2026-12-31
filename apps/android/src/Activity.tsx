/** What has crossed between the two devices, newest first. */
import React, { useState } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import { C } from './theme';
import { Enter, Icon, Text, type IconName } from './ui';

export type ActivityItem = {
  id: string;
  direction: 'in' | 'out';
  at: number;
  text?: string;
  /** data: URL */
  image?: string;
  fileName?: string;
  filePath?: string;
  mimeType?: string;
};

export function ActivityList({
  items,
  onPress,
  empty,
}: {
  items: ActivityItem[];
  /** Resolves true if the item was copied to the clipboard. */
  onPress: (item: ActivityItem) => Promise<boolean>;
  empty: string;
}) {
  const [copiedId, setCopiedId] = useState('');

  const press = async (item: ActivityItem) => {
    if (!(await onPress(item))) return;
    setCopiedId(item.id);
    setTimeout(() => setCopiedId(id => (id === item.id ? '' : id)), 1500);
  };

  if (items.length === 0) return <Text style={S.empty}>{empty}</Text>;

  return (
    <View>
      {items.map(item => {
        const usable = !item.fileName || !!item.filePath;
        const copied = copiedId === item.id;
        return (
          <Enter key={item.id}>
          <Pressable
            style={({ pressed }) => [S.row, pressed && S.pressed]}
            onPress={() => press(item)}
            disabled={!usable}
            accessibilityRole="button"
          >
            {item.image ? (
              <Image source={{ uri: item.image }} style={S.disc} resizeMode="cover" />
            ) : (
              <View style={S.disc}>
                <Icon name={iconFor(item)} size={20} color={C.onMint} />
              </View>
            )}
            <View style={S.main}>
              <Text style={S.text} numberOfLines={1}>
                {item.text?.trim().replace(/\s+/g, ' ') || item.fileName || 'Image'}
              </Text>
              <Text style={S.meta}>{item.direction === 'in' ? 'From PC' : 'To PC'}</Text>
            </View>
            <View style={S.side}>
              <Text style={S.time}>{clock(item.at)}</Text>
              {usable && (
                <Text style={[S.meta, copied && S.done]}>
                  {copied ? 'Copied' : item.filePath ? 'Open' : 'Copy'}
                </Text>
              )}
            </View>
          </Pressable>
          </Enter>
        );
      })}
    </View>
  );
}

function iconFor(item: ActivityItem): IconName {
  if (item.fileName) return 'file';
  return /^https?:\/\/\S+$/.test(item.text?.trim() ?? '') ? 'link' : 'text';
}

function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const S = StyleSheet.create({
  empty: { color: C.muted, fontSize: 15, lineHeight: 22 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 68, borderRadius: 12 },
  pressed: { opacity: 0.6 },
  disc: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: C.mint,
    alignItems: 'center', justifyContent: 'center',
  },
  main: { flex: 1, gap: 3 },
  text: { fontSize: 15, fontWeight: '500' },
  meta: { color: C.muted, fontSize: 13 },
  side: { alignItems: 'flex-end', gap: 3 },
  time: { fontSize: 15, fontWeight: '500', fontVariant: ['tabular-nums'] },
  done: { color: C.green },
});
