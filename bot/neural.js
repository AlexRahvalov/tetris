import { clamp, normalizeDuelRules } from '../shared/utils.js';
import {
  decodeBoardBinaryRows,
  enumerateLegalPlacements,
  scorePlacementFeatures
} from './features.js';
import {
  NEURAL_FEATURE_NAMES,
  NEURAL_HIDDEN_SIZE,
  NEURAL_INPUT_SIZE,
  NEURAL_OUTPUT_SCALE,
  applyBackpropStep,
  applyContinualDangerAnchors,
  computeStructuralBoardHealth,
  createInitialNeuralModel,
  encodeNeuralInput,
  estimateHealthFromEncodedVec,
  evaluateNeuralDelta,
  forwardNeuralVec,
  recordNeuralHistoryPoint,
  roundModelWeights,
  sanitizeNeuralModel
} from './neural/model.js';
import { computeNeuralScale, inspectNeuralInsights } from './neural/insights.js';

export {
  NEURAL_FEATURE_NAMES,
  NEURAL_HIDDEN_SIZE,
  NEURAL_INPUT_SIZE,
  NEURAL_OUTPUT_SCALE,
  computeNeuralScale,
  computeStructuralBoardHealth,
  createInitialNeuralModel,
  encodeNeuralInput,
  evaluateNeuralDelta,
  forwardNeuralVec,
  inspectNeuralInsights,
  sanitizeNeuralModel
};

/**
 * Mode-calibrated & right-censoring-aware empirical return R_t in [-1, +1].
 * Accounts for the natural score/length gap between Solo (long Level 6-9 runs) and 1v1 Duels
 * (which end immediately when an opponent tops out or gets knocked out in Attack mode!).
 */
export function computeHumanStepReturn(sample, matchMeta, postMoveFeatures = null, ctx = {}) {
  const totalPieces = Math.max(1, Number(matchMeta.piecesPlaced) || 1);
  const totalLines = Math.max(0, Number(matchMeta.lines) || 0);
  const totalScore = Math.max(0, Number(matchMeta.score) || 0);
  const mode = String(matchMeta.mode || 'solo');
  const rules = normalizeDuelRules(ctx.rules || matchMeta.rules);
  const isDuel = mode === 'bot' || mode === 'ranked' || mode === 'room';

  const toppedOut =
    matchMeta.toppedOut !== undefined
      ? Boolean(matchMeta.toppedOut)
      : matchMeta.won === true
        ? false
        : true;
  const wonDuel = matchMeta.won === true;

  const piecePivot = rules === 'attack' ? 16 : isDuel ? 22 : 30;
  const linePivot = rules === 'attack' ? 4 : isDuel ? 6 : 10;
  const scoreScale = rules === 'attack' ? 8_000 : isDuel ? 15_000 : 28_000;
  const pppPivot = rules === 'attack' ? 62 : isDuel ? 95 : 145;

  const structVal = postMoveFeatures
    ? computeStructuralBoardHealth(postMoveFeatures, ctx)
    : 0;

  const hasStepTimeline =
    Number.isFinite(Number(sample?.seq)) && Number.isFinite(Number(sample?.ln));

  let trajVal;
  if (hasStepTimeline) {
    const seq = clamp(Number(sample.seq), 0, totalPieces);
    const linesAt = clamp(Number(sample.ln), 0, totalLines);
    const scoreAt = clamp(Number(sample.sc) || 0, 0, totalScore);

    const futurePieces = Math.max(0, totalPieces - seq);
    const futureLines = Math.max(0, totalLines - linesAt);
    const futureScore = Math.max(0, totalScore - scoreAt);

    if (toppedOut && futurePieces <= 7 && totalLines < 100) {
      trajVal = clamp(-0.88 + futurePieces * 0.08 + futureLines * 0.08, -0.94, -0.18);
    } else if (!toppedOut && futurePieces <= 12) {
      const matchPpp = totalScore / totalPieces;
      const paceVal = Math.tanh((matchPpp - pppPivot) / 110) * 0.45;
      trajVal = clamp(0.28 + (wonDuel ? 0.2 : 0) + paceVal + structVal * 0.35, -0.5, 0.94);
    } else {
      const survivalTerm = Math.tanh((futurePieces - piecePivot) / 32);
      const lineEfficiency = Math.tanh((futureLines - linePivot) / 15);
      const scoreBonus = Math.tanh(futureScore / scoreScale) * 0.32;
      trajVal = clamp(
        0.42 * survivalTerm + 0.38 * lineEfficiency + scoreBonus + (wonDuel ? 0.1 : 0),
        -0.92,
        0.96
      );
    }

    return postMoveFeatures
      ? clamp(0.62 * trajVal + 0.38 * structVal, -0.96, 0.96)
      : trajVal;
  }

  const matchPpp = totalScore / totalPieces;
  const linesPerPiece = totalLines / totalPieces;
  if (toppedOut && totalLines < (rules === 'attack' ? 3 : 4) && totalPieces < 20) {
    trajVal = -0.55;
  } else {
    const matchTargetPieces = rules === 'attack' ? 34 : isDuel ? 48 : 65;
    const matchSurvival = toppedOut
      ? Math.tanh((totalPieces - matchTargetPieces) / 48)
      : Math.max(0.2, Math.tanh((totalPieces - 18) / 35));
    const effTerm =
      rules === 'attack'
        ? Math.tanh((linesPerPiece - 0.22) / 0.16)
        : Math.tanh((matchPpp - pppPivot) / 130);
    trajVal = clamp(0.45 * matchSurvival + 0.55 * effTerm + (wonDuel ? 0.15 : 0), -0.82, 0.92);
  }

  return postMoveFeatures
    ? clamp(0.38 * trajVal + 0.62 * structVal, -0.96, 0.96)
    : trajVal;
}

