'use strict';

const { STRATEGIES } = require('./settings');

const round2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;

function fib(n) {
  let a = 1; let b = 1;
  for (let i = 0; i < n; i++) [a, b] = [b, a + b];
  return a;
}

/**
 * Управление ставкой.
 *  fixed           — всегда базовая ставка.
 *  martingale      — после проигрыша ставка × множитель, после выигрыша сброс; не больше maxSteps шагов.
 *  anti_martingale — после выигрыша ставка × множитель, после проигрыша сброс; не больше maxSteps шагов.
 *  parlay          — после выигрыша ставка + полученная прибыль; сброс после maxSteps выигрышей подряд или проигрыша.
 *  fibonacci       — после проигрыша шаг вперёд по ряду 1,1,2,3,5,8…; после выигрыша два шага назад.
 * Ничья не меняет ставку. Ставка всегда ограничена maxStake.
 */
class MoneyManager {
  constructor(config) {
    this.setConfig(config);
    this.reset();
  }

  setConfig(config = {}) {
    const strategy = STRATEGIES.includes(config.strategy) ? config.strategy : 'fixed';
    const changed = this.config && this.config.strategy !== strategy;
    this.config = {
      strategy,
      baseStake: Math.max(1, Number(config.baseStake) || 1),
      multiplier: Math.max(1.01, Number(config.multiplier) || 2),
      maxSteps: Math.max(1, Math.round(Number(config.maxSteps) || 3)),
      maxStake: Math.max(1, Number(config.maxStake) || 50)
    };
    if (changed) this.reset();
  }

  reset() {
    this.step = 0;
    this.parlayStake = null;
  }

  nextStake() {
    const { strategy, baseStake, multiplier, maxStake } = this.config;
    let stake = baseStake;
    if (strategy === 'martingale' || strategy === 'anti_martingale') stake = baseStake * Math.pow(multiplier, this.step);
    else if (strategy === 'parlay') stake = this.parlayStake ?? baseStake;
    else if (strategy === 'fibonacci') stake = baseStake * fib(this.step);
    return round2(Math.max(1, Math.min(maxStake, stake)));
  }

  /** result: 'win' | 'loss' | 'draw'; stake — фактическая ставка; profit — чистая прибыль по сделке. */
  record(result, stake, profit) {
    const { strategy, maxSteps } = this.config;
    if (result !== 'win' && result !== 'loss') return;
    const win = result === 'win';
    switch (strategy) {
      case 'martingale':
        this.step = win ? 0 : this.step + 1;
        if (this.step > maxSteps) this.step = 0;
        break;
      case 'anti_martingale':
        this.step = win ? this.step + 1 : 0;
        if (this.step > maxSteps) this.step = 0;
        break;
      case 'parlay':
        if (win) {
          this.step += 1;
          const gained = Number(profit) > 0 ? Number(profit) : 0;
          this.parlayStake = this.step >= maxSteps ? null : round2((Number(stake) || this.nextStake()) + gained);
          if (this.step >= maxSteps) this.step = 0;
        } else {
          this.reset();
        }
        break;
      case 'fibonacci':
        this.step = win ? Math.max(0, this.step - 2) : this.step + 1;
        if (this.step > maxSteps) this.step = 0;
        break;
      default:
        break;
    }
  }

  describe() {
    return { strategy: this.config.strategy, step: this.step, nextStake: this.nextStake() };
  }
}

module.exports = { MoneyManager, fib };
