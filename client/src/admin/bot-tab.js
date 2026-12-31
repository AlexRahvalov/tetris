import { escapeHtml, formatDateTime } from '../ui/dom.js';
import {
  renderNeuralObservatoryCardHtml,
  renderSparklineSvg,
  renderWeightsComparisonHtml
} from './charts.js';

const DIFFS_META = Object.freeze([
  { key: 'easy', title: 'Лёгкий · 800 MMR' },
  { key: 'match', title: 'Мой уровень (автобаланс)' },
  { key: 'master', title: 'Мастер · 1450 MMR' }
]);

function fmtDelta(priorV, curV, unit = '', decimals = 0) {
  const diff = curV - priorV;
  if (Math.abs(diff) < 1e-3) return '<span class="admin-delta">0</span>';
  const sign = diff > 0 ? '+' : '';
  const cls = diff > 0 ? 'is-up' : 'is-down';
  return `<span class="admin-delta ${cls}">${sign}${diff.toFixed(decimals)}${unit}</span>`;
}

export function renderBotTabHtml(ui) {
  const bot = ui.data?.bot;
  if (!bot) {
    return '<p class="admin-empty-note">Данные обучения бота загружаются...</p>';
  }

  const activeBotMode = ui.botMode === 'attack' ? 'attack' : 'race';
  const modeSlice = bot.modes?.[activeBotMode] || bot;
  const buckets = modeSlice.buckets || bot.buckets || [];
  const curBucket = buckets.find((b) => b.id === ui.selectedBucket) || buckets[1] || buckets[0];
  const curScopedKey = curBucket?.scopedKey || curBucket?.id;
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

  const p = curBucket.prior;
  const c = curBucket.calibrated;
  const rawOverall = curBucket.rawBehavior?.overall;
  const rawTouch = curBucket.rawBehavior?.touch;
  const rawKbd = curBucket.rawBehavior?.keyboard;

  const weightsHtml = renderWeightsComparisonHtml(bot, curBucket);
  const neuralCardHtml = renderNeuralObservatoryCardHtml(bot.neural || null, ui.armedConfirmKey);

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
        ${curBucket.allowTucks ? ' · задвигание под навесы' : ''}
        ${curBucket.warmBorrowed ? ' · <span class="admin-badge is-admin">ТЁПЛЫЙ СТАРТ</span>' : ''}
      </span>
    </div>
  `;

  const duelsByDiff = modeSlice.duelsByDifficulty || bot.duelsByDifficulty || {};
  const duelsByDiffHtml = `
    <div class="admin-compare-grid">
      ${DIFFS_META.map(({ key, title }) => {
        const d = duelsByDiff[key] || {
          games: 0,
          humanWins: 0,
          botWins: 0,
          draws: 0,
          humanWinRate: null,
          avgHumanScore: null,
          avgBotScore: null
        };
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
      }).join('')}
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
        <h3 class="admin-card-title"><span class="group-square sq-red"></span>Профиль обучения по режиму игры</h3>
        <div class="admin-toolbar">
          <button
            type="button"
            class="admin-btn ${activeBotMode === 'race' ? 'is-primary' : ''}"
            data-adm-bot-mode="race"
          >
            Гонка на очки (${bot.modes?.race?.totalGamesLearned ?? bot.totalGamesLearned} парт.)
          </button>
          <button
            type="button"
            class="admin-btn ${activeBotMode === 'attack' ? 'is-primary' : ''}"
            data-adm-bot-mode="attack"
          >
            Атака (${bot.modes?.attack?.totalGamesLearned ?? 0} парт.)
          </button>
        </div>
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
            class="admin-btn is-danger ${ui.armedConfirmKey === `rbot-${curScopedKey}` ? 'is-armed' : ''}"
            data-adm-act="reset-bot-bucket"
            data-bucket="${escapeHtml(curScopedKey)}"
          >
            ${
              ui.armedConfirmKey === `rbot-${curScopedKey}`
                ? 'Точно сбросить эту корзину?'
                : `Сбросить корзину (${activeBotMode === 'attack' ? 'Атака' : 'Гонка'})`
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
