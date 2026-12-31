import { Capacitor } from '@capacitor/core';
import { renderQrSvg } from '@shared/qr-svg.js';
import { DEFAULT_BOT_USERNAME } from '../network.js';
import { $, isEmbeddedMiniApp } from '../ui/dom.js';

export function createAuthController({
  state,
  net,
  AppUpdater,
  openBottomSheet,
  closeBottomSheet,
  openExternalUrl,
  onAuthenticated
}) {
  function stopAuthPolling() {
    clearInterval(state.authPollTimer);
    state.authPollTimer = null;
    state.authProvider = null;
    state.authCode = null;
    state.authCommand = null;
    state.authPollingBusy = false;
  }

  function completeAuthentication() {
    stopAuthPolling();
    $('auth-qr-card')?.classList.add('hidden');
    closeBottomSheet(false);
    $('btn-auth-copy-code')?.classList.add('hidden');
    onAuthenticated?.();
  }

  async function checkPendingTelegramPoll() {
    if (!state.authCode || state.authPollingBusy || net.hasSession()) return;
    state.authPollingBusy = true;
    try {
      const isVibe = state.authProvider === 'vibe';
      const res = isVibe
        ? await net.pollVibeBotAuth(state.authCode)
        : await net.pollTelegramBotAuth(state.authCode);
      if (res?.status === 'approved' && res.token && res.user) {
        net.setSession(res.token, res.user);
        completeAuthentication();
      } else if (res?.status === 'expired' || res?.status === 'not_found') {
        stopAuthPolling();
        $('auth-status').textContent = isVibe
          ? 'Время ожидания кода Vibe истекло. Выберите сервис ещё раз.'
          : 'Время ожидания кода Telegram истекло. Выберите сервис ещё раз.';
      }
    } catch {
      // keep polling quietly while user switches back from bot
    } finally {
      state.authPollingBusy = false;
    }
  }

  function mountTelegramWebWidgetIfNeeded() {
    if (Capacitor.isNativePlatform()) return;
    const wrap = $('tg-widget-wrap');
    if (!wrap) return;
    wrap.classList.remove('hidden');
    if (state.tgWidgetMounted) return;
    state.tgWidgetMounted = true;

    window.__onTelegramWidgetAuth = async (tgUser) => {
      try {
        $('auth-status').textContent = 'Проверяем подпись Telegram...';
        await net.loginWithTelegramWidget(tgUser);
        completeAuthentication();
      } catch (err) {
        $('auth-status').textContent = err.message || 'Ошибка входа через виджет Telegram';
      }
    };

    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://telegram.org/js/telegram-widget.js?22';
    script.setAttribute('data-telegram-login', DEFAULT_BOT_USERNAME);
    script.setAttribute('data-size', 'large');
    script.setAttribute('data-radius', '0');
    script.setAttribute('data-onauth', '__onTelegramWidgetAuth(user)');
    script.setAttribute('data-request-access', 'write');
    wrap.innerHTML = '';
    wrap.appendChild(script);
  }

  async function handleTelegramServiceChoose() {
    stopAuthPolling();
    openBottomSheet('auth_telegram');

    const statusEl = $('auth-status');
    const openBtn = $('btn-sheet-auth-open');
    const openBtnText = $('btn-sheet-auth-open-text');
    const qrCard = $('auth-qr-card');
    const qrSvgBox = $('auth-qr-svg');
    $('btn-auth-copy-code')?.classList.add('hidden');
    qrCard?.classList.add('hidden');
    mountTelegramWebWidgetIfNeeded();

    openBtn.disabled = true;
    openBtnText.textContent = 'Подключаемся...';
    statusEl.textContent = 'Создаём защищённый код входа через Telegram...';

    try {
      const start = await net.startTelegramBotAuth();
      state.authProvider = 'telegram';
      state.authCode = start.code;
      state.authDeepLink = start.deepLink;
      state.authPollTimer = setInterval(checkPendingTelegramPoll, 1500);
      openBtnText.textContent = `Открыть @${start.botUsername}`;
      openBtn.disabled = false;

      if (!Capacitor.isNativePlatform() && !isEmbeddedMiniApp() && qrCard && qrSvgBox) {
        try {
          qrSvgBox.innerHTML = renderQrSvg(start.deepLink);
          qrCard.classList.remove('hidden');
        } catch {
          qrCard.classList.add('hidden');
        }
      }

      if (Capacitor.isNativePlatform()) {
        const launchRes = await AppUpdater.openTelegramLink({
          tgUrl: start.tgLink,
          httpsUrl: start.deepLink
        });
        if (launchRes?.ok && launchRes?.launchedApp) {
          statusEl.textContent = `Нажмите «Запустить» (Start) в боте @${start.botUsername} и вернитесь в игру — вход выполнится автоматически.`;
        } else {
          statusEl.textContent =
            'Приложение Telegram не найдено на устройстве. Нажмите кнопку ниже, чтобы подтвердить вход в браузере.';
        }
      } else {
        statusEl.textContent = `Нажмите кнопку ниже (или кнопку виджета Telegram) и подтвердите «Start» в боте @${start.botUsername}.`;
      }
    } catch (err) {
      statusEl.textContent =
        err?.message || 'Не удалось связаться с сервером. Проверьте подключение к интернету.';
      openBtnText.textContent = 'Повторить';
      openBtn.disabled = false;
    }
  }

  $('btn-choose-telegram')?.addEventListener('click', handleTelegramServiceChoose);

  /* [VIBE AUTH TEMPORARILY COMMENTED OUT]
  async function handleVibeServiceChoose() {
    stopAuthPolling();
    openBottomSheet('auth_vibe');

    const statusEl = $('auth-status');
    const copyBox = $('btn-auth-copy-code');
    const codeValEl = $('auth-code-value');
    const codeBadgeEl = $('auth-code-badge');
    const openBtn = $('btn-sheet-auth-open');
    const openBtnText = $('btn-sheet-auth-open-text');

    $('tg-widget-wrap')?.classList.add('hidden');
    copyBox?.classList.add('hidden');
    openBtn.disabled = true;
    openBtnText.textContent = 'Подключаемся...';
    statusEl.textContent = 'Создаём код авторизации Vibe...';

    try {
      const start = await net.startVibeBotAuth();
      state.authProvider = 'vibe';
      state.authCode = start.code;
      state.authCommand = start.command;
      state.authDeepLink = start.directLoginUrl || start.profileUrl;
      if (start.appUrl) {
        const slug = start.appUrl.split('/apps/')[1];
        if (slug) state.vibeAppShortName = slug;
      }
      state.authPollTimer = setInterval(checkPendingTelegramPoll, 1500);

      let copied = false;
      try {
        await copyTextSafe(start.command);
        copied = true;
      } catch {
        copied = false;
      }

      if (copyBox && codeValEl && codeBadgeEl) {
        codeValEl.textContent = start.command;
        codeBadgeEl.textContent = copied ? 'СКОПИРОВАНО' : 'КОПИРОВАТЬ';
        copyBox.classList.remove('hidden');
      }

      openBtnText.textContent = start.vibeAppListed
        ? 'Подтвердить вход в Vibe'
        : `Открыть @${start.botUsername} в Vibe`;
      openBtn.disabled = false;

      statusEl.textContent = start.vibeAppListed
        ? 'Нажмите кнопку ниже для мгновенного входа через Vibe (или отправьте скопированный код боту @' +
          start.botUsername +
          ').'
        : `Код уже скопирован! Нажмите кнопку ниже, отправьте код ${start.command} боту @${start.botUsername} в Vibe и вернитесь в игру.`;
    } catch (err) {
      statusEl.textContent =
        err?.message || 'Не удалось связаться с сервером для входа через Vibe.';
      openBtnText.textContent = 'Повторить';
      openBtn.disabled = false;
    }
  }

  $('btn-choose-vibe')?.addEventListener('click', handleVibeServiceChoose);

  $('btn-auth-copy-code')?.addEventListener('click', async () => {
    if (!state.authCommand) return;
    try {
      await copyTextSafe(state.authCommand);
      if ($('auth-code-badge')) $('auth-code-badge').textContent = 'СКОПИРОВАНО!';
    } catch {
      // ignore
    }
  });
  */

  $('btn-sheet-auth-open')?.addEventListener('click', () => {
    if (!state.authCode) {
      handleTelegramServiceChoose();
      return;
    }
    if (state.authDeepLink) {
      openExternalUrl(state.authDeepLink);
    }
  });

  return {
    stopAuthPolling,
    checkPendingTelegramPoll,
    handleTelegramServiceChoose
  };
}
