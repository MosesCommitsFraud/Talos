import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// The sizes and shadows tokens.css adds to Tailwind's own, so a later class wins.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      'font-size': [{ text: ['2xs'] }],
      shadow: [{ shadow: ['raised', 'floating', 'overlay', 'field', 'neutral', 'contrast', 'hairline'] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function timestampMs(value: number | string | null | undefined): number {
  if (typeof value === 'number') return value > 1_000_000_000_000 ? value : value * 1000;
  if (typeof value === 'string') {
    const normalized = /(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Compact elapsed label in h/m/s: "12s", "3m 5s", "1h 4m 5s". Shared by the
 *  turn's "Worked for Xs" fold and the background-task tray, which measure the
 *  same kind of stretch and must read the same way. */
export function formatDurationMs(ms: number): string {
  const elapsed = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor((elapsed % 3600) / 60);
  const seconds = elapsed % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

/** Clipboard write that also works in insecure contexts (plain-HTTP LAN
 *  hosts), where navigator.clipboard is undefined. Resolves to whether it worked. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    // Inside an open dialog: its focus trap would take the focus back from anything
    // outside it, and the selection with it, so nothing would be copied.
    const host = document.activeElement?.closest('[role="dialog"]') ?? document.body;
    host.appendChild(area);
    area.focus();
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

export function formatRelativeTime(value: number | string | null | undefined): string {
  const ms = timestampMs(value);
  if (ms <= 0) return '';
  const diff = (Date.now() - ms) / 1000;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  return new Date(ms).toLocaleDateString();
}
