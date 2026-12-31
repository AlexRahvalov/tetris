import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  PIECE_COLORS,
  getRotatedShape
} from '@shared/tetris-core.js';
import { $ } from '../ui/dom.js';
import { getActiveThemeMeta } from '../state/settings-store.js';

export function createBoardRenderer({ state, settings, engine, screens }) {
  const boardCanvas = $('canvas-board');
  const boardCtx = boardCanvas.getContext('2d');
  const oppCanvas = $('canvas-opponent');
  const oppCtx = oppCanvas.getContext('2d');
  const nextCanvas = $('canvas-next');
  const nextCtx = nextCanvas.getContext('2d');
  const holdCanvas = $('canvas-hold');
  const holdCtx = holdCanvas ? holdCanvas.getContext('2d') : null;

  function syncPreviewCanvasSize(canvas, ctx, cssW, cssH, dpr) {
    if (!canvas || !ctx) return;
    const w = Math.max(24, Math.round(cssW));
    const h = Math.max(24, Math.round(cssH));
    const physW = Math.round(w * dpr);
    const physH = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    if (canvas.width !== physW || canvas.height !== physH) {
      canvas.width = physW;
      canvas.height = physH;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
  }

  function drawFlatCell(ctx, x, y, size, color, ghost = false, basePad = 1.5) {
    const dpr = state.canvasDpr || 1;
    const pad = Math.max(1, Math.round(basePad * dpr));
    const px = Math.round(x * size) + pad;
    const py = Math.round(y * size) + pad;
    const s = Math.max(2, Math.round(size) - pad * 2);
    if (ghost) {
      const lw = Math.max(2, Math.round(2 * dpr));
      const inset = lw / 2;
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.strokeRect(px + inset, py + inset, Math.max(1, s - lw), Math.max(1, s - lw));
    } else {
      ctx.fillStyle = color;
      ctx.fillRect(px, py, s, s);
    }
  }

  function renderMiniPiecePreview(canvas, ctx, entry, dimmed = false) {
    if (!canvas || !ctx) return;
    const dpr = state.canvasDpr || 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!entry) return;
    const type = typeof entry === 'object' ? entry.type : entry;
    const rot = typeof entry === 'object' ? entry.rot : 0;
    if (!type) return;

    const palette = getActiveThemeMeta(settings.theme).canvas;
    const shape = getRotatedShape(type, rot);
    if (!shape.length) return;
    const color = palette.pieces[type] || PIECE_COLORS[type];

    let minX = shape[0].length;
    let maxX = -1;
    let minY = shape.length;
    let maxY = -1;
    for (let y = 0; y < shape.length; y++) {
      for (let x = 0; x < shape[y].length; x++) {
        if (shape[y][x]) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      }
    }
    const cols = maxX - minX + 1;
    const rows = maxY - minY + 1;
    const margin = Math.round(4 * dpr);
    const maxCell = Math.round(20 * dpr);
    const gap = Math.max(1, Math.round(dpr));
    const cellSize = Math.max(
      4,
      Math.min(
        maxCell,
        Math.floor(Math.min((canvas.width - margin) / cols, (canvas.height - margin) / rows))
      )
    );
    const w = cols * cellSize;
    const h = rows * cellSize;
    const startX = Math.round(Math.max(0, (canvas.width - w) / 2) - minX * cellSize);
    const startY = Math.round(Math.max(0, (canvas.height - h) / 2) - minY * cellSize);

    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.55;
    ctx.fillStyle = color;
    for (let y = 0; y < shape.length; y++) {
      for (let x = 0; x < shape[y].length; x++) {
        if (!shape[y][x]) continue;
        ctx.fillRect(
          startX + x * cellSize + gap,
          startY + y * cellSize + gap,
          Math.max(2, cellSize - gap * 2),
          Math.max(2, cellSize - gap * 2)
        );
      }
    }
    ctx.restore();
  }

  function syncHoldSlotUi() {
    const locked = Boolean(engine.holdUsed);
    $('btn-hold-slot')?.classList.toggle('is-locked', locked);
    document
      .querySelector('.pad-btn[data-action="hold"]')
      ?.classList.toggle('is-locked', locked);
  }

  function renderOpponentBoard() {
    if (!state.duel.active) return;
    const dpr = state.canvasDpr || 1;
    const palette = getActiveThemeMeta(settings.theme).canvas;
    const cell = oppCanvas.width / BOARD_WIDTH;
    oppCtx.fillStyle = palette.field;
    oppCtx.fillRect(0, 0, oppCanvas.width, oppCanvas.height);

    const gridLineW = Math.max(1, Math.round(dpr));
    const half = gridLineW % 2 === 1 ? 0.5 : 0;
    oppCtx.strokeStyle = palette.grid;
    oppCtx.lineWidth = gridLineW;
    for (let x = 1; x < BOARD_WIDTH; x++) {
      const gx = Math.round(x * cell) + half;
      oppCtx.beginPath();
      oppCtx.moveTo(gx, 0);
      oppCtx.lineTo(gx, oppCanvas.height);
      oppCtx.stroke();
    }
    for (let y = 1; y < BOARD_HEIGHT; y++) {
      const gy = Math.round(y * cell) + half;
      oppCtx.beginPath();
      oppCtx.moveTo(0, gy);
      oppCtx.lineTo(oppCanvas.width, gy);
      oppCtx.stroke();
    }

    const rows = state.duel.opponentBoard;
    if (Array.isArray(rows)) {
      for (let y = 0; y < Math.min(BOARD_HEIGHT, rows.length); y++) {
        const rowStr = String(rows[y] || '');
        for (let x = 0; x < Math.min(BOARD_WIDTH, rowStr.length); x++) {
          const ch = rowStr[x];
          const color = palette.pieces[ch] || PIECE_COLORS[ch];
          if (color) {
            drawFlatCell(oppCtx, x, y, cell, color, false, 1.0);
          }
        }
      }
    }
  }

  function drawDissolvingCell(ctx, x, y, size, color, flashColor, localP, basePad = 1.5) {
    if (localP >= 1) return;
    const dpr = state.canvasDpr || 1;
    const pad = Math.max(1, Math.round(basePad * dpr));
    const fullInner = Math.max(2, size - pad * 2);
    const shrinkPhase = localP <= 0.16 ? 0 : (localP - 0.16) / 0.84;
    const scale = Math.max(0, 1 - shrinkPhase * shrinkPhase);
    if (scale <= 0.02) return;

    const s = fullInner * scale;
    const cx = x * size + size / 2;
    const cy = y * size + size / 2;
    const alpha = Math.max(0, 1 - shrinkPhase * 0.88);

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(cx - s / 2, cy - s / 2, s, s);

    if (localP < 0.32) {
      ctx.globalAlpha = alpha * (1 - localP / 0.32) * 0.72;
      ctx.fillStyle = flashColor;
      ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
    }
    ctx.restore();
  }

  function renderBoard() {
    const now = performance.now();
    const dpr = state.canvasDpr || 1;
    const palette = getActiveThemeMeta(settings.theme).canvas;
    const cell = boardCanvas.width / BOARD_WIDTH;

    // Tactile ~85ms micro-bounce of the board on Hard Drop impact
    if (state.boardImpactAt > 0) {
      const ip = (now - state.boardImpactAt) / 85;
      if (ip >= 1) {
        state.boardImpactAt = 0;
        boardCanvas.style.transform = '';
      } else if (ip >= 0) {
        const offsetY = Math.sin(ip * Math.PI) * (1 - ip * 0.4) * 2.6;
        boardCanvas.style.transform = `translate3d(0, ${offsetY.toFixed(2)}px, 0)`;
      }
    }

    boardCtx.fillStyle = palette.field;
    boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);

    const gridLineW = Math.max(1, Math.round(dpr));
    const half = gridLineW % 2 === 1 ? 0.5 : 0;
    boardCtx.strokeStyle = palette.grid;
    boardCtx.lineWidth = gridLineW;
    for (let x = 1; x < BOARD_WIDTH; x++) {
      const gx = Math.round(x * cell) + half;
      boardCtx.beginPath();
      boardCtx.moveTo(gx, 0);
      boardCtx.lineTo(gx, boardCanvas.height);
      boardCtx.stroke();
    }
    for (let y = 1; y < BOARD_HEIGHT; y++) {
      const gy = Math.round(y * cell) + half;
      boardCtx.beginPath();
      boardCtx.moveTo(0, gy);
      boardCtx.lineTo(boardCanvas.width, gy);
      boardCtx.stroke();
    }

    // Watermark level numeral (or semi-transparent +points flash behind blocks)
    boardCtx.save();
    boardCtx.textAlign = 'center';
    boardCtx.textBaseline = 'top';
    let drewFlash = false;
    if (state.scoreFlash) {
      const fp = (now - state.scoreFlash.startAt) / state.scoreFlash.durationMs;
      if (fp >= 1) {
        state.scoreFlash = null;
      } else {
        drewFlash = true;
        const clampedFp = Math.max(0, fp);
        const peakAlpha = settings.theme === 'light' ? 0.17 : 0.21;
        const alpha = peakAlpha * (1 - clampedFp * clampedFp);
        const floatUp = clampedFp * cell * 0.85;
        boardCtx.globalAlpha = alpha;
        boardCtx.fillStyle = palette.flash;
        if (state.scoreFlash.isTetris && state.scoreFlash.combo >= 1) {
          boardCtx.font = `900 ${Math.round(cell * 1.9)}px "Sofia Sans Extra Condensed", sans-serif`;
          boardCtx.fillText(
            `ТЕТРИС · КОМБО ×${state.scoreFlash.combo + 1}`,
            boardCanvas.width / 2,
            cell * 3.1 - floatUp
          );
        } else if (state.scoreFlash.isTetris) {
          boardCtx.font = `900 ${Math.round(cell * 2.1)}px "Sofia Sans Extra Condensed", sans-serif`;
          boardCtx.fillText('ТЕТРИС', boardCanvas.width / 2, cell * 3.1 - floatUp);
        } else if (state.scoreFlash.combo >= 1) {
          boardCtx.font = `900 ${Math.round(cell * 2.0)}px "Sofia Sans Extra Condensed", sans-serif`;
          boardCtx.fillText(
            `КОМБО ×${state.scoreFlash.combo + 1}`,
            boardCanvas.width / 2,
            cell * 3.1 - floatUp
          );
        }
        boardCtx.font = `900 ${Math.round(cell * 4.4)}px "Sofia Sans Extra Condensed", sans-serif`;
        boardCtx.fillText(`+${state.scoreFlash.points}`, boardCanvas.width / 2, cell * 5.0 - floatUp);
      }
    }
    if (!drewFlash) {
      boardCtx.fillStyle = palette.watermark;
      const fontSize = engine.level > 9 ? cell * 9.5 : cell * 13;
      boardCtx.font = `900 ${Math.round(fontSize)}px "Sofia Sans Extra Condensed", sans-serif`;
      boardCtx.fillText(String(engine.level), boardCanvas.width / 2, cell * 2);
    }
    boardCtx.restore();

    // Translucent Hard Drop vertical trail (~110ms)
    if (state.hardDropAnim) {
      const hd = state.hardDropAnim;
      const tp = (now - hd.startAt) / hd.durationMs;
      if (tp >= 1) {
        state.hardDropAnim = null;
      } else if (tp >= 0) {
        const trailColor = palette.pieces[hd.type] || PIECE_COLORS[hd.type];
        const cols = hd.matrix[0]?.length || 0;
        boardCtx.save();
        for (let mx = 0; mx < cols; mx++) {
          let minMy = -1;
          let maxMy = -1;
          for (let my = 0; my < hd.matrix.length; my++) {
            if (hd.matrix[my][mx]) {
              if (minMy === -1) minMy = my;
              maxMy = my;
            }
          }
          if (minMy === -1) continue;
          const bx = hd.x + mx;
          if (bx < 0 || bx >= BOARD_WIDTH) continue;

          const topRow = Math.max(0, hd.fromY + minMy + (hd.toY - hd.fromY) * tp * 0.55);
          const botRow = Math.min(BOARD_HEIGHT, hd.toY + maxMy + 1);
          const y0 = topRow * cell;
          const y1 = botRow * cell;
          if (y1 <= y0 + 1) continue;

          const grad = boardCtx.createLinearGradient(0, y0, 0, y1);
          grad.addColorStop(0, 'rgba(0,0,0,0)');
          grad.addColorStop(1, trailColor);
          const trailPad = Math.max(2, Math.round(2 * dpr));
          boardCtx.globalAlpha = (1 - tp) * 0.26;
          boardCtx.fillStyle = grad;
          boardCtx.fillRect(
            Math.round(bx * cell) + trailPad,
            y0,
            Math.max(2, Math.round(cell) - trailPad * 2),
            y1 - y0
          );
        }
        boardCtx.restore();
      }
    }

    // Active line-clear animation progress
    let anim = state.lineClearAnim;
    let animP = 1;
    let collapseRemain = 0;
    if (anim) {
      animP = Math.max(0, (now - anim.startAt) / anim.durationMs);
      if (animP >= 1) {
        state.lineClearAnim = null;
        anim = null;
      } else {
        const collapseT = animP <= 0.32 ? 0 : (animP - 0.32) / 0.68;
        const collapseEase = 1 - Math.pow(1 - collapseT, 3);
        collapseRemain = 1 - collapseEase;
      }
    }

    // Dissolving cleared rows (center-outward block shrink & flash)
    if (anim && Array.isArray(anim.rows)) {
      const flashHighlight = settings.theme === 'light' ? '#ffffff' : palette.flash;
      const halfSpan = (BOARD_WIDTH - 1) / 2;
      for (const cleared of anim.rows) {
        if (animP < 0.55) {
          boardCtx.save();
          boardCtx.globalAlpha = (1 - animP / 0.55) * 0.22;
          boardCtx.fillStyle = palette.flash;
          boardCtx.fillRect(0, cleared.y * cell + 1, boardCanvas.width, cell - 2);
          boardCtx.restore();
        }
        for (let x = 0; x < BOARD_WIDTH; x++) {
          const code = cleared.cells[x];
          if (!code) continue;
          const distFromCenter = Math.abs(x - halfSpan) / halfSpan;
          const localP = Math.max(0, Math.min(1, (animP - distFromCenter * 0.22) / 0.78));
          const baseColor = palette.pieces[code] || PIECE_COLORS[code];
          drawDissolvingCell(boardCtx, x, cleared.y, cell, baseColor, flashHighlight, localP);
        }
      }
    }

    // Locked blocks
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      const dropRows =
        anim && anim.rowDropOffsets && collapseRemain > 0 ? anim.rowDropOffsets[y] || 0 : 0;
      const drawY = dropRows > 0 ? y - dropRows * collapseRemain : y;
      for (let x = 0; x < BOARD_WIDTH; x++) {
        const code = engine.board[y][x];
        if (code) {
          drawFlatCell(boardCtx, x, drawY, cell, palette.pieces[code] || PIECE_COLORS[code], false);
        }
      }
    }

    // Incoming pending garbage meter along left edge of board (Attack mode)
    if (state.duel.active && state.duel.rules === 'attack') {
      const pending = engine.getPendingGarbageCount();
      if (pending > 0) {
        const capped = Math.min(BOARD_HEIGHT, pending);
        const barColor = pending >= 4 ? palette.pieces.Z : palette.pieces.L;
        const barInset = Math.max(1, Math.round(1.5 * dpr));
        const barW = Math.max(4, Math.round(4.5 * dpr));
        const segGap = Math.max(2, Math.round(2 * dpr));
        boardCtx.save();
        boardCtx.fillStyle = barColor;
        for (let i = 0; i < capped; i++) {
          const gy = Math.round((BOARD_HEIGHT - 1 - i) * cell) + segGap;
          boardCtx.fillRect(barInset, gy, barW, Math.max(2, Math.round(cell) - segGap * 2));
        }
        boardCtx.restore();
      }
    }

    // Ghost + active piece
    if (engine.current && !engine.gameOver) {
      const { matrix, x: px, y: py, type } = engine.current;
      const color = palette.pieces[type] || PIECE_COLORS[type];

      if (settings.showGhost) {
        const ghostY = engine.getGhostY();
        for (let y = 0; y < matrix.length; y++) {
          for (let x = 0; x < matrix[y].length; x++) {
            if (!matrix[y][x]) continue;
            if (ghostY + y >= 0) {
              drawFlatCell(boardCtx, px + x, ghostY + y, cell, color, true);
            }
          }
        }
      }

      if (state.visualPieceSeq !== engine.pieceSeq) {
        state.visualPieceSeq = engine.pieceSeq;
        state.visualPieceX = px;
      }
      const drawX = Math.abs(state.visualPieceX - px) > 0.005 ? state.visualPieceX : px;

      for (let y = 0; y < matrix.length; y++) {
        for (let x = 0; x < matrix[y].length; x++) {
          if (!matrix[y][x]) continue;
          if (py + y >= 0) {
            drawFlatCell(boardCtx, drawX + x, py + y, cell, color, false);
          }
        }
      }
    }

    renderMiniPiecePreview(nextCanvas, nextCtx, engine.getNextPiece(), false);
    renderMiniPiecePreview(holdCanvas, holdCtx, engine.getHoldPiece(), engine.holdUsed);
    syncHoldSlotUi();
    if (state.duel.active) {
      renderOpponentBoard();
    }
  }

  function fitBoardCanvas() {
    const dpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));
    state.canvasDpr = dpr;
    const isWideDesktop = window.innerWidth >= 860;

    if (isWideDesktop) {
      syncPreviewCanvasSize(nextCanvas, nextCtx, 112, 78, dpr);
      syncPreviewCanvasSize(holdCanvas, holdCtx, 112, 70, dpr);
    } else if (state.duel.active) {
      syncPreviewCanvasSize(nextCanvas, nextCtx, 54, 44, dpr);
      syncPreviewCanvasSize(holdCanvas, holdCtx, 54, 40, dpr);
    } else {
      syncPreviewCanvasSize(nextCanvas, nextCtx, 76, 62, dpr);
      syncPreviewCanvasSize(holdCanvas, holdCtx, 76, 54, dpr);
    }

    const wrap = boardCanvas.parentElement;
    if (wrap && wrap.clientWidth > 0 && wrap.clientHeight > 0) {
      const padCss = isWideDesktop ? 10 : 6;
      const availCssW = Math.max(120, wrap.clientWidth - padCss);
      const availCssH = Math.max(220, wrap.clientHeight - padCss);
      const availPhysW = Math.floor(availCssW * dpr);
      const availPhysH = Math.floor(availCssH * dpr);
      const minPhysCell = Math.max(11, Math.round(11 * dpr));
      const physCell = Math.max(
        minPhysCell,
        Math.floor(Math.min(availPhysW / BOARD_WIDTH, availPhysH / BOARD_HEIGHT))
      );
      const physW = physCell * BOARD_WIDTH;
      const physH = physCell * BOARD_HEIGHT;
      if (boardCanvas.width !== physW || boardCanvas.height !== physH) {
        boardCanvas.width = physW;
        boardCanvas.height = physH;
      }
      boardCanvas.style.width = `${physW / dpr}px`;
      boardCanvas.style.height = `${physH / dpr}px`;
      boardCtx.setTransform(1, 0, 0, 1, 0, 0);
      boardCtx.imageSmoothingEnabled = false;
    }

    const selfPanel = document.querySelector('.rail-self-panel');
    if (state.duel.active) {
      const rail = document.querySelector('#screen-game.is-duel .game-rail');
      const oppWrap = $('opp-board-wrap');
      const stage = document.querySelector('#screen-game.is-duel .game-stage');
      if (rail && stage && stage.clientHeight > 0) {
        let availCssW;
        let availCssH;
        if (isWideDesktop) {
          if (selfPanel) selfPanel.style.maxWidth = '';
          availCssW = Math.max(120, (oppWrap?.clientWidth || rail.clientWidth * 0.55) - 10);
          availCssH = Math.max(220, stage.clientHeight - 10);
        } else {
          const selfH = selfPanel ? selfPanel.offsetHeight : 115;
          availCssW = Math.max(70, rail.clientWidth - 6);
          availCssH = Math.max(120, stage.clientHeight - selfH - 10);
        }
        const minOppPhysCell = Math.max(7, Math.round((isWideDesktop ? 10 : 7) * dpr));
        const oppPhysCell = Math.max(
          minOppPhysCell,
          Math.floor(Math.min((availCssW * dpr) / BOARD_WIDTH, (availCssH * dpr) / BOARD_HEIGHT))
        );
        const oppPhysW = oppPhysCell * BOARD_WIDTH;
        const oppPhysH = oppPhysCell * BOARD_HEIGHT;
        if (oppCanvas.width !== oppPhysW || oppCanvas.height !== oppPhysH) {
          oppCanvas.width = oppPhysW;
          oppCanvas.height = oppPhysH;
        }
        oppCanvas.style.width = `${oppPhysW / dpr}px`;
        oppCanvas.style.height = `${oppPhysH / dpr}px`;
        oppCtx.setTransform(1, 0, 0, 1, 0, 0);
        oppCtx.imageSmoothingEnabled = false;

        if (!isWideDesktop && selfPanel) {
          selfPanel.style.maxWidth = `${Math.max(oppPhysW / dpr + 6, 96)}px`;
        }
      }
    } else if (selfPanel) {
      selfPanel.style.maxWidth = '';
    }

    if (screens.game.classList.contains('active')) {
      renderBoard();
    }
  }

  function updateHud() {
    $('hud-score').textContent = String(engine.score);
    $('hud-lines').textContent = String(engine.lines);
    $('hud-level').textContent = String(engine.level);

    if (state.duel.active) {
      $('duel-your-score').textContent = String(engine.score);
      $('duel-opp-score').textContent = String(state.duel.opponentScore);
      $('duel-opp-status').textContent = state.duel.opponentStatus;

      const rulesBadge = $('duel-rules-badge');
      if (rulesBadge) {
        const isAttack = state.duel.rules === 'attack';
        rulesBadge.textContent = isAttack ? 'АТАКА' : 'ГОНКА';
        rulesBadge.classList.toggle('is-attack', isAttack);
      }

      const garbagePill = $('duel-garbage-pill');
      if (garbagePill) {
        const pending = state.duel.rules === 'attack' ? engine.getPendingGarbageCount() : 0;
        if (pending > 0) {
          garbagePill.textContent = `⚠ +${pending}`;
          garbagePill.classList.remove('hidden');
        } else {
          garbagePill.classList.add('hidden');
        }
      }

      const targetPill = $('duel-target-pill');
      if (state.duel.targetScore !== null && state.duel.rules === 'race') {
        targetPill.textContent = `ЦЕЛЬ ${state.duel.targetScore}`;
        targetPill.classList.remove('hidden');
      } else {
        targetPill.classList.add('hidden');
      }
    }
  }

  function resetBoardTransform() {
    if (boardCanvas) {
      boardCanvas.style.transform = '';
    }
  }

  function getBoardRect() {
    return boardCanvas.getBoundingClientRect();
  }

  window.addEventListener('resize', () => {
    if (screens.game.classList.contains('active')) fitBoardCanvas();
  });

  if (typeof ResizeObserver !== 'undefined') {
    const stageEl = document.querySelector('.game-stage');
    if (stageEl) {
      const ro = new ResizeObserver(() => {
        if (screens.game.classList.contains('active')) {
          fitBoardCanvas();
        }
      });
      ro.observe(stageEl);
    }
  }

  function watchDevicePixelRatioChanges() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const dpr = window.devicePixelRatio || 1;
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => {
      mq.removeEventListener?.('change', onChange);
      if (screens.game.classList.contains('active')) {
        fitBoardCanvas();
      }
      watchDevicePixelRatioChanges();
    };
    mq.addEventListener?.('change', onChange);
  }
  watchDevicePixelRatioChanges();

  return {
    fitBoardCanvas,
    renderBoard,
    updateHud,
    resetBoardTransform,
    getBoardRect
  };
}
