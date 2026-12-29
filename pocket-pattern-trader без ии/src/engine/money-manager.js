'use strict';

function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error('Сумма ставки должна быть конечным положительным числом');
  const rounded = Math.round((n + Number.EPSILON) * 100) / 100;
  if (rounded <= 0) throw new Error('Минимальная точность ставки — 0.01');
  return rounded;
}

function fibAt(index) {
  const n = Math.max(0, Math.floor(index));
  if (n <= 1) return 1;
  let a = 1;
  let b = 1;
  for (let i = 2; i <= n; i++) {
    const c = a + b;
    a = b;
    b = c;
  }
  return b;
}

const STRATEGIES = {
  fixed: {
    id: 'fixed',
    name: 'Fixed Amount (Фиксированная)',
    shortName: 'Fixed',
    description:
      'Каждая сделка открывается на фиксированную базовую сумму независимо от исхода прошлых сделок. Обеспечивает максимальную предсказуемость и контроль просадки.'
  },
  martingale: {
    id: 'martingale',
    name: 'Martingale (Мартингейл)',
    shortName: 'Martingale',
    description:
      'После каждого убытка ставка умножается на заданный коэффициент (например, ×2.1), чтобы одной прибыльной сделкой перекрыть серию потерь. При выигрыше или достижении макс. шага возврат к базовой ставке.'
  },
  anti_martingale: {
    id: 'anti_martingale',
    name: 'Anti-Martingale (Анти-Мартингейл)',
    shortName: 'Anti-Martingale',
    description:
      'Увеличивает ставку на заданный коэффициент после каждого выигрыша, ускоряя рост капитала на удачной серии. При первом проигрыше или по завершении лимита шагов возвращается к базовой ставке.'
  },
  parlay: {
    id: 'parlay',
    name: 'Parlay (Парлай)',
    shortName: 'Parlay',
    description:
      'Положительная прогрессия с реинвестированием: при выигрыше к текущей ставке добавляется полученная прибыль (ставка + профит) на протяжении заданного числа шагов. При проигрыше или завершении серии возврат к базовой ставке.'
  },
  fibonacci: {
    id: 'fibonacci',
    name: 'Fibonacci (Фибоначчи)',
    shortName: 'Fibonacci',
    description:
      'Мягкая компенсационная система по ряду Фибоначчи (1, 1, 2, 3, 5, 8, 13… × базовая ставка). При проигрыше шаг сдвигается на +1 вперёд, при выигрыше — откат на 2 шага назад (при лимите шагов — сброс).'
  }
};

class MoneyManager {
  constructor(config = {}) {
    this.updateConfig(config);
    this.step = 0;
    this.currentAmount = this.baseBet;
    this.lastOutcome = null;
  }

  updateConfig(config = {}) {
    const prevStrategy = this.strategy;
    const prevBase = this.baseBet;
    this.strategy = STRATEGIES[config.strategy] ? config.strategy : 'fixed';
    const baseBet = Number(config.baseBet ?? config.amount ?? 1);
    if (!Number.isFinite(baseBet) || baseBet <= 0) throw new Error('Базовая ставка должна быть положительной');
    this.baseBet = round2(baseBet);
    this.multiplier = Math.max(1.05, Number(config.multiplier ?? config.martingaleMultiplier) || 2.1);
    this.maxSteps = Math.max(1, Math.min(15, Math.floor(Number(config.maxSteps ?? config.mmMaxSteps) || 4)));
    this.repeatOnTie = config.repeatOnTie !== false;

    if (prevStrategy !== this.strategy || prevBase !== this.baseBet) {
      this.reset();
    }
  }

  reset() {
    this.step = 0;
    this.currentAmount = round2(this.baseBet);
    this.lastOutcome = null;
  }

  getNextAmount() {
    if (this.strategy === 'fixed') return round2(this.baseBet);
    if (this.strategy === 'parlay') return round2(this.currentAmount);
    if (this.strategy === 'fibonacci') return round2(this.baseBet * fibAt(this.step));
    // martingale & anti_martingale
    return round2(this.baseBet * Math.pow(this.multiplier, this.step));
  }

