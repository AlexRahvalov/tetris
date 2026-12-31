import { Capacitor } from '@capacitor/core';
import { $, getTelegramWebApp, getVibeWebApp, isEmbeddedMiniApp } from '../ui/dom.js';

export function extractRoomCodeFromStartParam(param) {
  if (!param) return null;
  const match = String(param).trim().match(/^(?:room_)?(\d{4})$/i);
  return match ? match[1] : null;
}

export function extractRoomCodeFromUrl(rawUrl) {
  if (!rawUrl) return null;
  const raw = String(rawUrl);
  const match = raw.match(/[?&]room=(\d{4})(?:\D|$)/);
  if (match) return match[1];
  const startAppMatch = raw.match(/[?&](?:tgWebAppStartParam|startapp)=(?:room_)?(\d{4})(?:\D|$)/i);
  if (startAppMatch) return startAppMatch[1];
  try {
    const parsed = new URL(raw, 'https://tetris.rahvalov.by');
    const fromRoom = (parsed.searchParams.get('room') || '').replace(/\D/g, '').slice(0, 4);
    if (fromRoom.length === 4) return fromRoom;
    return (
      extractRoomCodeFromStartParam(parsed.searchParams.get('tgWebAppStartParam')) ||
      extractRoomCodeFromStartParam(parsed.searchParams.get('startapp'))
    );
  } catch {
    return null;
  }
}

export function setupAndroidBrowserOpenAppBanner(roomCode = null) {
  if (Capacitor.isNativePlatform() || isEmbeddedMiniApp()) return;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (!/Android/i.test(ua)) return;

  const banner = $('open-app-banner');
  const titleEl = $('open-app-title');
  const subEl = $('open-app-sub');
  const linkEl = $('btn-open-native-app');
  const closeEl = $('btn-open-app-close');
  if (!banner || !linkEl) return;

  const query = roomCode ? `?room=${encodeURIComponent(roomCode)}` : '';
  const customSchemeUrl = `tetris://open${query}`;
  const fallback = `https://tetris.rahvalov.by/${query}`;
  // Use scheme=tetris + host=open in intent:// so OEMs with 0 verified HTTPS links always open the app
  const intentUrl = `intent://open${query}#Intent;scheme=tetris;package=com.alexrahvalov.tetris;S.browser_fallback_url=${encodeURIComponent(
    fallback
  )};end`;

  linkEl.href = intentUrl;
  if (roomCode) {
    banner.classList.add('is-invite');
    if (titleEl) titleEl.textContent = `Комната #${roomCode} — открыть в игре`;
    if (subEl) subEl.textContent = 'Нажмите «В игру», чтобы войти через приложение';

    const handoffOverlay = $('invite-handoff-overlay');
    const handoffCode = $('handoff-room-code');
    const handoffOpenBtn = $('btn-handoff-open-app');
    const handoffStayBtn = $('btn-handoff-stay-web');
    if (handoffOverlay && handoffOpenBtn) {
      if (handoffCode) handoffCode.textContent = roomCode;
      handoffOpenBtn.href = intentUrl;
      handoffOverlay.classList.remove('hidden');
      handoffStayBtn?.addEventListener('click', () => handoffOverlay.classList.add('hidden'));
    }

    setTimeout(() => {
      try {
        window.location.href = customSchemeUrl;
      } catch {
        // ignore if browser requires user tap
      }
    }, 80);
  }

  banner.classList.remove('hidden');
  closeEl?.addEventListener('click', () => banner.classList.add('hidden'));
}

export function syncMiniAppChrome({ state, screens, engine }) {
  const host = getTelegramWebApp() || getVibeWebApp();
  if (!host) return;

  try {
    const onSubView =
      Boolean(state.sheetMode) ||
      !$('poster-overlay').classList.contains('hidden') ||
      screens.game.classList.contains('active') ||
      screens.leaders.classList.contains('active') ||
      screens.settings.classList.contains('active');

    if (onSubView) {
      host.BackButton?.show?.();
    } else {
      host.BackButton?.hide?.();
    }

    const inActiveMatch =
      screens.game.classList.contains('active') && state.running && !engine.gameOver;
    if (inActiveMatch) {
      host.enableClosingConfirmation?.();
    } else {
      host.disableClosingConfirmation?.();
    }
  } catch {
    // ignore on older clients
  }
}

export function initTelegramMiniAppEnvironment({ screens, fitBoardCanvas, syncChrome }) {
  const tg = getTelegramWebApp();
  if (!tg) return null;

  document.documentElement.classList.add('is-tg-miniapp');
  try {
    tg.ready?.();
    tg.expand?.();
    tg.disableVerticalSwipes?.();
    tg.BackButton?.onClick?.(() => {
      window.__handleAndroidBack?.();
      syncChrome();
    });
    tg.onEvent?.('viewportChanged', () => {
      if (screens.game.classList.contains('active')) {
        requestAnimationFrame(fitBoardCanvas);
      }
    });
  } catch {
    // ignore SDK capability differences across Telegram clients
  }
  return tg;
}

export function initVibeMiniAppEnvironment({ screens, fitBoardCanvas, syncChrome }) {
  const vb = getVibeWebApp();
  if (!vb) return null;

  document.documentElement.classList.add('is-vibe-miniapp');
  try {
    vb.ready?.();
    vb.expand?.();
    vb.BackButton?.onClick?.(() => {
      window.__handleAndroidBack?.();
      syncChrome();
    });
    vb.onEvent?.('viewportChanged', () => {
      if (screens.game.classList.contains('active')) {
        requestAnimationFrame(fitBoardCanvas);
      }
    });
  } catch {
    // ignore SDK capability differences across Vibe clients
  }
  return vb;
}