/**
 * Stream A: Self-learning from real human game outcomes (TD/Value Prediction + Contrastive Blunder Anchor + AWR Policy).
 */
export function trainNeuralOnHumanGame(rawModel, payload, options = {}) {
  const model = sanitizeNeuralModel(rawModel);
  const samples = Array.isArray(payload?.samples) ? payload.samples : [];
  const piecesPlaced = Math.max(0, Math.floor(Number(payload?.piecesPlaced) || 0));
  const lines = Math.max(0, Math.floor(Number(payload?.lines) || 0));
  const score = Math.max(0, Math.floor(Number(payload?.score) || 0));

  if (piecesPlaced < 12 || samples.length === 0) {
    return { model, trainedSteps: 0 };
  }

  const rules = normalizeDuelRules(payload?.rules);
  const mode = payload?.mode || 'solo';
  const toppedOut = payload?.toppedOut;
  const won = payload?.won;
  const weights = options.weights || undefined;
  const lr = clamp(Number(options.learningRate) || 0.024, 0.004, 0.08);
  const capped = samples
    .slice(0, 28)
    .sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));

  let trainedSteps = 0;
  let lossSum = 0;
  let returnSum = 0;

  const resolved = [];
  for (const sample of capped) {
    if (!sample || typeof sample !== 'object') continue;
    const board = decodeBoardBinaryRows(sample.b);
    const pieceType = String(sample.p || '');
    const chosenRot = pieceType === 'O' ? 0 : ((Math.floor(Number(sample.r) || 0) % 4) + 4) % 4;
    const chosenX = Math.floor(Number(sample.x));
    if (!board || !Number.isFinite(chosenX)) continue;

    const candidates = enumerateLegalPlacements(board, pieceType, 0);
    if (candidates.length < 2) continue;
    const chosen = candidates.find((c) => c.rot === chosenRot && c.x === chosenX);
    if (!chosen) continue;

    const pendingGarbage = Math.max(0, Number(sample.gb) || 0);
    const ctx = { rules, pendingGarbage };
    resolved.push({
      sample,
      candidates,
      chosen,
      ctx,
      chosenVec: encodeNeuralInput(chosen.features, ctx)
    });
  }

  for (let idx = 0; idx < resolved.length; idx++) {
    const { sample, candidates, chosen, ctx, chosenVec } = resolved[idx];
    let targetReturn = computeHumanStepReturn(
      sample,
      { piecesPlaced, lines, score, mode, rules, toppedOut, won },
      chosen.features,
      ctx
    );

    const nextItem = idx + 1 < resolved.length ? resolved[idx + 1] : null;
    if (
      nextItem &&
      Number.isFinite(Number(sample.seq)) &&
      Number.isFinite(Number(nextItem.sample.seq))
    ) {
      const gap = Number(nextItem.sample.seq) - Number(sample.seq);
      if (gap > 0 && gap <= 8) {
        const gamma = Math.pow(0.95, gap);
        const nextV = forwardNeuralVec(model, nextItem.chosenVec).predNorm;
        targetReturn = clamp(0.75 * targetReturn + 0.25 * gamma * nextV, -0.96, 0.96);
      }
    }

    const fwd = forwardNeuralVec(model, chosenVec);
    const err = fwd.predNorm - targetReturn;
    lossSum += err * err;
    returnSum += targetReturn;
    applyBackpropStep(model, chosenVec, err * (1 - fwd.predNorm * fwd.predNorm), lr);
    trainedSteps++;

    let worstCand = null;
    let worstHealth = Infinity;
    for (const c of candidates) {
      if (c === chosen) continue;
      const h = computeStructuralBoardHealth(c.features, ctx);
      if (h < worstHealth) {
        worstHealth = h;
        worstCand = c;
      }
    }
    if (worstCand && worstHealth < -0.2) {
      const worstVec = encodeNeuralInput(worstCand.features, ctx);
      const wFwd = forwardNeuralVec(model, worstVec);
      const wErr = wFwd.predNorm - worstHealth;
      applyBackpropStep(model, worstVec, wErr * (1 - wFwd.predNorm * wFwd.predNorm), lr * 0.5);
    }

    if (Math.abs(targetReturn) > 0.16) {
      const candVecs = candidates.map((c) => encodeNeuralInput(c.features, ctx));
      const utilities = candidates.map((c, cIdx) => {
        const lin = scorePlacementFeatures(c.features, weights, rules, 1);
        const net = forwardNeuralVec(model, candVecs[cIdx]).deltaV * 0.5;
        return lin + net;
      });
      let maxU = -Infinity;
      for (const u of utilities) if (u > maxU) maxU = u;

      let sumExp = 0;
      const probs = utilities.map((u) => {
        const e = Math.exp(clamp((u - maxU) / 1.8, -25, 0));
        sumExp += e;
        return e;
      });

      if (sumExp > 0) {
        const meanAltVec = new Array(NEURAL_INPUT_SIZE).fill(0);
        for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
          const p = probs[cIdx] / sumExp;
          const v = candVecs[cIdx];
          for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
            meanAltVec[i] += p * v[i];
          }
        }

        const advScale = clamp(targetReturn * 0.42, -0.4, 0.42);
        const chosenFwd = forwardNeuralVec(model, chosenVec);
        applyBackpropStep(
          model,
          chosenVec,
          -advScale * (1 - chosenFwd.predNorm * chosenFwd.predNorm),
          lr * 0.6
        );
        const altFwd = forwardNeuralVec(model, meanAltVec);
        applyBackpropStep(
          model,
          meanAltVec,
          advScale * (1 - altFwd.predNorm * altFwd.predNorm),
          lr * 0.6
        );
      }
    }
  }

  if (trainedSteps > 0) {
    applyContinualDangerAnchors(model, lr, trainedSteps);
    model.humanEpisodes += 1;
    model.gradientSteps += trainedSteps;
    roundModelWeights(model);
    recordNeuralHistoryPoint(
      model,
      lossSum / trainedSteps,
      returnSum / trainedSteps,
      options.now || Date.now()
    );
  }

  return {
    model,
    trainedSteps,
    avgBatchLoss: trainedSteps > 0 ? Number((lossSum / trainedSteps).toFixed(4)) : null
  };
}

