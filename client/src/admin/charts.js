import { escapeHtml } from '../ui/dom.js';

export const WEIGHT_LABELS = Object.freeze([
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
]);

export function renderSparklineSvg(
  points,
  { color = 'var(--blue-ink)', minHint = null, maxHint = null, suffix = '' } = {}
) {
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
    const x = vals.length === 1 ? w / 2 : padX + (idx / (vals.length - 1)) * (w - padX * 2);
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

export function renderWeightsComparisonHtml(bot, curBucket) {
  return WEIGHT_LABELS.map(({ key, label, penalty }) => {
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
}

export function renderNeuralObservatoryCardHtml(neural, armedConfirmKey) {
  if (!neural) return '';

  const neuralLossPts = (neural.history || [])
    .filter((h) => Number.isFinite(Number(h.loss)))
    .map((h) => Number(Number(h.loss).toFixed(3)));
  const neuralRewPts = (neural.history || []).map((h) =>
    Number((Number(h.reward || 0) * 100).toFixed(1))
  );
  const neuralProbesHtml =
    neural.probes?.length > 0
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

  return `
    <section class="admin-card">
      <div class="admin-card-head">
        <h3 class="admin-card-title"><span class="group-square sq-green"></span>Самообучающаяся нейросеть ценности и RL (${escapeHtml(neural.architecture)})</h3>
        <button
          type="button"
          class="admin-btn is-danger ${armedConfirmKey === 'rbot-neural' ? 'is-armed' : ''}"
          data-adm-act="reset-bot-neural"
        >
          ${armedConfirmKey === 'rbot-neural' ? 'Сбросить веса нейросети?' : 'Сбросить нейросеть'}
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
  `;
}
