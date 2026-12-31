import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { UPDATE_CHANNELS, checkForAppUpdate } from '../updater.js';
import { $, getVibeWebApp, isEmbeddedMiniApp } from '../ui/dom.js';

export function createApkUpdaterController({
  state,
  settings,
  screens,
  AppUpdater,
  onSettingsChanged
}) {
  async function openExternalUrl(url) {
    const vb = getVibeWebApp();
    if (vb && typeof vb.openLink === 'function') {
      try {
        if (String(url).startsWith('https://invibe.world/')) {
          const path = String(url).slice('https://invibe.world'.length) || '/';
          vb.openVibeLink?.(path);
        } else {
          vb.openLink(url);
        }
        return;
      } catch {
        // fall through
      }
    }
    if (Capacitor.isNativePlatform()) {
      try {
        await Browser.open({ url });
        return;
      } catch {
        // ignore
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function renderUpdatesSheet() {
    document.querySelectorAll('.sheet-channel-option').forEach((card) => {
      const active = card.dataset.channel === settings.updateChannel;
      card.classList.toggle('active', active);
      card.setAttribute('aria-pressed', String(active));
    });

    const installBtn = $('btn-install-update');
    const checkBtn = $('btn-check-update');
    const statusEl = $('updates-status');
    const hasMatchingUpdate =
      Boolean(state.updateInfo) && state.updateInfo.channel === settings.updateChannel;

    if (hasMatchingUpdate) {
      installBtn.classList.remove('hidden');
      checkBtn.classList.add('hidden');
      $('btn-install-update-text').textContent = `Установить v${state.updateInfo.version}`;
      statusEl.classList.add('has-update');
      const skipNote =
        state.updateInfo.skippedCount > 0
          ? `, промежуточных сборок пропущено: ${state.updateInfo.skippedCount}`
          : '';
      statusEl.textContent = `Доступна последняя версия v${state.updateInfo.version} (${
        state.updateInfo.isPrerelease ? 'предрелиз' : 'стабильный релиз'
      }${skipNote}).`;
    } else {
      installBtn.classList.add('hidden');
      checkBtn.classList.remove('hidden');
      statusEl.classList.remove('has-update');
    }
  }

  function applyDiscoveredUpdateUi(info) {
    state.updateInfo = info;
    const currentVer = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';
    const installBtn = $('btn-install-update');
    const statusEl = $('updates-status');
    const typeLabel = info.isPrerelease ? 'предрелиз' : 'стабильная';
    const skipShort =
      info.skippedCount > 0 ? ` · сразу последняя (+${info.skippedCount} пропущено)` : '';
    $('update-title').textContent = `Доступна версия v${info.version}`;
    $('update-sub').textContent = `Канал: ${typeLabel} · у вас v${currentVer}${skipShort}`;
    $('update-banner').classList.remove('hidden');

    installBtn.classList.remove('hidden');
    $('btn-check-update')?.classList.add('hidden');
    $('btn-install-update-text').textContent = `Установить v${info.version}`;
    statusEl.classList.add('has-update');
    const skipDetail =
      info.skippedCount > 0
        ? `, промежуточных сборок пропущено: ${info.skippedCount}`
        : '';
    statusEl.textContent = `Найдена последняя версия v${info.version} (${
      info.isPrerelease ? 'предрелиз' : 'стабильный релиз'
    }${skipDetail}).`;
  }

  async function runUpdateCheck(manual = false, { force = false } = {}) {
    if (typeof __APP_VERSION__ === 'undefined' || isEmbeddedMiniApp() || state.updateInstalling) {
      return state.updateInfo;
    }
    const statusEl = $('updates-status');
    const checkText = $('btn-check-update-text');
    const installBtn = $('btn-install-update');
    const channel = settings.updateChannel;
    const channelLabel =
      channel === UPDATE_CHANNELS.PRERELEASE ? 'предрелизных патчей' : 'стабильной ветки';

    try {
      if (manual) {
        checkText.textContent = 'Проверяем...';
        statusEl.classList.remove('has-update');
        statusEl.textContent = `Ищем последнюю сборку канала ${channelLabel}...`;
      }
      const info = await checkForAppUpdate(__APP_VERSION__, channel, {
        force: Boolean(manual || force)
      });
      state.lastUpdateCheckAt = Date.now();

      if (info.hasUpdate) {
        applyDiscoveredUpdateUi(info);
      } else {
        state.updateInfo = null;
        $('update-banner').classList.add('hidden');
        installBtn.classList.add('hidden');
        $('btn-check-update')?.classList.remove('hidden');
        statusEl.classList.remove('has-update');
        if (manual) {
          statusEl.textContent = info.latestInChannel
            ? `У вас уже установлена последняя версия канала (v${__APP_VERSION__}).`
            : `В стабильной ветке пока нет более новых релизов (сейчас установлена v${__APP_VERSION__}).`;
        }
      }
      if (screens.settings.classList.contains('active')) {
        onSettingsChanged?.();
      }
      return state.updateInfo;
    } catch {
      if (manual) {
        statusEl.classList.remove('has-update');
        statusEl.textContent = 'Не удалось проверить обновления. Проверьте подключение к интернету.';
      }
      return state.updateInfo;
    } finally {
      if (manual) {
        checkText.textContent = 'Проверить обновления';
      }
    }
  }

  async function triggerUpdateInstall() {
    if (state.updateInstalling) return;
    const bannerBtn = $('btn-update-download');
    const bannerSub = $('update-sub');
    const sectionBtn = $('btn-install-update');
    const sectionBtnText = $('btn-install-update-text');
    const statusEl = $('updates-status');

    state.updateInstalling = true;
    bannerBtn.disabled = true;
    sectionBtn.disabled = true;

    if (typeof __APP_VERSION__ !== 'undefined' && !isEmbeddedMiniApp()) {
      bannerBtn.textContent = '...';
      sectionBtnText.textContent = 'Проверяем актуальную версию...';
      statusEl.textContent = 'Проверяем, не вышла ли более свежая сборка...';
      try {
        const fresh = await Promise.race([
          checkForAppUpdate(__APP_VERSION__, settings.updateChannel, { force: true }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500))
        ]);
        state.lastUpdateCheckAt = Date.now();
        if (fresh?.hasUpdate) {
          applyDiscoveredUpdateUi(fresh);
        } else if (fresh && !fresh.hasUpdate) {
          state.updateInfo = null;
          $('update-banner').classList.add('hidden');
          sectionBtn.classList.add('hidden');
          $('btn-check-update')?.classList.remove('hidden');
          statusEl.classList.remove('has-update');
          statusEl.textContent = `У вас уже актуальная версия (v${__APP_VERSION__}).`;
          state.updateInstalling = false;
          bannerBtn.disabled = false;
          sectionBtn.disabled = false;
          return;
        }
      } catch {
        // Proceed with currently known updateInfo if quick refresh timed out
      }
    }

    const info = state.updateInfo;
    if (!info?.apkUrl) {
      state.updateInstalling = false;
      bannerBtn.disabled = false;
      sectionBtn.disabled = false;
      if (info?.releaseUrl) openExternalUrl(info.releaseUrl);
      return;
    }
    if (!Capacitor.isNativePlatform()) {
      state.updateInstalling = false;
      bannerBtn.disabled = false;
      sectionBtn.disabled = false;
      openExternalUrl(info.apkUrl);
      return;
    }

    bannerBtn.textContent = '0%';
    sectionBtnText.textContent = `Загрузка v${info.version} (0%)...`;
    bannerSub.textContent = `Скачиваем последнюю v${info.version}...`;
    statusEl.textContent = `Скачиваем последнюю сборку v${info.version} во временную папку...`;

    let listener = null;
    try {
      listener = await AppUpdater.addListener('downloadProgress', (prog) => {
        const pct = prog?.percent ?? 0;
        bannerBtn.textContent = `${pct}%`;
        bannerSub.textContent = `v${info.version} · загружено ${pct}%`;
        sectionBtnText.textContent = `Загрузка v${info.version} (${pct}%)...`;
        statusEl.textContent = `Скачивание v${info.version}: ${pct}%...`;
      });
      const res = await AppUpdater.downloadAndInstall({
        url: info.apkUrl,
        fileName: info.apkName || `tetris-classic-v${info.version}.apk`
      });
      if (res?.status === 'needs_permission') {
        bannerSub.textContent = 'Разрешите установку и нажмите снова';
        bannerBtn.textContent = 'Обновить';
        sectionBtnText.textContent = `Установить v${info.version}`;
        statusEl.textContent = 'Разрешите установку из этого источника и нажмите «Установить» снова.';
      } else {
        bannerSub.textContent = `Открыт установщик v${info.version}`;
        bannerBtn.textContent = 'Готово';
        sectionBtnText.textContent = 'Открыт установщик';
        statusEl.textContent = `Запущен системный установщик Android для версии v${info.version}.`;
      }
    } catch (err) {
      const msg = err?.message || 'Ошибка загрузки';
      bannerSub.textContent = msg;
      bannerBtn.textContent = 'Повторить';
      sectionBtnText.textContent = `Повторить (v${info.version})`;
      statusEl.textContent = msg;
    } finally {
      state.updateInstalling = false;
      bannerBtn.disabled = false;
      sectionBtn.disabled = false;
      if (listener?.remove) listener.remove();
    }
  }

  $('btn-update-close')?.addEventListener('click', () => $('update-banner').classList.add('hidden'));
  $('btn-update-download')?.addEventListener('click', triggerUpdateInstall);
  $('btn-install-update')?.addEventListener('click', triggerUpdateInstall);

  return {
    openExternalUrl,
    renderUpdatesSheet,
    runUpdateCheck,
    triggerUpdateInstall
  };
}
