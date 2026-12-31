/**
 * Shared client DOM, formatting, clipboard, and Mini App host environment utilities
 * reused across gameplay screens, modals, and the Web Admin Panel.
 */

export const $ = (id) => document.getElementById(id);

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '—';
  }
}

export function getTelegramWebApp() {
  const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : null;
  return tg && typeof tg.initData === 'string' && tg.initData.length > 0 ? tg : null;
}

export function getVibeWebApp() {
  const vb = typeof window !== 'undefined' ? window.Vibe?.WebApp : null;
  return vb && vb.isInVibe && typeof vb.initData === 'string' && vb.initData.length > 0
    ? vb
    : null;
}

export function isTelegramMiniApp() {
  return Boolean(getTelegramWebApp());
}

export function isVibeMiniApp() {
  return Boolean(getVibeWebApp());
}

export function isEmbeddedMiniApp() {
  return isTelegramMiniApp() || isVibeMiniApp();
}

export async function copyTextSafe(text) {
  const vb = getVibeWebApp();
  if (vb && typeof vb.copyText === 'function') {
    try {
      await vb.copyText(String(text));
      return true;
    } catch {
      // fall through to standard clipboard
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(String(text));
    return true;
  }
  throw new Error('Clipboard unavailable');
}

export function attachSegmentedKeyboardNav(containerId, onSelectIndex) {
  const container = $(containerId);
  if (!container) return;
  container.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const buttons = Array.from(container.querySelectorAll('.seg-btn'));
    if (!buttons.length) return;
    const cur = buttons.findIndex((b) => b.classList.contains('active'));
    const idx = cur >= 0 ? cur : 0;
    const nextIdx =
      e.key === 'ArrowRight'
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length;
    e.preventDefault();
    onSelectIndex(nextIdx);
    buttons[nextIdx]?.focus();
  });
}