/**
 * Stream B: True Reinforcement Learning from the Bot's OWN live duels against humans!
 */
export function trainNeuralOnBotDuel(rawModel, duelReport, options = {}) {
  const model = sanitizeNeuralModel(rawModel);
  const steps = Array.isArray(duelReport?.trajectory?.steps) ? duelReport.trajectory.steps : [];
  const totalPieces = Math.max(
    0,
    Math.floor(Number(duelReport?.trajectory?.piecesPlaced ?? duelReport?.piecesPlaced) || 0)
  );
  if (steps.length < 3 || totalPieces < 8) {
    return { model, trainedSteps: 0, episodeReward: 0 };
  }

  const finalScore = Math.max(
    0,
    Number(duelReport.botScore ?? duelReport.trajectory?.finalScore) || 0
  );
  const finalLines = Math.max(
    0,
    Number(duelReport.botLines ?? duelReport.trajectory?.finalLines) || 0
  );
  const toppedOut = Boolean(duelReport.trajectory?.toppedOut);
  const botWon = Boolean(duelReport.botWon);
  const draw = Boolean(duelReport.draw);
  const rules = normalizeDuelRules(duelReport.rules);

  const botPpp = finalScore / Math.max(1, totalPieces);
  const prevPpp = model.avgBotPppEma ?? (rules === 'attack' ? 80 : 120);
  const nextPpp = prevPpp * 0.85 + botPpp * 0.15;
  model.avgBotPppEma = Number(nextPpp.toFixed(2));

  const pppAdvantage = Math.tanh((botPpp - prevPpp) / 90) * 0.28;
  const winBonus = draw ? 0 : botWon ? 0.26 : -0.22;
  const matchBonus = clamp(pppAdvantage + winBonus, -0.48, 0.52);

  const piecePivot = rules === 'attack' ? 14 : 20;
  const linePivot = rules === 'attack' ? 4 : 6;
  const lr = clamp(Number(options.learningRate) || 0.025, 0.005, 0.08);

  let lossSum = 0;
  let rewardSum = 0;
  let trainedSteps = 0;

  for (const st of steps) {
    if (!Array.isArray(st?.xVec) || st.xVec.length !== NEURAL_INPUT_SIZE) continue;
    const seq = clamp(Number(st.seq) || 0, 0, totalPieces);
    const futurePieces = Math.max(0, totalPieces - seq);
    const futureLines = Math.max(0, finalLines - (Number(st.linesBefore) || 0));
    const futureScore = Math.max(0, finalScore - (Number(st.scoreBefore) || 0));
    const immediateGarbage = Math.max(0, Number(st.garbageSent) || 0);
    const structHealth = estimateHealthFromEncodedVec(st.xVec);

    let rawReturn;
    if (toppedOut && futurePieces <= 6) {
      rawReturn = clamp(-0.9 + futurePieces * 0.09 + immediateGarbage * 0.12, -0.95, -0.2);
    } else if (!toppedOut && futurePieces <= 10) {
      rawReturn = clamp(
        0.24 + matchBonus * 0.65 + immediateGarbage * 0.1 + structHealth * 0.4,
        -0.55,
        0.95
      );
    } else {
      const survTerm = Math.tanh((futurePieces - piecePivot) / 30) * 0.36;
      const lineTerm = Math.tanh((futureLines - linePivot) / 14) * 0.32;
      const attackOrScoreTerm =
        rules === 'attack'
          ? Math.tanh(immediateGarbage / 2.5) * 0.3 + Math.tanh(futureScore / 12_000) * 0.1
          : Math.tanh(futureScore / 18_000) * 0.32;
      rawReturn = clamp(survTerm + lineTerm + attackOrScoreTerm + matchBonus * 0.55, -0.95, 0.96);
    }

    const stepReturn = clamp(0.66 * rawReturn + 0.34 * structHealth, -0.96, 0.96);
    rewardSum += stepReturn;

    const fwd = forwardNeuralVec(model, st.xVec);
    const err = fwd.predNorm - stepReturn;
    lossSum += err * err;
    applyBackpropStep(model, st.xVec, err * (1 - fwd.predNorm * fwd.predNorm), lr);
    trainedSteps++;

    const advantage = stepReturn - (model.duelRewardEma || 0) * 0.45;
    if (
      Array.isArray(st.altMeanVec) &&
      st.altMeanVec.length === NEURAL_INPUT_SIZE &&
      Math.abs(advantage) > 0.12
    ) {
      const pgScale = clamp(advantage * 0.42, -0.42, 0.44);
      const cFwd = forwardNeuralVec(model, st.xVec);
      applyBackpropStep(
        model,
        st.xVec,
        -pgScale * (1 - cFwd.predNorm * cFwd.predNorm),
        lr * 0.65
      );
      const aFwd = forwardNeuralVec(model, st.altMeanVec);
      applyBackpropStep(
        model,
        st.altMeanVec,
        pgScale * (1 - aFwd.predNorm * aFwd.predNorm),
        lr * 0.65
      );
    }
  }

  let episodeReward = 0;
  if (trainedSteps > 0) {
    applyContinualDangerAnchors(model, lr, trainedSteps);
    episodeReward = rewardSum / trainedSteps;
    model.botDuelEpisodes += 1;
    model.gradientSteps += trainedSteps;
    model.duelRewardEma = Number(
      (model.duelRewardEma * 0.85 + episodeReward * 0.15).toFixed(4)
    );
    roundModelWeights(model);
    recordNeuralHistoryPoint(
      model,
      lossSum / trainedSteps,
      episodeReward,
      options.now || Date.now()
    );
  }

  return {
    model,
    trainedSteps,
    episodeReward: Number(episodeReward.toFixed(4)),
    avgBatchLoss: trainedSteps > 0 ? Number((lossSum / trainedSteps).toFixed(4)) : null
  };
}
