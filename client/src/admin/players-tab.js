import { resolveRankTier } from '@shared/ranks.js';
import { escapeHtml, formatDateTime } from '../ui/dom.js';

export function getFilteredUsers(rawUsers = [], searchQuery = '', sortBy = 'mmr') {
  const users = [...rawUsers];
  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? users.filter(
        (u) =>
          String(u.displayName || '')
            .toLowerCase()
            .includes(q) ||
          String(u.tgName || '')
            .toLowerCase()
            .includes(q) ||
          String(u.username || '')
            .toLowerCase()
            .includes(q) ||
          String(u.telegramId || '').includes(q) ||
          String(u.id) === q
      )
    : users;

  if (sortBy === 'score') {
    filtered.sort((a, b) => (b.bestScore || 0) - (a.bestScore || 0) || b.mmr - a.mmr);
  } else if (sortBy === 'id') {
    filtered.sort((a, b) => b.id - a.id);
  } else {
    filtered.sort((a, b) => b.mmr - a.mmr || (b.rankedWins || 0) - (a.rankedWins || 0));
  }
  return filtered;
}

export function renderPlayersTabHtml(ui, currentUserId = null) {
  const stats = ui.data?.stats || {};
  const live = ui.data?.live || {
    onlineCount: 0,
    onlineUserIds: [],
    activeRooms: [],
    queuedUsers: []
  };
  const onlineSet = new Set(live.onlineUserIds || []);
  const users = getFilteredUsers(ui.data?.users || [], ui.searchQuery, ui.sortBy);
  const recentMatches = ui.data?.recentMatches || [];

  const liveRoomsHtml =
    live.activeRooms?.length > 0
      ? live.activeRooms
          .map((r) => {
            const mode = r.rules === 'attack' ? 'АТАКА' : 'ГОНКА';
            const kind =
              r.kind === 'ranked' ? 'Рейтинг' : r.kind === 'bot' ? 'С ботом' : `Код #${r.code}`;
            const names = r.players
              .map((p) => `${escapeHtml(p.displayName)} (${p.score})`)
              .join(' vs ');
            return `<span class="admin-pill"><span class="admin-dot is-online"></span>${kind} · ${mode}: ${names}</span>`;
          })
          .join('')
      : '<span class="admin-pill"><span class="admin-dot"></span>Активных матчей сейчас нет</span>';

  const usersHtml =
    users.length === 0
      ? '<p class="admin-empty-note">Игроки по запросу не найдены</p>'
      : users
          .map((u) => {
            const isOnline = onlineSet.has(u.id);
            const isEditing = ui.editingUserId === u.id;
            const isMe = currentUserId === u.id;
            const handle = u.username
              ? `@${escapeHtml(u.username)}`
              : `TG #${escapeHtml(u.telegramId || '—')}`;

            const raceMmr = u.raceMmr ?? u.mmr ?? 1000;
            const attackMmr = u.attackMmr ?? 1000;
            const raceTier = u.raceRank || resolveRankTier(raceMmr);
            const attackTier = u.attackRank || resolveRankTier(attackMmr);

            const editorHtml = isEditing
              ? `
                <div class="admin-editor-box" data-editor-for="${u.id}">
                  <div class="admin-editor-grid">
                    <div class="admin-field">
                      <label for="adm-nick-${u.id}">Игровой никнейм (пусто — сброс к Telegram)</label>
                      <input id="adm-nick-${u.id}" class="admin-input" type="text" maxlength="20" value="${escapeHtml(u.nickname || '')}" placeholder="${escapeHtml(u.tgName)}" />
                    </div>
                    <div class="admin-field">
                      <label for="adm-race-mmr-${u.id}">MMR · Гонка (100–5000)</label>
                      <input id="adm-race-mmr-${u.id}" class="admin-input" type="number" min="100" max="5000" value="${raceMmr}" />
                    </div>
                    <div class="admin-field">
                      <label for="adm-attack-mmr-${u.id}">MMR · Атака (100–5000)</label>
                      <input id="adm-attack-mmr-${u.id}" class="admin-input" type="number" min="100" max="5000" value="${attackMmr}" />
                    </div>
                  </div>
                  <div class="admin-editor-actions">
                    <button type="button" class="admin-btn is-primary" data-adm-act="save-user" data-uid="${u.id}">Сохранить</button>
                    <button type="button" class="admin-btn" data-adm-act="reset-user-mmr" data-uid="${u.id}">
                      ${ui.armedConfirmKey === `rmmr-${u.id}` ? 'Подтвердить сброс 1×1?' : 'Сбросить 1×1 (1000 MMR)'}
                    </button>
                    <button type="button" class="admin-btn" data-adm-act="reset-user-rec" data-uid="${u.id}">
                      ${ui.armedConfirmKey === `rrec-${u.id}` ? 'Подтвердить обнуление рекорда?' : 'Обнулить рекорд'}
                    </button>
                    ${
                      !u.isOwner && !isMe
                        ? `
                          <button type="button" class="admin-btn" data-adm-act="toggle-admin" data-uid="${u.id}" data-next="${!u.isAdmin}">
                            ${u.isAdmin ? 'Снять админа' : 'Сделать админом'}
                          </button>
                          <button type="button" class="admin-btn is-danger ${ui.armedConfirmKey === `ban-${u.id}` ? 'is-armed' : ''}" data-adm-act="toggle-ban" data-uid="${u.id}" data-next="${!u.isBanned}">
                            ${u.isBanned ? 'Разблокировать' : 'Заблокировать'}
                          </button>
                          <button type="button" class="admin-btn is-danger ${ui.armedConfirmKey === `del-${u.id}` ? 'is-armed' : ''}" data-adm-act="delete-user" data-uid="${u.id}">
                            ${ui.armedConfirmKey === `del-${u.id}` ? 'Точно удалить аккаунт?' : 'Удалить'}
                          </button>
                        `
                        : ''
                    }
                    <button type="button" class="admin-btn" data-adm-act="close-edit">Закрыть</button>
                  </div>
                </div>
              `
              : '';

            return `
              <div>
                <div class="admin-user-row ${u.isBanned ? 'is-banned-row' : ''}">
                  <div class="admin-user-main">
                    <div class="admin-user-name-line">
                      <span>#${u.id} ${escapeHtml(u.displayName)}</span>
                      ${isOnline ? '<span class="admin-badge is-online">ОНЛАЙН</span>' : ''}
                      ${u.isAdmin ? '<span class="admin-badge is-admin">АДМИН</span>' : ''}
                      ${u.isBanned ? '<span class="admin-badge is-banned">БАН</span>' : ''}
                    </div>
                    <span class="admin-user-sub">${escapeHtml(u.tgName)} · ${handle} · Сессий: ${u.activeSessions || 0}</span>
                  </div>
                  <div class="admin-user-stat">
                    <span class="admin-stat-val">Г: ${raceMmr} <span class="rank-pill rank-${escapeHtml(raceTier.id)}">${escapeHtml(raceTier.short)}</span> · А: ${attackMmr} <span class="rank-pill rank-${escapeHtml(attackTier.id)}">${escapeHtml(attackTier.short)}</span></span>
                    <span class="admin-stat-sub">Гонка ${u.raceWins ?? 0}В/${u.raceLosses ?? 0}П · Атака ${u.attackWins ?? 0}В/${u.attackLosses ?? 0}П</span>
                  </div>
                  <div class="admin-user-stat">
                    <span class="admin-stat-val">${u.bestScore || 0}</span>
                    <span class="admin-stat-sub">Рекорд · ${u.bestLines || 0} лин.</span>
                  </div>
                  <div>
                    <button type="button" class="admin-btn" data-adm-act="toggle-edit" data-uid="${u.id}">
                      ${isEditing ? 'Свернуть' : 'Управлять'}
                    </button>
                  </div>
                </div>
                ${editorHtml}
              </div>
            `;
          })
          .join('');

  const matchesHtml =
    recentMatches.length === 0
      ? '<p class="admin-empty-note">История матчей 1×1 сейчас пуста</p>'
      : `<div class="admin-events-list">${recentMatches
          .map((m) => {
            const tag = m.rules === 'attack' ? 'АТАКА' : 'ГОНКА';
            const kind =
              m.kind === 'ranked' ? 'Рейтинг' : m.kind === 'bot' ? 'С ботом' : 'Комната';
            const deltaText =
              m.p1?.mmrDelta && m.p1.mmrDelta !== 0
                ? ` [${m.p1.mmrDelta > 0 ? '+' : ''}${m.p1.mmrDelta} MMR]`
                : '';
            return `
              <div class="admin-event-item">
                <span><strong>${kind} · ${tag}</strong> — ${escapeHtml(m.p1.displayName)} (${m.p1.score}) vs ${escapeHtml(m.p2.displayName)} (${m.p2.score})${escapeHtml(deltaText)}</span>
                <span class="admin-user-sub">${formatDateTime(m.createdAt)}</span>
              </div>
            `;
          })
          .join('')}</div>`;

  return `
    <div class="admin-kpi-grid">
      <div class="admin-kpi-card">
        <span class="admin-kpi-label">Всего игроков</span>
        <div class="admin-kpi-num">${stats.totalUsers || 0}</div>
        <span class="admin-kpi-meta">Админов: ${stats.adminUsers || 1} · Бан: ${stats.bannedUsers || 0}</span>
      </div>
      <div class="admin-kpi-card">
        <span class="admin-kpi-label">Онлайн сейчас</span>
        <div class="admin-kpi-num is-green">${live.onlineCount || 0}</div>
        <span class="admin-kpi-meta">В очереди: ${live.queuedCount || 0} · Комнат: ${live.activeRooms?.length || 0}</span>
      </div>
      <div class="admin-kpi-card">
        <span class="admin-kpi-label">Матчей 1×1 в базе</span>
        <div class="admin-kpi-num is-blue">${stats.totalMatches || 0}</div>
        <span class="admin-kpi-meta">Люди: ${stats.rankedMatches || 0} · Бот: ${stats.botMatches || 0} · Код: ${stats.roomMatches || 0}</span>
      </div>
      <div class="admin-kpi-card">
        <span class="admin-kpi-label">Активных сессий</span>
        <div class="admin-kpi-num">${stats.activeSessions || 0}</div>
        <span class="admin-kpi-meta">Авторизации Telegram</span>
      </div>
    </div>

    <section class="admin-card">
      <div class="admin-card-head">
        <h3 class="admin-card-title"><span class="group-square sq-cyan"></span>Сейчас на сервере</h3>
      </div>
      <div class="admin-live-pills">${liveRoomsHtml}</div>
    </section>

    <section class="admin-card">
      <div class="admin-card-head">
        <h3 class="admin-card-title"><span class="group-square sq-blue"></span>Управление игроками</h3>
        <button
          type="button"
          class="admin-btn is-danger ${ui.armedConfirmKey === 'reset-all-comp' ? 'is-armed' : ''}"
          data-adm-act="reset-all-comp"
        >
          ${
            ui.armedConfirmKey === 'reset-all-comp'
              ? 'Нажмите ещё раз: сбросить 1×1 у ВСЕХ?'
              : 'Сбросить сезон 1×1 у всех'
          }
        </button>
      </div>

      <div class="admin-toolbar">
        <input
          id="admin-user-search"
          class="admin-input admin-search-input"
          type="search"
          placeholder="Поиск по нику, имени, @username или ID..."
          value="${escapeHtml(ui.searchQuery)}"
        />
        <select id="admin-user-sort" class="admin-select" aria-label="Сортировка игроков">
          <option value="mmr" ${ui.sortBy === 'mmr' ? 'selected' : ''}>Сортировка: по MMR</option>
          <option value="score" ${ui.sortBy === 'score' ? 'selected' : ''}>Сортировка: по рекорду</option>
          <option value="id" ${ui.sortBy === 'id' ? 'selected' : ''}>Сортировка: новые выше</option>
        </select>
      </div>

      <div class="admin-users-list">${usersHtml}</div>
    </section>

    <section class="admin-card">
      <div class="admin-card-head">
        <h3 class="admin-card-title"><span class="group-square sq-yellow"></span>Последние дуэли между игроками</h3>
      </div>
      ${matchesHtml}
    </section>
  `;
}
