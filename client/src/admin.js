import './admin.css';

const WEIGHT_LABELS = [
  { key: 'single', label: '1 линия (Single)', penalty: false },
  { key: 'double', label: '2 линии (Double)', penalty: false },
  { key: 'triple', label: '3 линии (Triple)', penalty: false },
  { key: 'tetris', label: '4 линии («Тетрис»)', penalty: false },
  { key: 'wellBonus', label: 'Боковой колодец под I', penalty: false },
  { key: 'highClearUrgency', label: 'Срочная расчистка наверху', penalty: false },
  { key: 'holes', label: 'Штраф за закрытые дыры', penalty: true },
  { key: 'coveredWeight', label: 'Нависающие блоки над дырой', penalty: true },
  { key: 'aggregateHeight', label: 'Общая высота стакана', penalty: true },
  { key: 'bumpiness', label: 'Неровность поверхности', penalty: true },
  { key: 'dangerPenalty', label: 'Опасность у потолка (>14 ряд)', penalty: true }
];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTime(ts) {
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

function renderSparklineSvg(points, { color = 'var(--blue-ink)', minHint = null, maxHint = null, suffix = '' } = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    return '<div class="admin-empty-note">Пока нет точек истории</div>';
  }
  const vals = points.map((p) => Number(p) || 0);
  const w = 280;
  const h = 104;
  const padX = 8;
  const padY = 14;

  let minV = minHint !== null ? Math.min(minHint, ...vals) : Math.min(...vals);
  let maxV = maxHint !== null ? Math.max(maxHint, ...vals) : Math.max(...vals);
  if (Math.abs(maxV - minV) < 1e-3) {
    minV -= 1;
    maxV += 1;
  }

  const coords = vals.map((v, idx) => {
    const x =
      vals.length === 1
        ? w / 2
        : padX + (idx / (vals.length - 1)) * (w - padX * 2);
    const y = padY + (1 - (v - minV) / (maxV - minV)) * (h - padY * 2);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });

  const polyline = coords.map(([x, y]) => `${x},${y}`).join(' ');
  const firstVal = vals[0];
  const lastVal = vals[vals.length - 1];
  const [lx, ly] = coords[coords.length - 1];

  return `
    <svg class="admin-chart-svg" viewBox="0 0 ${w} ${h}" role="img">
      <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="var(--line)" stroke-width="1" />
      <line x1="${padX}" y1="${padY}" x2="${w - padX}" y2="${padY}" stroke="var(--line)" stroke-dasharray="3 3" stroke-width="1" />
      ${
        coords.length > 1
          ? `<polyline fill="none" stroke="${color}" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" points="${polyline}" />`
          : ''
      }
      <circle cx="${lx}" cy="${ly}" r="4" fill="${color}" />
      <text x="${padX}" y="11" fill="var(--muted)" font-size="10" font-weight="700">Старт: ${firstVal}${suffix}</text>
      <text x="${w - padX}" y="11" text-anchor="end" fill="var(--ink)" font-size="10" font-weight="800">Сейчас: ${lastVal}${suffix}</text>
    </svg>
  `;
}

export function createAdminPanel({ rootEl, net, onBack, showToast }) {
  rootEl.innerHTML = '<div class="admin-scroll"><div class="admin-shell"></div></div>';
  const scrollEl = rootEl.querySelector('.admin-scroll');
  const shellEl = rootEl.querySelector('.admin-shell');

  const ui = {
    tab: 'players', // 'players' | 'bot'
    loading: false,
    error: '',
    data: null,
    searchQuery: '',
    sortBy: 'mmr', // 'mmr' | 'score' | 'id'
    editingUserId: null,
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
      // Auto-select first bucket with data if current has 0 games on first load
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

  function getFilteredUsers() {
    const users = [...(ui.data?.users || [])];
    const q = ui.searchQuery.trim().toLowerCase();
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

    if (ui.sortBy === 'score') {
      filtered.sort((a, b) => (b.bestScore || 0) - (a.bestScore || 0) || b.mmr - a.mmr);
    } else if (ui.sortBy === 'id') {
      filtered.sort((a, b) => b.id - a.id);
    } else {
      filtered.sort((a, b) => b.mmr - a.mmr || (b.rankedWins || 0) - (a.rankedWins || 0));
    }
    return filtered;
  }

  function renderPlayersTab() {
    const stats = ui.data?.stats || {};
    const live = ui.data?.live || { onlineCount: 0, onlineUserIds: [], activeRooms: [], queuedUsers: [] };
    const onlineSet = new Set(live.onlineUserIds || []);
    const users = getFilteredUsers();
    const recentMatches = ui.data?.recentMatches || [];

    const liveRoomsHtml =
      live.activeRooms?.length > 0
        ? live.activeRooms
            .map((r) => {
              const mode = r.rules === 'attack' ? 'АТАКА' : 'ГОНКА';
              const kind =
                r.kind === 'ranked' ? 'Рейтинг' : r.kind === 'bot' ? 'С ботом' : `Код #${r.code}`;
              const names = r.players.map((p) => `${escapeHtml(p.displayName)} (${p.score})`).join(' vs ');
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
              const isMe = net.user?.id === u.id;
              const handle = u.username ? `@${escapeHtml(u.username)}` : `TG #${escapeHtml(u.telegramId || '—')}`;

              const editorHtml = isEditing
                ? `
                  <div class="admin-editor-box" data-editor-for="${u.id}">
                    <div class="admin-editor-grid">
                      <div class="admin-field">
                        <label for="adm-nick-${u.id}">Игровой никнейм (пусто — сброс к Telegram)</label>
                        <input id="adm-nick-${u.id}" class="admin-input" type="text" maxlength="20" value="${escapeHtml(u.nickname || '')}" placeholder="${escapeHtml(u.tgName)}" />
                      </div>
                      <div class="admin-field">
                        <label for="adm-mmr-${u.id}">Рейтинг MMR (100–5000)</label>
                        <input id="adm-mmr-${u.id}" class="admin-input" type="number" min="100" max="5000" value="${u.mmr}" />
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
                      <span class="admin-stat-val">${u.mmr} MMR</span>
                      <span class="admin-stat-sub">${u.rankedWins}В / ${u.rankedLosses}П (игр: ${u.rankedGames})</span>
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
              const kind = m.kind === 'ranked' ? 'Рейтинг' : 'Комната';
              return `
                <div class="admin-event-item">
                  <span><strong>${kind} · ${tag}</strong> — ${escapeHtml(m.p1.displayName)} (${m.p1.score}) vs ${escapeHtml(m.p2.displayName)} (${m.p2.score})</span>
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
          <span class="admin-kpi-meta">Рейтинг: ${stats.rankedMatches || 0} · Комнаты: ${stats.roomMatches || 0}</span>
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

  function renderBotTab() {
    const bot = ui.data?.bot;
    if (!bot) {
      return '<p class="admin-empty-note">Данные обучения бота загружаются...</p>';
    }

    const buckets = bot.buckets || [];
    const curBucket = buckets.find((b) => b.id === ui.selectedBucket) || buckets[1] || buckets[0];
    const behPct = Math.round(((curBucket?.learnedAlpha || 0) / 0.85) * 100);
    const weightPct = Math.round(((curBucket?.weightAlpha || 0) / 0.85) * 100);

    const bucketTabsHtml = buckets
      .map(
        (b) => `
          <button
            type="button"
            class="admin-bucket-btn ${b.id === curBucket.id ? 'active' : ''}"
            data-adm-bucket="${b.id}"
          >
            <span class="admin-bucket-title">${escapeHtml(b.label)}</span>
            <span class="admin-bucket-meta">Партий: ${b.sampleGames} · Фигур: ${b.samplePieces} · Боёв: ${b.botDuels}</span>
          </button>
        `
      )
      .join('');

    const fmtDelta = (priorV, curV, unit = '', decimals = 0) => {
      const diff = curV - priorV;
      if (Math.abs(diff) < 1e-3) return '<span class="admin-delta">0</span>';
      const sign = diff > 0 ? '+' : '';
      const cls = diff > 0 ? 'is-up' : 'is-down';
      return `<span class="admin-delta ${cls}">${sign}${diff.toFixed(decimals)}${unit}</span>`;
    };

    const p = curBucket.prior;
    const c = curBucket.calibrated;
    const rawOverall = curBucket.rawBehavior?.overall;
    const rawTouch = curBucket.rawBehavior?.touch;
    const rawKbd = curBucket.rawBehavior?.keyboard;

    const weightsHtml = WEIGHT_LABELS.map(({ key, label, penalty }) => {
      const defVal = Number(bot.defaultWeights?.[key] ?? 0);
      const curVal = Number(curBucket.blendedWeights?.[key] ?? defVal);
      const [minB, maxB] = bot.weightBounds?.[key] || [-15, 24];
      const span = Math.max(0.01, maxB - minB);

      const curPos = penalty
        ? Math.max(4, Math.min(100, ((maxB - curVal) / span) * 100))
        : Math.max(4, Math.min(100, ((curVal - minB) / span) * 100));
      const defPos = penalty
        ? Math.max(2, Math.min(98, ((maxB - defVal) / span) * 100))
        : Math.max(2, Math.min(98, ((defVal - minB) / span) * 100));

      const diff = curVal - defVal;
      const diffLabel =
        Math.abs(diff) < 0.002 ? 'без сдвига' : `${diff > 0 ? '+' : ''}${diff.toFixed(2)} к базе`;

      return `
        <div class="admin-weight-row">
          <div class="admin-weight-head">
            <span>${escapeHtml(label)}</span>
            <span>${curVal.toFixed(2)} <span class="admin-metric-prior">(${diffLabel})</span></span>
          </div>
          <div class="admin-weight-bars" title="Вертикальная риска — стартовый вес (${defVal})">
            <div class="admin-weight-bar-cur ${penalty ? 'is-penalty' : ''}" style="width: ${curPos.toFixed(1)}%"></div>
            <div class="admin-weight-marker-def" style="left: ${defPos.toFixed(1)}%"></div>
          </div>
        </div>
      `;
    }).join('');

    const hist = curBucket.history || [];
    const thinkPoints = hist.map((h) => h.thinkMs);
    const hdPoints = hist.map((h) => Math.round((h.hardDropRate || 0) * 100));
    const wrPoints = hist.map((h) => h.humanWinRate);

    const inputSplitHtml = `
      <div class="admin-live-pills">
        <span class="admin-pill">
          <strong>Сенсор (телефон):</strong>
          ${
            rawTouch
              ? `${rawTouch.games} парт. · темп ${(rawTouch.avgPieceMs / 1000).toFixed(2)}с/ход · пауза ${rawTouch.thinkMs}мс · сброс ${Math.round(rawTouch.hardDropRate * 100)}% · Тетрисы ${Math.round((rawTouch.tetrisRate || 0) * 100)}%`
              : 'пока нет партий'
          }
        </span>
        <span class="admin-pill">
          <strong>Клавиатура (ПК):</strong>
          ${
            rawKbd
              ? `${rawKbd.games} парт. · темп ${(rawKbd.avgPieceMs / 1000).toFixed(2)}с/ход · пауза ${rawKbd.thinkMs}мс · сброс ${Math.round(rawKbd.hardDropRate * 100)}% · Тетрисы ${Math.round((rawKbd.tetrisRate || 0) * 100)}%`
              : 'пока нет партий'
          }
        </span>
        <span class="admin-pill">
          <strong>Прогноз бота:</strong>
          ${
            curBucket.lookaheadBranches > 0
              ? `2 фигуры (Текущая + Далее · ${curBucket.lookaheadBranches} ветвей)`
              : '1 фигура (новичок)'
          }
          ${curBucket.warmBorrowed ? ' · <span class="admin-badge is-admin">ТЁПЛЫЙ СТАРТ</span>' : ''}
        </span>
      </div>
    `;

    const diffsMeta = [
      { key: 'easy', title: 'Лёгкий · 800 MMR' },
      { key: 'match', title: 'Мой уровень (автобаланс)' },
      { key: 'master', title: 'Мастер · 1450 MMR' }
    ];
    const duelsByDiff = bot.duelsByDifficulty || {};
    const duelsByDiffHtml = `
      <div class="admin-compare-grid">
        ${diffsMeta
          .map(({ key, title }) => {
            const d = duelsByDiff[key] || { games: 0, humanWins: 0, botWins: 0, draws: 0, humanWinRate: null, avgHumanScore: null, avgBotScore: null };
            const scoreAvgText =
              d.avgHumanScore !== null && d.avgBotScore !== null
                ? `Ср. счёт: Игрок ${d.avgHumanScore} · Бот ${d.avgBotScore}`
                : `Матчей сыграно: ${d.games}`;
            return `
              <div class="admin-metric-box">
                <span class="admin-metric-name">${escapeHtml(title)}</span>
                <div class="admin-metric-vals">
                  <span>Люди ${d.humanWins} : ${d.botWins} Бот</span>
                  ${
                    d.humanWinRate !== null
                      ? `<span class="admin-delta is-up">${d.humanWinRate}% побед</span>`
                      : ''
                  }
                </div>
                <span class="admin-metric-prior">${escapeHtml(scoreAvgText)}</span>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    const eventsHtml =
      bot.recentEvents?.length > 0
        ? `<div class="admin-events-list">${bot.recentEvents
            .map(
              (ev) => `
                <div class="admin-event-item">
                  <span><strong>${escapeHtml(ev.bucketLabel)}</strong> — ${escapeHtml(ev.note || ev.eventType)}</span>
                  <span class="admin-user-sub">Опыт ${Math.round((ev.learnedAlpha || 0) * 100)}% · ${formatDateTime(ev.createdAt)}</span>
                </div>
              `
            )
            .join('')}</div>`
        : '<p class="admin-empty-note">Событий обучения пока нет</p>';

    const winBalanceText =
      (bot.totalHumanWins || 0) + (bot.totalBotWins || 0) > 0
        ? `${bot.totalHumanWins} : ${bot.totalBotWins}`
        : '0 : 0';

    const neural = bot.neural || null;
    const neuralLossPts = (neural?.history || [])
      .filter((h) => Number.isFinite(Number(h.loss)))
      .map((h) => Number(Number(h.loss).toFixed(3)));
    const neuralRewPts = (neural?.history || []).map((h) =>
      Number((Number(h.reward || 0) * 100).toFixed(1))
    );
    const neuralProbesHtml =
      neural?.probes?.length > 0
        ? `<div class="admin-weights-grid">${neural.probes
            .map((pr) => {
              const dv = Number(pr.deltaV) || 0;
              const isNeg = dv < 0;
              const barPct = Math.max(4, Math.min(100, (Math.abs(dv) / 8.0) * 100));
              const sign = dv > 0 ? '+' : '';
              return `
                <div class="admin-weight-row">
                  <div class="admin-weight-head">
                    <span>${escapeHtml(pr.label)}</span>
                    <span>${sign}${dv.toFixed(2)} ΔV <span class="admin-metric-prior">(${isNeg ? 'избегает' : dv > 0.05 ? 'поощряет' : 'нейтрально'})</span></span>
                  </div>
                  <div class="admin-weight-bars" title="Поправка нейросети в диапазоне [-8..+8]">
                    <div class="admin-weight-bar-cur ${isNeg ? 'is-penalty' : ''}" style="width: ${barPct.toFixed(1)}%"></div>
                  </div>
                </div>
              `;
            })
            .join('')}</div>`
        : '';

    const neuralCardHtml = neural
      ? `
        <section class="admin-card">
          <div class="admin-card-head">
            <h3 class="admin-card-title"><span class="group-square sq-green"></span>Самообучающаяся нейросеть ценности и RL (${escapeHtml(neural.architecture)})</h3>
            <button
              type="button"
              class="admin-btn is-danger ${ui.armedConfirmKey === 'rbot-neural' ? 'is-armed' : ''}"
              data-adm-act="reset-bot-neural"
            >
              ${ui.armedConfirmKey === 'rbot-neural' ? 'Сбросить веса нейросети?' : 'Сбросить нейросеть'}
            </button>
          </div>

          <div class="admin-progress-box">
            <div class="admin-progress-top">
              <span>Влияние нейросети на принятие решений (Value + RL)</span>
              <span>${neural.maturityPct || 0}% (эпизодов: ${neural.totalEpisodes || 0} · градиентов: ${neural.gradientSteps || 0})</span>
            </div>
            <div class="admin-progress-track">
              <div class="admin-progress-fill" style="width: ${neural.maturityPct || 0}%"></div>
            </div>
          </div>

          <div class="admin-compare-grid">
            <div class="admin-metric-box">
              <span class="admin-metric-name">Траектории игроков</span>
              <div class="admin-metric-vals">
                <span>${neural.humanEpisodes || 0}</span>
              </div>
              <span class="admin-metric-prior">Оценка выживаемости партий</span>
            </div>
            <div class="admin-metric-box">
              <span class="admin-metric-name">Собственные бои бота (RL)</span>
              <div class="admin-metric-vals">
                <span>${neural.botDuelEpisodes || 0}</span>
              </div>
              <span class="admin-metric-prior">${
                neural.avgBotPppEma !== null
                  ? `КПД бота: ${neural.avgBotPppEma} очк./фиг.`
                  : 'Обучение на своих победах и завалах'
              }</span>
            </div>
            <div class="admin-metric-box">
              <span class="admin-metric-name">Ошибка прогноза (Value Loss)</span>
              <div class="admin-metric-vals">
                <span>${neural.valueLossEma !== null ? neural.valueLossEma.toFixed(3) : '—'}</span>
                ${
                  neural.lossImprovementPct !== null && neural.lossImprovementPct !== 0
                    ? `<span class="admin-delta ${neural.lossImprovementPct > 0 ? 'is-up' : 'is-down'}">${neural.lossImprovementPct > 0 ? '−' : '+'}${Math.abs(neural.lossImprovementPct)}% ошибки</span>`
                    : ''
                }
              </div>
              <span class="admin-metric-prior">${
                neural.initialLossBaseline !== null
                  ? `Старт ошибки: ${neural.initialLossBaseline.toFixed(3)}`
                  : 'Ждёт новых партий'
              }</span>
            </div>
            <div class="admin-metric-box">
              <span class="admin-metric-name">Индекс награды в дуэлях (RL)</span>
              <div class="admin-metric-vals">
                <span>${(neural.duelRewardEma || 0) >= 0 ? '+' : ''}${((neural.duelRewardEma || 0) * 100).toFixed(1)}%</span>
              </div>
              <span class="admin-metric-prior">Баланс выживания и атак</span>
            </div>
          </div>

          ${neuralProbesHtml}

          ${
            neuralLossPts.length > 0
              ? `
                <div class="admin-charts-grid">
                  <div class="admin-chart-card">
                    <span class="admin-metric-name">Снижение ошибки прогноза (Loss)</span>
                    ${renderSparklineSvg(neuralLossPts, { color: 'var(--blue-ink)', minHint: 0 })}
                  </div>
                  <div class="admin-chart-card">
                    <span class="admin-metric-name">Индекс награды эпизодов (%)</span>
                    ${renderSparklineSvg(neuralRewPts, { color: 'var(--piece-s)', minHint: -100, maxHint: 100, suffix: '%' })}
                  </div>
                </div>
              `
              : ''
          }
        </section>
      `
      : '';

    return `
      <div class="admin-kpi-grid">
        <div class="admin-kpi-card">
          <span class="admin-kpi-label">Изучено партий</span>
          <div class="admin-kpi-num is-blue">${bot.totalGamesLearned}</div>
          <span class="admin-kpi-meta">Опыт живых игроков</span>
        </div>
        <div class="admin-kpi-card">
          <span class="admin-kpi-label">Изучено фигур</span>
          <div class="admin-kpi-num">${bot.totalPiecesLearned}</div>
          <span class="admin-kpi-meta">Замеры темпа и сбросов</span>
        </div>
        <div class="admin-kpi-card">
          <span class="admin-kpi-label">Снимков позиций</span>
          <div class="admin-kpi-num">${bot.totalMoveSamples}</div>
          <span class="admin-kpi-meta">Обучение тактики поля</span>
        </div>
        <div class="admin-kpi-card">
          <span class="admin-kpi-label">«Мой уровень» (Люди : Бот)</span>
          <div class="admin-kpi-num is-green">${winBalanceText}</div>
          <span class="admin-kpi-meta">${
            bot.overallHumanWinRate !== null
              ? `Побед игроков: ${bot.overallHumanWinRate}% · Всего боёв: ${bot.totalBotDuels}`
              : `Всего боёв с ботом: ${bot.totalBotDuels || 0}`
          }</span>
        </div>
      </div>

      <section class="admin-card">
        <div class="admin-card-head">
          <h3 class="admin-card-title"><span class="group-square sq-red"></span>Дуэли с ботом по уровням сложности</h3>
        </div>
        ${duelsByDiffHtml}
      </section>

      ${neuralCardHtml}

      <section class="admin-card">
        <div class="admin-card-head">
          <h3 class="admin-card-title"><span class="group-square sq-purple"></span>Корзины мастерства (выберите уровень)</h3>
          <div class="admin-toolbar">
            <button
              type="button"
              class="admin-btn is-danger ${ui.armedConfirmKey === `rbot-${curBucket.id}` ? 'is-armed' : ''}"
              data-adm-act="reset-bot-bucket"
              data-bucket="${curBucket.id}"
            >
              ${
                ui.armedConfirmKey === `rbot-${curBucket.id}`
                  ? 'Точно сбросить эту корзину?'
                  : 'Сбросить корзину'
              }
            </button>
            <button
              type="button"
              class="admin-btn is-danger ${ui.armedConfirmKey === 'rbot-all' ? 'is-armed' : ''}"
              data-adm-act="reset-bot-all"
            >
              ${ui.armedConfirmKey === 'rbot-all' ? 'Точно сбросить ВСЁ обучение?' : 'Сбросить всё'}
            </button>
          </div>
        </div>

        <div class="admin-bucket-tabs">${bucketTabsHtml}</div>

        <div class="admin-progress-pair">
          <div class="admin-progress-box">
            <div class="admin-progress-top">
              <span>Перенято моторики и темпа людей</span>
              <span>${Math.round((curBucket.learnedAlpha || 0) * 100)}% (из макс. 85%)</span>
            </div>
            <div class="admin-progress-track">
              <div class="admin-progress-fill" style="width: ${behPct}%"></div>
            </div>
          </div>
          <div class="admin-progress-box">
            <div class="admin-progress-top">
              <span>Перенято тактики укладки поля</span>
              <span>${Math.round((curBucket.weightAlpha || 0) * 100)}% (из макс. 85%)</span>
            </div>
            <div class="admin-progress-track">
              <div class="admin-progress-fill" style="width: ${weightPct}%"></div>
            </div>
          </div>
        </div>

        ${inputSplitHtml}

        <div class="admin-compare-grid">
          <div class="admin-metric-box">
            <span class="admin-metric-name">Пауза на раздумье</span>
            <div class="admin-metric-vals">
              <span>${c.thinkMs} мс</span>
              ${fmtDelta(p.thinkMs, c.thinkMs, ' мс', 0)}
            </div>
            <span class="admin-metric-prior">База: ${p.thinkMs} мс${rawOverall ? ` · Люди: ${rawOverall.thinkMs} мс` : ''}</span>
          </div>

          <div class="admin-metric-box">
            <span class="admin-metric-name">Скорость сдвига фигуры</span>
            <div class="admin-metric-vals">
              <span>${c.stepMs} мс</span>
              ${fmtDelta(p.stepMs, c.stepMs, ' мс', 0)}
            </div>
            <span class="admin-metric-prior">База: ${p.stepMs} мс${rawOverall ? ` · Люди: ${rawOverall.stepMs} мс` : ''}</span>
          </div>

          <div class="admin-metric-box">
            <span class="admin-metric-name">Быстрый сброс (Hard Drop)</span>
            <div class="admin-metric-vals">
              <span>${Math.round(c.hardDropRate * 100)}%</span>
              ${fmtDelta(p.hardDropRate * 100, c.hardDropRate * 100, '%', 0)}
            </div>
            <span class="admin-metric-prior">База: ${Math.round(p.hardDropRate * 100)}%${rawOverall ? ` · Люди: ${Math.round(rawOverall.hardDropRate * 100)}%` : ''}</span>
          </div>

          <div class="admin-metric-box">
            <span class="admin-metric-name">Карман «Удерж.» (Hold)</span>
            <div class="admin-metric-vals">
              <span>${Math.round(c.holdRate * 100)}%</span>
              ${fmtDelta(p.holdRate * 100, c.holdRate * 100, '%', 0)}
            </div>
            <span class="admin-metric-prior">База: ${Math.round(p.holdRate * 100)}%${rawOverall ? ` · Люди: ${Math.round(rawOverall.holdRate * 100)}%` : ''}</span>
          </div>

          <div class="admin-metric-box">
            <span class="admin-metric-name">Доля человеческих помарок</span>
            <div class="admin-metric-vals">
              <span>${(c.mistakeRate * 100).toFixed(1)}%</span>
              ${fmtDelta(p.mistakeRate * 100, c.mistakeRate * 100, '%', 1)}
            </div>
            <span class="admin-metric-prior">База: ${(p.mistakeRate * 100).toFixed(1)}%${rawOverall ? ` · Дыр/ход: ${(rawOverall.holesCreatedRate * 100).toFixed(1)}%` : ''}</span>
          </div>

          <div class="admin-metric-box">
            <span class="admin-metric-name">Автопоправка баланса</span>
            <div class="admin-metric-vals">
              <span>${curBucket.winrateOffsetMmr >= 0 ? '+' : ''}${curBucket.winrateOffsetMmr} MMR</span>
            </div>
            <span class="admin-metric-prior">Счёт в корзине — Люди ${curBucket.humanWins} : ${curBucket.botWins} Бот</span>
          </div>
        </div>
      </section>

      <section class="admin-card">
        <div class="admin-card-head">
          <h3 class="admin-card-title"><span class="group-square sq-cyan"></span>Графики эволюции корзины «${escapeHtml(curBucket.label)}»</h3>
        </div>
        <div class="admin-charts-grid">
          <div class="admin-chart-card">
            <span class="admin-metric-name">Пауза перед ходом (мс)</span>
            ${renderSparklineSvg(thinkPoints, { color: 'var(--blue-ink)', suffix: ' мс' })}
          </div>
          <div class="admin-chart-card">
            <span class="admin-metric-name">Доля быстрых сбросов (%)</span>
            ${renderSparklineSvg(hdPoints, { color: 'var(--piece-t)', minHint: 0, maxHint: 100, suffix: '%' })}
          </div>
          <div class="admin-chart-card">
            <span class="admin-metric-name">Победы игроков против бота (%)</span>
            ${renderSparklineSvg(wrPoints, { color: 'var(--piece-s)', minHint: 0, maxHint: 100, suffix: '%' })}
          </div>
        </div>
      </section>

      <section class="admin-card">
        <div class="admin-card-head">
          <h3 class="admin-card-title"><span class="group-square sq-yellow"></span>Тактические приоритеты оценки поля (риска — стартовая база)</h3>
        </div>
        <div class="admin-weights-grid">${weightsHtml}</div>
      </section>

      <section class="admin-card">
        <div class="admin-card-head">
          <h3 class="admin-card-title"><span class="group-square sq-blue"></span>Журнал событий обучения</h3>
        </div>
        ${eventsHtml}
      </section>
    `;
  }

  function render({ resetScroll = false } = {}) {
    if (!shellEl || !scrollEl) return;
    const prevScrollTop = resetScroll ? 0 : scrollEl.scrollTop;

    const bodyHtml = ui.error
      ? `<div class="admin-card"><p class="admin-empty-note">${escapeHtml(ui.error)}</p></div>`
      : !ui.data
        ? '<div class="admin-card"><p class="admin-empty-note">Загрузка данных сервера...</p></div>'
        : ui.tab === 'bot'
          ? renderBotTab()
          : renderPlayersTab();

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
        await refresh(false);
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
        const mmrEl = document.getElementById(`adm-mmr-${uid}`);
        await net.adminUpdateUser(uid, {
          nickname: nickEl ? nickEl.value : undefined,
          mmr: mmrEl ? Number(mmrEl.value) : undefined
        });
        showToast?.('Данные игрока сохранены');
        await refresh(false);
        return;
      }
      if (act === 'toggle-admin') {
        const nextAdmin = actBtn.dataset.next === 'true';
        await net.adminUpdateUser(uid, { isAdmin: nextAdmin });
        showToast?.(nextAdmin ? 'Права админа выданы' : 'Права админа сняты');
        await refresh(false);
        return;
      }
      if (act === 'toggle-ban') {
        const nextBanned = actBtn.dataset.next === 'true';
        if (nextBanned && !armTwoStepConfirm(`ban-${uid}`)) return;
        await net.adminUpdateUser(uid, { isBanned: nextBanned });
        showToast?.(nextBanned ? 'Игрок заблокирован' : 'Игрок разблокирован');
        await refresh(false);
        return;
      }
      if (act === 'reset-user-mmr') {
        if (!armTwoStepConfirm(`rmmr-${uid}`)) return;
        await net.adminResetUserCompetitive(uid);
        showToast?.('Рейтинг 1×1 игрока сброшен к 1000 MMR');
        await refresh(false);
        return;
      }
      if (act === 'reset-user-rec') {
        if (!armTwoStepConfirm(`rrec-${uid}`)) return;
        await net.adminResetUserRecord(uid);
        showToast?.('Личный рекорд игрока обнулён');
        await refresh(false);
        return;
      }
      if (act === 'delete-user') {
        if (!armTwoStepConfirm(`del-${uid}`)) return;
        await net.adminDeleteUser(uid);
        ui.editingUserId = null;
        showToast?.('Аккаунт игрока удалён');
        await refresh(false);
        return;
      }
      if (act === 'reset-all-comp') {
        if (!armTwoStepConfirm('reset-all-comp')) return;
        const res = await net.adminResetAllCompetitive();
        showToast?.(`Сезон 1×1 сброшен (игроков: ${res?.resetUsers || 0})`);
        await refresh(false);
        return;
      }
      if (act === 'reset-bot-neural') {
        if (!armTwoStepConfirm('rbot-neural')) return;
        await net.adminResetBotLearning('neural');
        showToast?.('Нейросеть самообучения сброшена');
        await refresh(false);
        return;
      }
      if (act === 'reset-bot-bucket') {
        const bId = actBtn.dataset.bucket;
        if (!armTwoStepConfirm(`rbot-${bId}`)) return;
        await net.adminResetBotLearning(bId);
        showToast?.('Обучение выбранной корзины сброшено');
        await refresh(false);
        return;
      }
      if (act === 'reset-bot-all') {
        if (!armTwoStepConfirm('rbot-all')) return;
        await net.adminResetBotLearning('all');
        showToast?.('Всё обучение бота сброшено к базовым значениям');
        await refresh(false);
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