  /**
   * Updates progression state after a deal closes.
   * @param {number} netProfit - >0 win, <0 loss, 0 draw/tie
   * @param {number} [tradedAmount] - stake of the closed deal
   */
  onTradeResult(netProfit, tradedAmount = null) {
    const profit = Number(netProfit || 0);
    const amount = tradedAmount != null ? Number(tradedAmount) : this.getNextAmount();

    if (profit === 0) {
      this.lastOutcome = 'draw';
      if (!this.repeatOnTie && this.strategy !== 'fixed') {
        this.reset();
      }
      return this.getState();
    }

    const isWin = profit > 0;
    this.lastOutcome = isWin ? 'win' : 'loss';

    switch (this.strategy) {
      case 'fixed':
        this.step = 0;
        this.currentAmount = round2(this.baseBet);
        break;

      case 'martingale':
        if (isWin) {
          this.step = 0;
        } else {
          this.step = this.step + 1 > this.maxSteps ? 0 : this.step + 1;
        }
        this.currentAmount = this.getNextAmount();
        break;

      case 'anti_martingale':
        if (isWin) {
          this.step = this.step + 1 > this.maxSteps ? 0 : this.step + 1;
        } else {
          this.step = 0;
        }
        this.currentAmount = this.getNextAmount();
        break;

      case 'parlay':
        if (isWin) {
          if (this.step + 1 > this.maxSteps) {
            this.step = 0;
            this.currentAmount = round2(this.baseBet);
          } else {
            this.step += 1;
            this.currentAmount = round2(amount + profit);
          }
        } else {
          this.step = 0;
          this.currentAmount = round2(this.baseBet);
        }
        break;

      case 'fibonacci':
        if (isWin) {
          this.step = Math.max(0, this.step - 2);
        } else {
          this.step = this.step + 1 > this.maxSteps ? 0 : this.step + 1;
        }
        this.currentAmount = this.getNextAmount();
        break;

      default:
        this.reset();
    }

    return this.getState();
  }

  getPreviewSequence(payoutPct = 82) {
    const seq = [];
    const count = this.strategy === 'fixed' ? 1 : Math.min(6, this.maxSteps + 1);
    let parlayAmt = round2(this.baseBet);
    for (let i = 0; i < count; i++) {
      if (this.strategy === 'fixed') {
        seq.push(round2(this.baseBet));
      } else if (this.strategy === 'fibonacci') {
        seq.push(round2(this.baseBet * fibAt(i)));
      } else if (this.strategy === 'parlay') {
        seq.push(parlayAmt);
        parlayAmt = round2(parlayAmt * (1 + payoutPct / 100));
      } else {
        seq.push(round2(this.baseBet * Math.pow(this.multiplier, i)));
      }
    }
    return seq;
  }

  restoreState(state = {}) {
    const step = Number(state.step);
    this.step = Number.isInteger(step) ? Math.max(0, Math.min(this.maxSteps, step)) : 0;
    this.lastOutcome = ['win', 'loss', 'draw'].includes(state.lastOutcome) ? state.lastOutcome : null;
    const amount = Number(state.currentAmount);
    this.currentAmount = Number.isFinite(amount) && amount > 0 ? round2(amount) : this.getNextAmount();
    return this.getState();
  }

  getPersistentState() {
    return { strategy: this.strategy, baseBet: this.baseBet, multiplier: this.multiplier, maxSteps: this.maxSteps, step: this.step, currentAmount: this.currentAmount, lastOutcome: this.lastOutcome };
  }

  getState() {
    const meta = STRATEGIES[this.strategy] || STRATEGIES.fixed;
    return {
      strategy: this.strategy,
      name: meta.name,
      shortName: meta.shortName,
      description: meta.description,
      baseBet: this.baseBet,
      multiplier: this.multiplier,
      maxSteps: this.maxSteps,
      step: this.step,
      nextAmount: this.getNextAmount(),
      lastOutcome: this.lastOutcome,
      previewSequence: this.getPreviewSequence()
    };
  }
}

module.exports = {
  MoneyManager,
  STRATEGIES,
  fibAt
};
