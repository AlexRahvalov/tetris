import './admin.css';
import { escapeHtml } from './ui/dom.js';
import { renderPlayersTabHtml } from './admin/players-tab.js';
import { renderBotTabHtml } from './admin/bot-tab.js';

export function createAdminPanel({ rootEl, net, onBack, showToast }) {
  rootEl.innerHTML = '<div class="admin-scroll"><div class="admin-shell"></div></div>';
  const scrollEl = rootEl.querySelector('.admin-scroll');
  const shellEl = rootEl.querySelector('.admin-shell');

  const ui = {
    tab: 'players',
    loading: false,
    error: '',
    data: null,
    searchQuery: '',
    sortBy: 'mmr',
    editingUserId: null,
    botMode: 'race',
    selectedBucket: 'intermediate',
    armedConfirmKey: null,
    armedTimer: null
  };

  function armTwoStepConfirm(key) {
    if (ui.armedConfirmKey === key) {
      clearTimeout(ui.armedTimer);
      ui.armedConfirmKey = null;
      return true;
    }
    clearTimeout(ui.armedTimer);
    ui.armedConfirmKey = key;
    render();
    ui.armedTimer = setTimeout(() => {
      ui.armedConfirmKey = null;
      render();
    }, 3500);
    return false;
  }

  async function refresh() {
    if (ui.loading) return;
    ui.loading = true;
    ui.error = '';
    render();
    try {
      const overview = await net.fetchAdminOverview();
      ui.data = overview;
      ui.error = '';
      if (
        overview?.bot?.buckets &&
        !overview.bot.buckets.find((b) => b.id === ui.selectedBucket)?.sampleGames
      ) {
        const withData = overview.bot.buckets.find((b) => b.sampleGames > 0 || b.botDuels > 0);
        if (withData) ui.selectedBucket = withData.id;
      }
    } catch (err) {
      ui.error = err?.message || 'Не удалось загрузить данные админ-панели';
    } finally {
      ui.loading = false;
      render();
    }
  }

  function render({ resetScroll = false } = {}) {
    if (!shellEl || !scrollEl) return;
    const prevScrollTop = resetScroll ? 0 : scrollEl.scrollTop;

    const bodyHtml = ui.error
      ? `<div class="admin-card"><p class="admin-empty-note">${escapeHtml(ui.error)}</p></div>`
      : !ui.data
        ? '<div class="admin-card"><p class="admin-empty-note">Загрузка данных сервера...</p></div>'
        : ui.tab === 'bot'
          ? renderBotTabHtml(ui)
          : renderPlayersTabHtml(ui, net.user?.id || null);

    shellEl.innerHTML = `
      <header class="admin-header">
        <div class="admin-title-group">
          <span class="admin-kicker"><span class="group-square sq-red"></span>ВЕБ-УПРАВЛЕНИЕ СЕРВЕРОМ</span>
          <h1 class="admin-title">Админ-панель</h1>
        </div>
        <div class="admin-header-actions">
          <button type="button" class="admin-btn" data-adm-act="refresh" ${ui.loading ? 'disabled' : ''}>
            ${ui.loading ? 'Обновление...' : '↻ Обновить'}
          </button>
          <button type="button" class="admin-btn is-primary" data-adm-act="back">
            ← В игру
          </button>
        </div>
      </header>

      <nav class="admin-tabs" role="tablist" aria-label="Разделы админ-панели">
        <button
          type="button"
          role="tab"
          aria-selected="${ui.tab === 'players'}"
          class="admin-tab-btn ${ui.tab === 'players' ? 'active' : ''}"
          data-adm-tab="players"
        >
          Игроки и онлайн
        </button>
        <button
          type="button"
          role="tab"
          aria-selected="${ui.tab === 'bot'}"
          class="admin-tab-btn ${ui.tab === 'bot' ? 'active' : ''}"
          data-adm-tab="bot"
        >
          Развитие бота
        </button>
      </nav>

      ${bodyHtml}
    `;

    scrollEl.scrollTop = prevScrollTop;
  }

  rootEl.addEventListener('input', (e) => {
    if (e.target.id === 'admin-user-search') {
      const pos = e.target.selectionStart;
      ui.searchQuery = e.target.value;
      render();
      const input = document.getElementById('admin-user-search');
      if (input) {
        input.focus();
        try {
          input.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
      }
    }
  });

  rootEl.addEventListener('change', (e) => {
    if (e.target.id === 'admin-user-sort') {
      ui.sortBy = e.target.value;
      render();
    }
  });

  rootEl.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('[data-adm-tab]');
    if (tabBtn) {
      ui.tab = tabBtn.dataset.admTab;
      ui.armedConfirmKey = null;
      render({ resetScroll: true });
      return;
    }

    const botModeBtn = e.target.closest('[data-adm-bot-mode]');
    if (botModeBtn) {
      ui.botMode = botModeBtn.dataset.admBotMode === 'attack' ? 'attack' : 'race';
      ui.armedConfirmKey = null;
      render();
      return;
    }

    const bucketBtn = e.target.closest('[data-adm-bucket]');
    if (bucketBtn) {
      ui.selectedBucket = bucketBtn.dataset.admBucket;
      ui.armedConfirmKey = null;
      render();
      return;
    }

    const actBtn = e.target.closest('[data-adm-act]');
    if (!actBtn) return;

    const act = actBtn.dataset.admAct;
    const uid = Number(actBtn.dataset.uid || 0);

    try {
      if (act === 'back') {
        onBack?.();
        return;
      }
      if (act === 'refresh') {
        await refresh();
        return;
      }
      if (act === 'toggle-edit') {
        ui.editingUserId = ui.editingUserId === uid ? null : uid;
        ui.armedConfirmKey = null;
        render();
        return;
      }
      if (act === 'close-edit') {
        ui.editingUserId = null;
        ui.armedConfirmKey = null;
        render();
        return;
      }
      if (act === 'save-user') {
        const nickEl = document.getElementById(`adm-nick-${uid}`);
        const raceMmrEl = document.getElementById(`adm-race-mmr-${uid}`);
        const attackMmrEl = document.getElementById(`adm-attack-mmr-${uid}`);
        await net.adminUpdateUser(uid, {
          nickname: nickEl ? nickEl.value : undefined,
          raceMmr: raceMmrEl ? Number(raceMmrEl.value) : undefined,
          attackMmr: attackMmrEl ? Number(attackMmrEl.value) : undefined
        });
        showToast?.('Данные игрока сохранены');
        await refresh();
        return;
      }
      if (act === 'toggle-admin') {
        const nextAdmin = actBtn.dataset.next === 'true';
        await net.adminUpdateUser(uid, { isAdmin: nextAdmin });
        showToast?.(nextAdmin ? 'Права админа выданы' : 'Права админа сняты');
        await refresh();
        return;
      }
      if (act === 'toggle-ban') {
        const nextBanned = actBtn.dataset.next === 'true';
        if (nextBanned && !armTwoStepConfirm(`ban-${uid}`)) return;
        await net.adminUpdateUser(uid, { isBanned: nextBanned });
        showToast?.(nextBanned ? 'Игрок заблокирован' : 'Игрок разблокирован');
        await refresh();
        return;
      }
      if (act === 'reset-user-mmr') {
        if (!armTwoStepConfirm(`rmmr-${uid}`)) return;
        await net.adminResetUserCompetitive(uid);
        showToast?.('Рейтинг 1×1 игрока сброшен к 1000 MMR');
        await refresh();
        return;
      }
      if (act === 'reset-user-rec') {
        if (!armTwoStepConfirm(`rrec-${uid}`)) return;
        await net.adminResetUserRecord(uid);
        showToast?.('Личный рекорд игрока обнулён');
        await refresh();
        return;
      }
      if (act === 'delete-user') {
        if (!armTwoStepConfirm(`del-${uid}`)) return;
        await net.adminDeleteUser(uid);
        ui.editingUserId = null;
        showToast?.('Аккаунт игрока удалён');
        await refresh();
        return;
      }
      if (act === 'reset-all-comp') {
        if (!armTwoStepConfirm('reset-all-comp')) return;
        const res = await net.adminResetAllCompetitive();
        showToast?.(`Сезон 1×1 сброшен (игроков: ${res?.resetUsers || 0})`);
        await refresh();
        return;
      }
      if (act === 'reset-bot-neural') {
        if (!armTwoStepConfirm('rbot-neural')) return;
        await net.adminResetBotLearning('neural');
        showToast?.('Нейросеть самообучения сброшена');
        await refresh();
        return;
      }
      if (act === 'reset-bot-bucket') {
        const bId = actBtn.dataset.bucket;
        if (!armTwoStepConfirm(`rbot-${bId}`)) return;
        await net.adminResetBotLearning(bId);
        showToast?.('Обучение выбранной корзины сброшено');
        await refresh();
        return;
      }
      if (act === 'reset-bot-all') {
        if (!armTwoStepConfirm('rbot-all')) return;
        await net.adminResetBotLearning('all');
        showToast?.('Всё обучение бота сброшено к базовым значениям');
        await refresh();
      }
    } catch (err) {
      showToast?.(err?.message || 'Ошибка выполнения действия', 2200);
    }
  });

  return {
    open() {
      refresh();
    },
    close() {
      clearTimeout(ui.armedTimer);
      ui.armedConfirmKey = null;
    }
  };
}
