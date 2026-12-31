/**
 * The toast window.
 *
 * A borderless, always-on-top, non-focusable window that parks in a corner and
 * shows what just arrived: a mirrored phone notification, a file that landed in
 * Downloads, or a link someone copied.
 *
 * WHY ITS OWN WINDOW:
 * The main window is usually hidden, since ClipLink lives in the tray, so
 * toasts cannot render inside it. The overlay is the paste flyout and is driven
 * by the hotkey, so it cannot be borrowed either. This window exists solely to
 * be shown for a few seconds at a time.
 *
 * WHY IT RESIZES ITSELF:
 * The window is only as tall as the stack of visible toasts, so the transparent
 * region never swallows clicks meant for whatever is underneath. Every time the
 * stack changes the window is measured, resized and repositioned; when the stack
 * empties the window hides entirely.
 *
 * WHY THERE IS A GUTTER:
 * Sizing the window to its content means anything a card paints outside its own
 * box gets cut off at the window edge, and a clipped drop shadow stops looking
 * like a shadow and starts looking like a grey slab behind the toast. GUTTER is
 * the transparent margin that gives the shadow somewhere to fall.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { listen, emit } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow, currentMonitor, LogicalSize, LogicalPosition } from '@tauri-apps/api/window';
import { FileDown, Image as ImageIcon, Link2, X, type LucideIcon } from 'lucide-react';
import { styleFor } from './notifApps';
import {
  loadToastPrefs,
  type ToastPrefs,
  type ToastPosition,
  TOAST_PREFS_EVENT,
} from './toastPrefs';
import { formatBytes, type PhoneNotification, type FileReceived, type ClipEntry } from './types';

type Toast = {
  id: number;
  /** Headline: who sent it, or what happened. */
  title: string;
  /** Small print beside the headline: the app it came from, a file size. */
  meta?: string;
  body: string;
  /** data: URL of an image clip, shown instead of describing it in words. */
  thumbnail?: string;
  icon: LucideIcon;
  /** Colour of the icon disc, so each source is recognisable at a glance. */
  accent: string;
  /** Icon colour on top of it. */
  ink: string;
  /** Shown as a button under the text when the toast carries something actionable. */
  action?: { label: string; run: () => void };
  /**
   * `waiting` until the window around it is on screen, so the entrance is not
   * spent while there is nothing to see; `leaving` while it slides out.
   */
  phase: 'waiting' | 'shown' | 'leaving';
};

/** Distance from the screen edge to the visible card, in logical pixels. */
const MARGIN = 16;
/** Kept clear at the bottom so a toast never sits under the Windows taskbar. */
const TASKBAR_ALLOWANCE = 56;
/** More than this on screen at once is noise; the rest are counted, not shown. */
const MAX_VISIBLE = 4;
/**
 * How many toasts stay in state, visible or not.
 *
 * Overflow beyond MAX_VISIBLE is held rather than discarded so the stack can
 * say how much it is not showing. They keep their own timers and drain on
 * schedule; this cap only stops a long burst growing without bound.
 */
const HARD_CAP = 24;
/** Visible width of a card. */
const CARD_WIDTH = 360;
/** Transparent room around the cards. Must match --toast-gutter in styles.css. */
const GUTTER = 28;
/** Must match the `leaving` transition of .toast in styles.css. */
const EXIT_MS = 280;
/** How long the other cards take to move over when one comes or goes. */
const SHIFT_MS = 340;

const DARK_INK = '#07201c';
const FILE_ACCENT = '#7CB8FF';
const LINK_ACCENT = '#D3A6FF';
const IMAGE_ACCENT = '#FF9CCB';

/** Hands a URL or file path to the OS. `open_path` covers both. */
function openWithSystem(target: string): void {
  void invoke('open_path', { path: target }).catch(() => { });
}

