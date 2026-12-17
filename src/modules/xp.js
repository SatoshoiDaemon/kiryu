// The curve is shared by progression, displays, administration and migrations.
const CURVE = Object.freeze({
  base: 100,
  earlyEnd: 100,
  earlyStep: 40,
  middleEnd: 300,
  middleStep: 120,
  lateLinear: 120,
  lateQuadraticNumerator: 3,
  lateQuadraticDenominator: 5,
});

function assertLevel(level) {
  if (!Number.isSafeInteger(level) || level < 0) throw new RangeError('O nível deve ser um inteiro seguro não negativo.');
}
function safeNumber(value) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('O XP acumulado excede o limite seguro.');
  return Number(value);
}
function middleBase() { return CURVE.base + CURVE.earlyStep * CURVE.earlyEnd; }
function lateBase() { return middleBase() + CURVE.middleStep * (CURVE.middleEnd - CURVE.earlyEnd); }
function roundedFraction(n, denominator) { return (n * 2n + denominator) / (denominator * 2n); }

function requiredXP(level) {
  assertLevel(level);
  if (level <= CURVE.earlyEnd) return CURVE.base + CURVE.earlyStep * level;
  if (level <= CURVE.middleEnd) return middleBase() + CURVE.middleStep * (level - CURVE.earlyEnd);
  const delta = BigInt(level - CURVE.middleEnd);
  return safeNumber(BigInt(lateBase()) + BigInt(CURVE.lateLinear) * delta
    + roundedFraction(BigInt(CURVE.lateQuadraticNumerator) * delta * delta, BigInt(CURVE.lateQuadraticDenominator)));
}

function sumIntegers(n) { return n * (n + 1n) / 2n; }
function sumSquares(n) { return n * (n + 1n) * (2n * n + 1n) / 6n; }

// Sum the individually rounded thresholds, including the repeating rounding
// corrections of the rational quadratic term.
function cumulativeBig(level) {
  const early = BigInt(Math.min(level, CURVE.earlyEnd + 1));
  let sum = early * BigInt(CURVE.base) + BigInt(CURVE.earlyStep) * early * (early - 1n) / 2n;
  const middle = BigInt(Math.max(0, Math.min(level, CURVE.middleEnd + 1) - CURVE.earlyEnd - 1));
  sum += middle * BigInt(middleBase()) + BigInt(CURVE.middleStep) * sumIntegers(middle);
  const late = BigInt(Math.max(0, level - CURVE.middleEnd - 1));
  const numerator = BigInt(CURVE.lateQuadraticNumerator);
  const denominator = BigInt(CURVE.lateQuadraticDenominator);
  let cycleCorrection = 0n;
  let remainderCorrection = 0n;
  for (let d = 1n; d <= denominator; d++) {
    const correction = roundedFraction(numerator * d * d, denominator) * denominator - numerator * d * d;
    cycleCorrection += correction;
    if (d <= late % denominator) remainderCorrection += correction;
  }
  const correction = (late / denominator) * cycleCorrection + remainderCorrection;
  sum += late * BigInt(lateBase()) + BigInt(CURVE.lateLinear) * sumIntegers(late)
    + (numerator * sumSquares(late) + correction) / denominator;
  return sum;
}
function cumulativeXP(level) {
  assertLevel(level);
  return safeNumber(cumulativeBig(level));
}
function normalizeProfile(profile) {
  const level = Math.max(0, Math.floor(Number(profile?.level) || 0));
  const xp = Math.max(0, Math.floor(Number(profile?.xp) || 0));
  assertLevel(level);
  if (!Number.isSafeInteger(xp)) throw new RangeError('XP inválido.');
  return { level, xp };
}
function totalXP(profile) {
  const { level, xp } = normalizeProfile(profile);
  return safeNumber(cumulativeBig(level) + BigInt(xp));
}
function profileTotalBig(profile) {
  const { level, xp } = normalizeProfile(profile);
  return cumulativeBig(level) + BigInt(xp);
}
function fromTotalBig(value) {
  let low = 0;
  let high = 1;
  while (cumulativeBig(high) <= value) {
    low = high;
    high *= 2;
    assertLevel(high);
  }
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (cumulativeBig(mid) <= value) low = mid;
    else high = mid;
  }
  return { level: low, xp: safeNumber(value - cumulativeBig(low)) };
}
function setTotalXp(profile, totalXp) {
  const target = Math.max(0, Math.floor(Number(totalXp) || 0));
  if (!Number.isSafeInteger(target)) throw new RangeError('O XP acumulado excede o limite seguro.');
  return { ...fromTotalBig(BigInt(target)), totalXp: target };
}
function addXp(profile, amount) {
  const state = normalizeProfile(profile);
  const added = Math.max(0, Math.floor(Number(amount) || 0));
  if (!Number.isSafeInteger(added)) throw new RangeError('XP inválido.');
  const next = fromTotalBig(profileTotalBig(state) + BigInt(added));
  return { ...next, levelsGained: next.level - state.level, xpAdded: added };
}
function removeXp(profile, amount) {
  const state = normalizeProfile(profile);
  const requested = Math.max(0, Math.floor(Number(amount) || 0));
  if (!Number.isSafeInteger(requested)) throw new RangeError('XP inválido.');
  const total = profileTotalBig(state);
  const removed = BigInt(requested) < total ? BigInt(requested) : total;
  const next = fromTotalBig(total - removed);
  return { ...next, levelsLost: state.level - next.level, xpRemoved: Number(removed) };
}
function addLevels(profile, count) {
  const state = normalizeProfile(profile);
  const levels = Math.max(0, Math.floor(Number(count) || 0));
  const level = state.level + levels;
  return { level, xp: Math.min(state.xp, requiredXP(level) - 1), levelsGained: levels };
}
function removeLevels(profile, count) {
  const state = normalizeProfile(profile);
  const levels = Math.min(state.level, Math.max(0, Math.floor(Number(count) || 0)));
  const level = state.level - levels;
  return { level, xp: Math.min(state.xp, requiredXP(level) - 1), levelsLost: levels };
}
function setLevel(profile, targetLevel) {
  const state = normalizeProfile(profile);
  const level = Math.max(0, Math.floor(Number(targetLevel) || 0));
  return { level, xp: Math.min(state.xp, requiredXP(level) - 1), levelsChanged: level - state.level };
}
function progressBar(xp, level, width = 16) {
  const progress = Math.min(1, Math.max(0, xp / requiredXP(level)));
  const filled = Math.floor(progress * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}
module.exports = { CURVE, requiredXP, cumulativeXP, totalXP, normalizeProfile, addXp, removeXp, addLevels, removeLevels, setTotalXp, setLevel, progressBar };
