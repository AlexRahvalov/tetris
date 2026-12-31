import {
  MAX_LEADERBOARD_ENTRIES,
  formatRecordDate,
  getLastRecordId,
  loadLeaderboard
} from '@shared/leaderboard.js';
import { getUserModeStats, resolveRankTier } from '@shared/ranks.js';
import { $, escapeHtml } from '../ui/dom.js';

export function createLeaderboardAndProfileController({
  state,
  net,
  screens,
  openBottomSheet
}) {
  function syncRankedModeButtons() {
    const switchWrap = $('leaders-mode-switch');
    if (!switchWrap) return;
    const isRankedTab = state.leadersTab === 'ranked';
    switchWrap.classList.toggle('hidden', !isRankedTab);

    const activeRules = state.leadersRankedRules === 'attack' ? 'attack' : 'race';
    state.leadersRankedRules = activeRules;
    switchWrap.querySelectorAll('.mode-switch-btn').forEach((btn) => {
      const active = btn.dataset.rankedMode === activeRules;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    });
  }

  function renderLocalLeaderboardRows() {
    $('leaders-subtitle').textContent = 'Топ-10 на устройстве';
    const head = $('leaders-head');
    head.className = 'table-head cols-local';
    head.innerHTML = '<span>#</span><span>Очки</span><span>Ур.</span><span>Линии</span><span>Дата</span>';
    $('leaders-me-footer').classList.add('hidden');

    const entries = loadLeaderboard();
    const lastId = getLastRecordId(entries);
    const rows = [];
    for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
      const item = entries[i];
      if (item) {
        const isNew = item.id === lastId;
        const isTop = i === 0;
        const cls = ['leader-item', 'cols-local', isTop ? 'is-top' : '', isNew ? 'is-new' : '']
          .filter(Boolean)
          .join(' ');
        const badge = isNew ? '<span class="new-tag">НОВЫЙ</span>' : '';
        rows.push(`
          <li class="${cls}">
            <span class="leader-rank">${i + 1}</span>
            <span class="leader-score">${item.score}${badge}</span>
            <span class="leader-cell-right">${item.level}</span>
            <span class="leader-cell-right">${item.lines}</span>
            <span class="leader-date">${formatRecordDate(item.date)}</span>
          </li>
        `);
      } else {
        rows.push(`
          <li class="leader-item cols-local empty">
            <span class="leader-rank">${i + 1}</span>
            <span>—</span>
            <span class="leader-cell-right">—</span>
            <span class="leader-cell-right">—</span>
            <span class="leader-date">—</span>
          </li>
        `);
      }
    }
    $('leaders-rows').innerHTML = rows.join('');
  }

  function renderGlobalRecordsRows(data, loading = false) {
    $('leaders-subtitle').textContent = loading ? 'Загрузка...' : '1 игрок = лучший счёт';
    const head = $('leaders-head');
    head.className = 'table-head cols-records';
    head.innerHTML = '<span>#</span><span>Игрок</span><span>Очки</span><span>Линии</span>';

    const top = data?.top || [];
    const myId = net.user?.id;
    const rows = [];

    for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
      const item = top[i];
      if (item) {
        const isTop = i === 0;
        const isMe = myId && item.id === myId;
        const cls = [
          'leader-item',
          'cols-records',
          'is-clickable',
          isTop ? 'is-top' : '',
          isMe ? 'is-me' : ''
        ]
          .filter(Boolean)
          .join(' ');
        const meTag = isMe ? '<span class="new-tag me-tag">ВЫ</span>' : '';
        rows.push(`
          <li class="${cls}" data-user-id="${item.id}" role="button" tabindex="0">
            <span class="leader-rank">${item.rank}</span>
            <span class="leader-name">${escapeHtml(item.displayName)}${meTag}</span>
            <span class="leader-score leader-score-right">${item.score}</span>
            <span class="leader-cell-right">${item.lines}</span>
          </li>
        `);
      } else {
        rows.push(`
          <li class="leader-item cols-records empty">
            <span class="leader-rank">${i + 1}</span>
            <span>${loading && i === 0 ? 'Загрузка...' : '—'}</span>
            <span class="leader-cell-right">—</span>
            <span class="leader-cell-right">—</span>
          </li>
        `);
      }
    }
    $('leaders-rows').innerHTML = rows.join('');

    const footer = $('leaders-me-footer');
    footer.classList.remove('hidden');
    if (data?.me) {
      footer.classList.add('is-clickable');
      footer.dataset.userId = String(data.me.id);
      footer.innerHTML = `<span>Ваше место: #${data.me.rank}</span><span>${data.me.score} очков · ${data.me.lines} лин. →</span>`;
    } else {
      footer.classList.remove('is-clickable');
      delete footer.dataset.userId;
      footer.innerHTML = `<span>Ваше место: —</span><span>Сыграйте партию для общего зачёта</span>`;
    }
  }

  function renderGlobalRankedRows(data, loading = false, rules = 'race') {
    const modeLabel = rules === 'attack' ? 'Атака' : 'Гонка';
    $('leaders-subtitle').textContent = loading
      ? 'Загрузка...'
      : `${modeLabel} · нажмите на игрока для профиля`;
    const head = $('leaders-head');
    head.className = 'table-head cols-ranked';
    head.innerHTML = '<span>#</span><span>Игрок · Звание</span><span>Рейтинг</span><span>В/П</span>';

    const top = data?.top || [];
    const myId = net.user?.id;
    const rows = [];

    for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
      const item = top[i];
      if (item) {
        const isTop = i === 0;
        const isMe = myId && item.id === myId;
        const tier = item.rankTier || resolveRankTier(item.mmr);
        const cls = [
          'leader-item',
          'cols-ranked',
          'is-clickable',
          isTop ? 'is-top' : '',
          isMe ? 'is-me' : ''
        ]
          .filter(Boolean)
          .join(' ');
        const rankPill = `<span class="rank-pill rank-${escapeHtml(tier.id)}" title="${escapeHtml(tier.title)}">${escapeHtml(tier.short)}</span>`;
        const meTag = isMe ? '<span class="new-tag me-tag">ВЫ</span>' : '';
        rows.push(`
          <li class="${cls}" data-user-id="${item.id}" role="button" tabindex="0">
            <span class="leader-rank">${item.rank}</span>
            <span class="leader-name">${rankPill}<span>${escapeHtml(item.displayName)}</span>${meTag}</span>
            <span class="leader-score leader-score-right">${item.mmr}</span>
            <span class="leader-cell-right">${item.wins}/${item.losses}</span>
          </li>
        `);
      } else {
        rows.push(`
          <li class="leader-item cols-ranked empty">
            <span class="leader-rank">${i + 1}</span>
            <span>${loading && i === 0 ? 'Загрузка...' : '—'}</span>
            <span class="leader-cell-right">—</span>
            <span class="leader-cell-right">—</span>
          </li>
        `);
      }
    }
    $('leaders-rows').innerHTML = rows.join('');

    const footer = $('leaders-me-footer');
    footer.classList.remove('hidden');
    if (data?.me) {
      const myTier = data.me.rankTier || resolveRankTier(data.me.mmr);
      footer.classList.add('is-clickable');
      footer.dataset.userId = String(data.me.id);
      footer.innerHTML = `<span>#${data.me.rank} в «${modeLabel}» · ${escapeHtml(myTier.title)}</span><span>${data.me.mmr} MMR · Побед: ${data.me.wins} →</span>`;
    } else {
      const myStats = getUserModeStats(net.user, rules);
      footer.classList.remove('is-clickable');
      delete footer.dataset.userId;
      footer.innerHTML = `<span>${modeLabel}: ${myStats.mmr} MMR</span><span>${escapeHtml(myStats.rank.title)}</span>`;
    }
  }

  async function renderLeaderboard() {
    syncRankedModeButtons();
    const activeRules = state.leadersRankedRules === 'attack' ? 'attack' : 'race';
    $('btn-leaders-play-text').textContent =
      state.leadersTab === 'ranked'
        ? activeRules === 'attack'
          ? 'Соревнование · Атака'
          : 'Соревнование · Гонка'
        : 'Одиночная игра';

    if (state.leadersTab === 'local') {
      renderLocalLeaderboardRows();
      return;
    }

    if (state.leadersTab === 'records') {
      renderGlobalRecordsRows(state.cachedRecordsBoard, !state.cachedRecordsBoard);
      try {
        await net.flushPendingBestRecord();
        const fresh = await net.fetchRecordsLeaderboard();
        state.cachedRecordsBoard = fresh;
        if (screens.leaders.classList.contains('active') && state.leadersTab === 'records') {
          renderGlobalRecordsRows(fresh, false);
        }
      } catch {
        if (screens.leaders.classList.contains('active') && state.leadersTab === 'records') {
          $('leaders-subtitle').textContent = 'Нет связи с сервером';
        }
      }
      return;
    }

    if (state.leadersTab === 'ranked') {
      if (!state.cachedRankedBoards) {
        state.cachedRankedBoards = { race: null, attack: null };
      }
      const cached = state.cachedRankedBoards[activeRules];
      renderGlobalRankedRows(cached, !cached, activeRules);
      try {
        const fresh = await net.fetchRankedLeaderboard(activeRules);
        state.cachedRankedBoards[activeRules] = fresh;
        if (
          screens.leaders.classList.contains('active') &&
          state.leadersTab === 'ranked' &&
          state.leadersRankedRules === activeRules
        ) {
          renderGlobalRankedRows(fresh, false, activeRules);
        }
      } catch {
        if (
          screens.leaders.classList.contains('active') &&
          state.leadersTab === 'ranked' &&
          state.leadersRankedRules === activeRules
        ) {
          $('leaders-subtitle').textContent = 'Нет связи с сервером';
        }
      }
    }
  }

  function setLeaderboardTab(tab) {
    state.leadersTab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    renderLeaderboard();
  }

  function renderPlayerProfileData(profile) {
    const isMe = Boolean(net.user?.id && profile.id === net.user.id);
    $('profile-me-badge').classList.toggle('hidden', !isMe);
    $('profile-sheet-name').textContent = profile.displayName || 'Игрок';

    const raceMmr = profile.raceMmr ?? profile.mmr ?? 1000;
    const attackMmr = profile.attackMmr ?? 1000;
    const raceRank = profile.raceRank || resolveRankTier(raceMmr);
    const attackRank = profile.attackRank || resolveRankTier(attackMmr);
    const topRank = profile.rank || resolveRankTier(Math.max(raceMmr, attackMmr));

    $('profile-stat-best').textContent = String(profile.bestScore || 0);
    $('profile-stat-best-meta').textContent =
      profile.bestScore > 0
        ? `${profile.recordsRank ? `#${profile.recordsRank} · ` : ''}${profile.bestLines || 0} лин. · ур. ${profile.bestLevel || 0}`
        : 'Пока без рекорда';

    $('profile-stat-wl').textContent = topRank.title;
    $('profile-stat-wl-meta').textContent =
      profile.rankedGames > 0
        ? `Игр: ${profile.rankedGames} · Побед ${profile.winRate}%`
        : 'Стартовый дивизион';

    $('profile-stat-mmr').textContent = String(raceMmr);
    $('profile-stat-mmr-meta').textContent = `${raceRank.title}${
      profile.raceRankPos ? ` · #${profile.raceRankPos}` : ''
    } · ${profile.raceWins ?? 0}В/${profile.raceLosses ?? 0}П`;

    $('profile-stat-lines').textContent = String(attackMmr);
    $('profile-stat-lines-meta').textContent = `${attackRank.title}${
      profile.attackRankPos ? ` · #${profile.attackRankPos}` : ''
    } · ${profile.attackWins ?? 0}В/${profile.attackLosses ?? 0}П`;

    const listEl = $('profile-matches-list');
    const matches = Array.isArray(profile.recentMatches) ? profile.recentMatches : [];
    if (!matches.length) {
      listEl.innerHTML =
        '<li class="profile-matches-empty">Пока нет завершённых дуэлей 1×1</li>';
    } else {
      listEl.innerHTML = matches
        .map((m) => {
          const outcomeCls =
            m.outcome === 'win' ? 'is-win' : m.outcome === 'loss' ? 'is-loss' : 'is-draw';
          const outcomeWord =
            m.outcome === 'win' ? 'Победа' : m.outcome === 'loss' ? 'Поражение' : 'Ничья';
          const hasMmrDelta = m.kind === 'ranked' || (m.kind === 'bot' && m.mmrDelta !== 0);
          const deltaSign = m.mmrDelta > 0 ? '+' : '';
          const deltaLabel = hasMmrDelta
            ? `${deltaSign}${m.mmrDelta} MMR`
            : m.kind === 'bot'
              ? 'ТРЕНИРОВКА · БЕЗ MMR'
              : 'ПРИВАТНАЯ КОМНАТА';
          const isAttackRules = m.rules === 'attack';
          const modeTag = `<span class="profile-rules-tag ${isAttackRules ? 'is-attack' : ''}">${
            isAttackRules ? 'АТАКА' : 'ГОНКА'
          }</span>`;
          const dateStr = m.createdAt ? formatRecordDate(m.createdAt) : '';
          return `
            <li class="profile-match-item ${outcomeCls}">
              <div class="profile-match-left">
                <span class="profile-match-opp">vs ${escapeHtml(m.opponent?.displayName || 'Соперник')}</span>
                <span class="profile-match-sub">${outcomeWord} · ${modeTag} · ${m.yourLines} лин.${dateStr ? ` · ${dateStr}` : ''}</span>
              </div>
              <div class="profile-match-right">
                <span class="profile-match-score">${m.yourScore} : ${m.opponentScore}</span>
                <span class="profile-match-delta ${hasMmrDelta ? 'is-ranked' : ''}">${deltaLabel}</span>
              </div>
            </li>
          `;
        })
        .join('');
    }

    $('btn-profile-edit-nick')?.classList.toggle('hidden', !isMe);
  }

  async function openPlayerProfileSheet(userId) {
    const cleanId = Math.floor(Number(userId) || 0);
    if (cleanId <= 0) return;

    state.profileUserId = cleanId;
    const reqSeq = ++state.profileReqSeq;
    const isMe = Boolean(net.user?.id && cleanId === net.user.id);

    $('profile-me-badge').classList.toggle('hidden', !isMe);
    $('profile-sheet-name').textContent = isMe ? net.user?.displayName || 'Вы' : 'Загрузка...';
    $('profile-status-box').textContent = 'Загружаем статистику и историю дуэлей...';
    $('profile-status-box').classList.remove('hidden');
    $('profile-content-wrap').classList.add('hidden');

    openBottomSheet('profile');

    try {
      const res = await net.fetchUserProfile(cleanId);
      if (reqSeq !== state.profileReqSeq || state.sheetMode !== 'profile') return;
      if (!res?.profile) throw new Error('Профиль не найден');
      $('profile-status-box').classList.add('hidden');
      $('profile-content-wrap').classList.remove('hidden');
      renderPlayerProfileData(res.profile);
    } catch (err) {
      if (reqSeq !== state.profileReqSeq || state.sheetMode !== 'profile') return;
      $('profile-sheet-name').textContent = 'Профиль игрока';
      $('profile-status-box').textContent =
        err?.message || 'Не удалось загрузить профиль игрока';
      $('profile-status-box').classList.remove('hidden');
    }
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setLeaderboardTab(btn.dataset.tab));
  });

  document.querySelectorAll('#leaders-mode-switch .mode-switch-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.rankedMode === 'attack' ? 'attack' : 'race';
      if (state.leadersRankedRules === nextMode) return;
      state.leadersRankedRules = nextMode;
      renderLeaderboard();
    });
  });

  $('leaders-rows')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-user-id]');
    if (row?.dataset?.userId) {
      openPlayerProfileSheet(row.dataset.userId);
    }
  });

  $('leaders-rows')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('[data-user-id]');
    if (row?.dataset?.userId) {
      e.preventDefault();
      openPlayerProfileSheet(row.dataset.userId);
    }
  });

  $('leaders-me-footer')?.addEventListener('click', () => {
    const uid = $('leaders-me-footer').dataset.userId;
    if (uid) {
      openPlayerProfileSheet(uid);
    }
  });

  $('btn-profile-edit-nick')?.addEventListener('click', () => {
    openBottomSheet('nickname');
  });

  return {
    setLeaderboardTab,
    renderLeaderboard,
    openPlayerProfileSheet
  };
}