/** Pulls the first http(s) URL out of copied text, if it is essentially just a link. */
function extractUrl(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length > 2048) return null;
  const match = trimmed.match(/https?:\/\/[^\s<>"']+/);
  if (!match) return null;
  // Only offer to open when the clip is a link, not prose that mentions one.
  return trimmed === match[0] ? match[0] : null;
}

export default function Toasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [prefs, setPrefs] = useState<ToastPrefs>(loadToastPrefs);
  /** True while the pointer is over a card, which holds the countdown. */
  const [paused, setPaused] = useState(false);
  const nextId = useRef(1);
  /** id to the timeout that will start this toast's exit. */
  const dismissTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  /** id to the timeout that unmounts it once the exit animation has played. */
  const removalTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const stackRef = useRef<HTMLDivElement>(null);
  /** Where each card last sat, measured from the edge the stack hangs on. */
  const offsets = useRef(new Map<string, number>());
  const windowHeight = useRef(0);

  /** Starts the exit animation. Removal happens once it has played out. */
  const dismiss = useCallback((id: number) => {
    setToasts(prev =>
      // Already on the way out: a second click must not restart the exit.
      prev.some(t => t.id === id && t.phase !== 'leaving')
        ? prev.map(t => (t.id === id ? { ...t, phase: 'leaving' as const } : t))
        : prev,
    );
  }, []);

  const push = useCallback((toast: Omit<Toast, 'id' | 'phase'>) => {
    const id = nextId.current++;
    setToasts(prev => [...prev, { ...toast, id, phase: 'waiting' as const }].slice(-HARD_CAP));
  }, []);

  /* ── Auto-dismiss, reconciled against what is actually on screen ──
   *
   * Arming the timer inside push() meant a toast dropped by the MAX_VISIBLE cap
   * left its timeout running, to fire later against an id that no longer
   * existed. Deriving the timers from the rendered list instead makes that
   * unrepresentable: no toast, no timer.
   */
  useEffect(() => {
    const live = new Set(toasts.filter(t => t.phase === 'shown').map(t => t.id));

    for (const [id, timer] of dismissTimers.current) {
      if (paused || !live.has(id)) {
        clearTimeout(timer);
        dismissTimers.current.delete(id);
      }
    }
    if (paused) return;

    // Read the duration at arm time so a settings change takes effect
    // immediately rather than on the next app start.
    const ms = loadToastPrefs().durationMs;
    for (const id of live) {
      if (dismissTimers.current.has(id)) continue;
      dismissTimers.current.set(id, setTimeout(() => dismiss(id), ms));
    }
  }, [toasts, paused, dismiss]);

  /* ── Unmount a card once its exit animation has finished ── */
  useEffect(() => {
    for (const toast of toasts) {
      if (toast.phase !== 'leaving' || removalTimers.current.has(toast.id)) continue;
      removalTimers.current.set(
        toast.id,
        setTimeout(() => {
          removalTimers.current.delete(toast.id);
          setToasts(prev => prev.filter(t => t.id !== toast.id));
        }, EXIT_MS),
      );
    }
  }, [toasts]);

  /* ── Preferences, kept in sync with the settings window ── */
  useEffect(() => {
    const stop = listen<ToastPrefs>(TOAST_PREFS_EVENT, e => setPrefs(e.payload));
    return () => { stop.then(f => f()); };
  }, []);

  /* ── Sources ── */
  useEffect(() => {
    if (!prefs.enabled) return;

    const stops = [
      listen<PhoneNotification>('phone_notification', e => {
        const n = e.payload;
        const template = styleFor(n);
        const sender = n.title?.trim();
        push({
          icon: template.icon,
          accent: template.accent,
          ink: template.ink,
          // Lead with whoever sent it. The app name is useful context but it is
          // not the thing being read, so it drops to the meta line.
          title: sender || template.label,
          meta: sender ? template.label : undefined,
          body: n.text?.trim() || 'New notification',
        });
      }),

      listen<FileReceived>('file_received', e => {
        const f = e.payload;
        push({
          icon: FileDown,
          accent: FILE_ACCENT, ink: DARK_INK,
          title: f.fileName,
          meta: formatBytes(f.size),
          body: 'Saved to your Downloads folder',
          action: {
            label: 'Show in folder',
            run: () => openWithSystem(f.path),
          },
        });
      }),

      listen<ClipEntry>('clip', e => {
        const clip = e.payload;
        // Only surface clips that came from the phone; the PC's own copies are
        // not news to the person who just made them.
        if (clip.origin.startsWith('win-')) return;

        // An image is worth showing rather than describing.
        if (clip.imageDataUrl) {
          push({
            icon: ImageIcon,
            accent: IMAGE_ACCENT, ink: DARK_INK,
            title: 'Image copied',
            meta: clip.deviceName || 'your phone',
            body: '',
            thumbnail: clip.imageDataUrl,
          });
          return;
        }

        const url = extractUrl(clip.text ?? '');
        if (!url) return;
        push({
          icon: Link2,
          accent: LINK_ACCENT, ink: DARK_INK,
          title: 'Link copied',
          meta: clip.deviceName || 'your phone',
          body: url,
          action: {
            label: 'Open in browser',
            run: () => openWithSystem(url),
          },
        });
      }),
    ];

    return () => { stops.forEach(s => s.then(f => f())); };
  }, [prefs.enabled, push]);

  /* ── Size and place the window, then let new cards in ──
   *
   * Leaving cards keep their room until they are gone, so the window only has
   * to change size when the list itself does.
   */
  const ids = toasts.map(t => t.id).join();
  useLayoutEffect(() => {
    const win = getCurrentWindow();
    if (!ids) {
      void win.hide();
      offsets.current.clear();
      windowHeight.current = 0;
      // The card under the pointer went without a mouseleave.
      setPaused(false);
      return;
    }

    // Slide the cards already there to their new places. Measured from the
    // anchored edge, which stays put on screen while the window resizes.
    const stack = stackRef.current;
    const moved = new Map<string, number>();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const card of Array.from(stack?.querySelectorAll<HTMLElement>('.toast') ?? [])) {
      const id = card.dataset.id ?? '';
      const fromTop = prefs.position.startsWith('top');
      const offset = fromTop
        ? card.offsetTop - stack!.offsetTop
        : card.offsetTop + card.offsetHeight - stack!.offsetTop - stack!.offsetHeight;
      const before = offsets.current.get(id);
      moved.set(id, offset);
      if (before === undefined || before === offset || still) continue;
      card.animate(
        [{ transform: `translateY(${before - offset}px)` }, { transform: 'translateY(0)' }],
        { duration: SHIFT_MS, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)', composite: 'add' },
      );
    }
    offsets.current = moved;

    let cancelled = false;
    void (async () => {
      // offsetHeight ignores transforms, so cards part-way through sliding
      // still measure at their real size.
      const height = Math.ceil(stack?.offsetHeight ?? 0) + GUTTER * 2;
      // Shrinking at once would cut off cards that are still sliding over.
      if (height < windowHeight.current) {
        await new Promise(done => setTimeout(done, SHIFT_MS));
        if (cancelled) return;
      }
      windowHeight.current = height;
      const width = CARD_WIDTH + GUTTER * 2;
      const monitor = await currentMonitor().catch(() => null);
      if (cancelled) return;

      const moves: Promise<void>[] = [win.setSize(new LogicalSize(width, height))];
      if (monitor) {
        const scale = monitor.scaleFactor || 1;
        // Monitor geometry is physical; everything else here is logical.
        const { x, y } = place(prefs.position, {
          screenW: monitor.size.width / scale,
          screenH: monitor.size.height / scale,
          originX: monitor.position.x / scale,
          originY: monitor.position.y / scale,
          width,
          height,
        });
        moves.push(win.setPosition(new LogicalPosition(Math.round(x), Math.round(y))));
      }
      // Together, so there is no frame at the new size in the old place.
      await Promise.allSettled(moves);
      if (cancelled) return;
      await win.show().catch(() => { });
      if (cancelled) return;

      // A hidden window paints nothing, so give it one frame with the cards
      // still off to the side. The timeout covers a window that stays covered.
      const enter = () => setToasts(prev => prev.map(t => (
        t.phase === 'waiting' ? { ...t, phase: 'shown' as const } : t
      )));
      let entered = false;
      const once = () => { if (!entered && !cancelled) { entered = true; enter(); } };
      requestAnimationFrame(() => requestAnimationFrame(once));
      setTimeout(once, 120);
    })();

    return () => { cancelled = true; };
  }, [ids, prefs.position]);

  /* ── Drop pending timers if the window is torn down ── */
  useEffect(() => {
    const dismissing = dismissTimers.current;
    const removing = removalTimers.current;
    return () => {
      dismissing.forEach(clearTimeout);
      dismissing.clear();
      removing.forEach(clearTimeout);
      removing.clear();
    };
  }, []);

  // Only the newest few are drawn. The rest keep their timers and drain on
  // their own; the pill exists so a burst says how much it is holding back
  // instead of silently swallowing it.
  const visible = toasts.slice(-MAX_VISIBLE);
  const hidden = toasts.length - visible.length;

  return (
    <div className="toast-root" data-position={prefs.position}>
      <div className="toast-stack" ref={stackRef}>
        {/* First in the DOM puts this furthest from the anchored corner under
            both stack directions, so it sits behind the cards either way. */}
        {hidden > 0 && (
          <div className="toast__overflow">
            {hidden} more notification{hidden === 1 ? '' : 's'}
          </div>
        )}

        {visible.map(toast => {
          const Icon = toast.icon;
          return (
            <div
              key={toast.id}
              className="toast"
              data-id={toast.id}
              data-phase={toast.phase}
              style={{
                '--toast-accent': toast.accent,
                '--toast-ink': toast.ink,
                '--toast-life': `${prefs.durationMs}ms`,
              } as React.CSSProperties}
              onMouseEnter={() => setPaused(true)}
              onMouseLeave={() => setPaused(false)}
            >
              <span className="toast__icon" aria-hidden="true">
                <Icon size={20} strokeWidth={2} />
              </span>

              <div className="toast__main">
                {toast.meta && <div className="toast__meta">{toast.meta}</div>}
                <div className="toast__title">{toast.title}</div>
                {toast.body && <div className="toast__text">{toast.body}</div>}

                {toast.thumbnail && (
                  <img className="toast__thumb" src={toast.thumbnail} alt="" />
                )}

                {toast.action && (
                  <button
                    className="toast__action"
                    onClick={() => { toast.action!.run(); dismiss(toast.id); }}
                  >
                    {toast.action.label}
                  </button>
                )}
              </div>

              <button
                className="toast__close"
                onClick={() => dismiss(toast.id)}
                aria-label="Dismiss"
              >
                <X size={15} />
              </button>

              {/* Time left. Restarts with the countdown after a hover. */}
              <span key={String(paused)} className="toast__life" data-paused={paused} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Screen coordinates for one of the six anchor points. */
function place(
  position: ToastPosition,
  m: {
    screenW: number; screenH: number;
    originX: number; originY: number;
    width: number; height: number;
  },
): { x: number; y: number } {
  // The window carries GUTTER of transparent padding on every side, so it is
  // pushed that much further out than the card is meant to sit. MARGIN then
  // measures from the screen edge to the card, not to the window.
  const left = m.originX + MARGIN - GUTTER;
  const right = m.originX + m.screenW - m.width - MARGIN + GUTTER;
  const centerX = m.originX + (m.screenW - m.width) / 2;
  const top = m.originY + MARGIN - GUTTER;
  const bottom = m.originY + m.screenH - m.height - TASKBAR_ALLOWANCE + GUTTER;

  switch (position) {
    case 'top-left': return { x: left, y: top };
    case 'top-center': return { x: centerX, y: top };
    case 'top-right': return { x: right, y: top };
    case 'bottom-left': return { x: left, y: bottom };
    case 'bottom-center': return { x: centerX, y: bottom };
    case 'bottom-right':
    default: return { x: right, y: bottom };
  }
}

/** Broadcast a preference change to the toast window. */
export function publishToastPrefs(prefs: ToastPrefs): void {
  void emit(TOAST_PREFS_EVENT, prefs);
}
