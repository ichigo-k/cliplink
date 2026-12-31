/**
 * How each phone app looks here, in pop-ups and on the Notifications page.
 *
 * Matched against the package name as well as the display name, because the
 * display name changes with the phone's language and OEM skins rename things.
 */
import {
  Bell, CalendarDays, Camera, Hash, Mail, MessageCircle, MessageSquare, Phone, Send,
  type LucideIcon,
} from 'lucide-react';
import type { PhoneNotification } from './types';

/** `ink` is the icon's colour on top of `accent`. */
export type AppStyle = { label: string; accent: string; ink: string; icon: LucideIcon };

const DARK = '#07201c';
const LIGHT = '#ffffff';

const APPS: [RegExp, AppStyle][] = [
  [/whatsapp/i, { label: 'WhatsApp', accent: '#25D366', ink: DARK, icon: MessageCircle }],
  [/telegram/i, { label: 'Telegram', accent: '#2AABEE', ink: DARK, icon: Send }],
  [/signal/i, { label: 'Signal', accent: '#3A76F0', ink: LIGHT, icon: MessageCircle }],
  [/slack/i, { label: 'Slack', accent: '#E01E5A', ink: LIGHT, icon: Hash }],
  [/discord/i, { label: 'Discord', accent: '#5865F2', ink: LIGHT, icon: MessageCircle }],
  [/instagram/i, { label: 'Instagram', accent: '#E1306C', ink: LIGHT, icon: Camera }],
  [/messenger|facebook\.orca/i, { label: 'Messenger', accent: '#0084FF', ink: LIGHT, icon: MessageCircle }],
  [/messaging|\bsms\b|\bmms\b/i, { label: 'Messages', accent: '#4ADE80', ink: DARK, icon: MessageSquare }],
  [/gmail|android\.gm$|outlook|\bmail\b/i, { label: 'Mail', accent: '#EA4335', ink: LIGHT, icon: Mail }],
  [/calendar/i, { label: 'Calendar', accent: '#F59E0B', ink: DARK, icon: CalendarDays }],
  [/dialer|incallui|\bphone\b/i, { label: 'Phone', accent: '#34D399', ink: DARK, icon: Phone }],
];

export function styleFor(n: PhoneNotification): AppStyle {
  const names = `${n.packageName ?? ''} ${n.appName ?? ''}`;
  const known = APPS.find(([pattern]) => pattern.test(names));
  return known?.[1] ?? { label: n.appName || 'Phone', accent: '#d9e8e1', ink: DARK, icon: Bell };
}
