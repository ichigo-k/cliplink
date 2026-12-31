/** Building blocks shared by every screen. */
import React, { useEffect, useRef } from 'react';
import {
  ActivityIndicator, Animated, Easing, Image, Pressable, StyleSheet, Text as RNText, View,
  type ImageSourcePropType, type StyleProp, type TextProps, type ViewStyle,
} from 'react-native';
import { C, IDLE_GRADIENT, LIVE_GRADIENT } from './theme';

/** White glyphs, tinted where they are used. */
const ICONS = {
  arrow: require('../assets/icons/arrow.png'),
  check: require('../assets/icons/check.png'),
  file: require('../assets/icons/file.png'),
  history: require('../assets/icons/history.png'),
  home: require('../assets/icons/home.png'),
  image: require('../assets/icons/image.png'),
  laptop: require('../assets/icons/laptop.png'),
  link: require('../assets/icons/link.png'),
  offline: require('../assets/icons/offline.png'),
  phone: require('../assets/icons/phone.png'),
  refresh: require('../assets/icons/refresh.png'),
  scan: require('../assets/icons/scan.png'),
  send: require('../assets/icons/send.png'),
  settings: require('../assets/icons/settings.png'),
  text: require('../assets/icons/text.png'),
  unlink: require('../assets/icons/unlink.png'),
  wifi: require('../assets/icons/wifi.png'),
} satisfies Record<string, ImageSourcePropType>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 20, color = C.text }: { name: IconName; size?: number; color?: string }) {
  return <Image source={ICONS[name]} style={{ width: size, height: size, tintColor: color }} />;
}

/** Text in the app's typeface, which React Native has no global setting for. */
export function Text({ style, ...props }: TextProps) {
  return <RNText {...props} style={[U.font, style]} />;
}

/** Fades its content in while it settles from `from` pixels away. */
export function Enter({ from = 14, style, children }: {
  from?: number; style?: StyleProp<ViewStyle>; children: React.ReactNode;
}) {
  const t = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(t, {
      toValue: 1, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    }).start();
  }, [t]);
  const translateY = t.interpolate({ inputRange: [0, 1], outputRange: [from, 0] });
  return <Animated.View style={[style, { opacity: t, transform: [{ translateY }] }]}>{children}</Animated.View>;
}

export function SectionHead({ title, action, onAction }: {
  title: string; action?: string; onAction?: () => void;
}) {
  return (
    <View style={U.sectionHead}>
      <Text style={U.sectionTitle}>{title}</Text>
      {!!action && (
        <Pressable onPress={onAction} hitSlop={14} accessibilityRole="button">
          <Text style={U.sectionAction}>{action}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** A round button with its label underneath. */
export function RoundAction({ icon, label, onPress, busy }: {
  icon: IconName; label: string; onPress: () => void; busy?: boolean;
}) {
  return (
    <Pressable style={U.round} onPress={onPress} accessibilityRole="button" accessibilityLabel={label}>
      {({ pressed }) => (
        <>
          <View style={[U.disc, pressed && U.pressed]}>
            {busy ? <ActivityIndicator size="small" color={C.onMint} /> : <Icon name={icon} size={22} color={C.onMint} />}
          </View>
          <Text style={U.roundLabel} numberOfLines={1}>{label}</Text>
        </>
      )}
    </Pressable>
  );
}

export function Button({ label, onPress, icon, kind = 'solid', disabled, busy, style }: {
  label: string; onPress: () => void; icon?: IconName;
  kind?: 'solid' | 'outline' | 'danger'; disabled?: boolean; busy?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const color = kind === 'solid' ? C.onMint : kind === 'danger' ? C.danger : C.text;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      style={({ pressed }) => [
        U.button,
        kind === 'solid' ? U.solid : kind === 'danger' ? U.dangerBtn : U.outline,
        !!icon && U.buttonSplit,
        pressed && (kind === 'solid' ? U.pressed : U.dim),
        (disabled || busy) && U.dim,
        style,
      ]}
    >
      {busy
        ? <ActivityIndicator size="small" color={color} />
        : <Text style={[U.buttonText, { color }]}>{label}</Text>}
      {!!icon && !busy && <Icon name={icon} size={20} color={color} />}
    </Pressable>
  );
}

/** Pick one of a few; the chosen one is filled. */
export function Pills<T extends string>({ options, value, onChange }: {
  options: readonly { id: T; label: string }[]; value: T; onChange: (id: T) => void;
}) {
  return (
    <View style={U.pills}>
      {options.map(o => (
        <Pressable
          key={o.id}
          style={[U.pill, value === o.id && U.pillOn]}
          onPress={() => onChange(o.id)}
          accessibilityRole="button"
          accessibilityState={{ selected: value === o.id }}
        >
          <Text style={[U.pillText, value === o.id && U.pillTextOn]}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** The paired PC, drawn like a bank card: vivid when connected, dim when not. */
export function DeviceCard({ name, address, online }: { name: string; address: string; online: boolean }) {
  const ink = online ? '#07201c' : C.text;
  return (
    <View style={[U.device, { experimental_backgroundImage: online ? LIVE_GRADIENT : IDLE_GRADIENT }]}>
      <View style={U.deviceRow}>
        <Text style={[U.deviceName, { color: ink }]} numberOfLines={1}>{name}</Text>
        <Icon name={online ? 'wifi' : 'offline'} size={24} color={ink} />
      </View>
      <View style={U.deviceRow}>
        <View>
          <Text style={[U.deviceSmall, { color: ink }]}>Paired PC</Text>
          <Text style={[U.deviceAddress, { color: ink }]}>{address}</Text>
        </View>
        <Icon name="laptop" size={26} color={ink} />
      </View>
    </View>
  );
}

const U = StyleSheet.create({
  font: { fontFamily: 'Figtree', color: C.text },

  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { fontSize: 19, fontWeight: '500', letterSpacing: -0.2 },
  sectionAction: { fontSize: 14, fontWeight: '500' },

  round: { flex: 1, alignItems: 'center', gap: 8 },
  disc: {
    width: 56, height: 56, borderRadius: 28, backgroundColor: C.mint,
    alignItems: 'center', justifyContent: 'center',
  },
  roundLabel: { fontSize: 13, fontWeight: '500' },
  pressed: { backgroundColor: C.mintPressed, transform: [{ scale: 0.95 }] },
  dim: { opacity: 0.6 },

  button: {
    minHeight: 52, borderRadius: 12, paddingHorizontal: 18, flexDirection: 'row',
    alignItems: 'center', justifyContent: 'center',
  },
  buttonSplit: { justifyContent: 'space-between' },
  solid: { backgroundColor: C.mint },
  outline: { borderWidth: 1, borderColor: C.edge },
  dangerBtn: { backgroundColor: C.dangerBg },
  buttonText: { fontSize: 15, fontWeight: '600' },

  pills: { flexDirection: 'row', gap: 4 },
  pill: { minHeight: 40, borderRadius: 20, paddingHorizontal: 16, justifyContent: 'center' },
  pillOn: { backgroundColor: C.mint },
  pillText: { fontSize: 14, fontWeight: '500' },
  pillTextOn: { color: C.onMint, fontWeight: '600' },

  device: { height: 164, borderRadius: 16, padding: 18, justifyContent: 'space-between', overflow: 'hidden' },
  deviceRow: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 },
  deviceName: { flexShrink: 1, fontSize: 22, fontWeight: '600', letterSpacing: -0.3 },
  deviceSmall: { fontSize: 13 },
  deviceAddress: { fontSize: 15, fontWeight: '500', marginTop: 2, fontVariant: ['tabular-nums'] },
});
