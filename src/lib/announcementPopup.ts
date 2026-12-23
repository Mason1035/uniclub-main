import type { Announcement } from './announcementMeta';

export type PopupAnnouncement = Announcement & { popupVersion: number };
const STORAGE_KEY = 'classhub:announcement-dismissals';
const dismissed = new Set<string>();
export const popupKey = (notice: PopupAnnouncement) => `${notice._id}:${notice.popupVersion}`;
function savedKeys(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
  } catch { return []; }
}
export function hasDismissedPopup(notice: PopupAnnouncement): boolean {
  const key = popupKey(notice);
  return dismissed.has(key) || savedKeys().includes(key);
}
export function dismissPopup(notice: PopupAnnouncement): void {
  const key = popupKey(notice);
  dismissed.add(key);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...new Set([...savedKeys(), ...dismissed])].slice(-100)));
  } catch { /* Closing still works for this visit when storage is unavailable. */ }
}

export function announcementHref(value?: string): string | undefined {
  if (!value || value.includes('\\') || Array.from(value).some(character => character.charCodeAt(0) <= 32)) return undefined;
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
