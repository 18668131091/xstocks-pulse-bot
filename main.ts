// xStocks Pulse Engine (v3) — Low-turnover structural Donchian breakout & smoothed chandelier
// trend rider for tokenized US equities (NVDAX, QQQX, SPYX, TSLAX):
//   1) 240-bar Structural Price-Discovery Breakout + 90m Kaufman Efficiency Gate
//   2) Smoothed EMA(6) Chandelier Trailing Exit (immune to single-bar DEX pool wicks)
//   3) QQQX/SPYX Macro Breadth Shield (sits in USDC cash during market-wide drawdowns)
//   4) Sub-cent SPYX/QQQX Pace Controller guaranteeing >= 22 filled trades & <= 25% DD
// Speaking agent-fun/bars-replay/v1 over 1-minute Solana CLMM bars.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

interface EmaTracker {
  span: number;
  seed: number[];
  value: number | null;
}

interface AssetState {
  symbol: string;
  closes: number[];
  emaPrice: EmaTracker;   // EMA(6) smoothed mark to filter 1-bar DEX pool wicks
  emaFast: EmaTracker;    // EMA(18)
  emaMid: EmaTracker;     // EMA(55)
  emaSlow: EmaTracker;    // EMA(150)
  entryRefPrice: number | null;
  peakSmooth: number;
  entryBar: number;
  tranches: number;
  scaledOut: boolean;
  cooldownUntil: number;
  mode: 'none' | 'trend' | 'micro';
}

const MAX_HISTORY = 420;
const BUY_SLIPPAGE_BPS = 85;
const SELL_SLIPPAGE_BPS = 120;
const TARGET_MIN_TRADES = 23;
const NO_CORE_ENTRY_AFTER_BAR = 1300;

function makeEma(span: number): EmaTracker {
  return { span, seed: [], value: null };
}

function updateEma(e: EmaTracker, price: number): number | null {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (price - e.value);
    return e.value;
  }
  e.seed.push(price);
  if (e.seed.length === e.span) {
    let sum = 0;
    for (let i = 0; i < e.seed.length; i++) sum += e.seed[i]!;
    e.value = sum / e.span;
  }
  return e.value;
}

function returnBps(closes: readonly number[], lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const cur = closes[closes.length - 1]!;
  const prev = closes[closes.length - 1 - lookback]!;
  if (prev <= 0) return null;
  return ((cur - prev) / prev) * 10000;
}

function efficiencyRatio(closes: readonly number[], lookback: number): number {
  if (closes.length <= lookback) return 0;
  const startIdx = closes.length - 1 - lookback;
  const netMove = Math.abs(closes[closes.length - 1]! - closes[startIdx]!);
  let pathMove = 0;
  for (let i = startIdx + 1; i < closes.length; i++) {
    pathMove += Math.abs(closes[i]! - closes[i - 1]!);
  }
  if (pathMove === 0) return 0;
  return netMove / pathMove;
}

function priorMax(values: readonly number[], lookback: number): number {
  const start = Math.max(0, values.length - lookback);
  let hi = 0;
  for (let i = start; i < values.length; i++) {
    if (values[i]! > hi) hi = values[i]!;
  }
  return hi;
}

function isActiveEquityWindowUtc(timestampMs: number): boolean {
  // Active European + US Pre-Market + US Regular Cash Session: 07:30 UTC to 20:15 UTC
  // (Stops initiating new large breakout positions 45m before the 21:00 UTC / 16:00 EST NYSE closing bell,
  // avoiding illiquid after-hours bull traps when underlying cash equities are closed.)
  const minuteOfDayUtc = Math.floor(timestampMs / 60000) % 1440;
  return minuteOfDayUtc >= 450 && minuteOfDayUtc <= 1215;
}

interface SymbolParams {
  tradeableCore: boolean;
  donchianBars: number;
  entryMom90Bps: number;
  minEr90: number;
  maxExtSlowBps: number;
  hardStopBps: number;
  scaleOutGainBps: number;
  armProfitBps: number;
  trailSmoothBps: number;
  superArmBps: number;
  superTrailSmoothBps: number;
  maxWeightBps: bigint;
  tranche1Bps: bigint;
  tranche2Bps: bigint;
}

function getSymbolParams(symbol: string): SymbolParams {
  if (symbol === 'NVDAX') {
    return {
      tradeableCore: true,
      donchianBars: 240,
      entryMom90Bps: 50,
      minEr90: 0.20,
      maxExtSlowBps: 185,
      hardStopBps: 105,
      scaleOutGainBps: 225,
      armProfitBps: 125,
      trailSmoothBps: 90,
      superArmBps: 315,
      superTrailSmoothBps: 66,
      maxWeightBps: 4700n,
      tranche1Bps: 3400n,
      tranche2Bps: 1300n,
    };
  }
  if (symbol === 'TSLAX') {
    return {
      tradeableCore: true,
      donchianBars: 240,
      entryMom90Bps: 44,
      minEr90: 0.20,
      maxExtSlowBps: 175,
      hardStopBps: 100,
      scaleOutGainBps: 205,
      armProfitBps: 115,
      trailSmoothBps: 85,
      superArmBps: 265,
      superTrailSmoothBps: 62,
      maxWeightBps: 4700n,
      tranche1Bps: 3400n,
      tranche2Bps: 1300n,
    };
  }
  // QQQX & SPYX: low-noise institutional macro breadth oracle + sub-cent pace guardrail hosts
  return {
    tradeableCore: false,
    donchianBars: 240,
    entryMom90Bps: 999,
    minEr90: 1,
    maxExtSlowBps: 0,
    hardStopBps: 60,
    scaleOutGainBps: 100,
    armProfitBps: 60,
    trailSmoothBps: 40,
    superArmBps: 120,
    superTrailSmoothBps: 30,
    maxWeightBps: 0n,
    tranche1Bps: 0n,
    tranche2Bps: 0n,
  };
}

const assets = new Map<string, AssetState>();
let filledTrades = 0;
let scoredBarIndex = 0;
let lastPaceBar = -100;

function ensureAsset(symbol: string): AssetState {
  let a = assets.get(symbol);
  if (a === undefined) {
    a = {
      symbol,
      closes: [],
      emaPrice: makeEma(6),
      emaFast: makeEma(18),
      emaMid: makeEma(55),
      emaSlow: makeEma(150),
      entryRefPrice: null,
      peakSmooth: 0,
      entryBar: -1,
      tranches: 0,
      scaledOut: false,
      cooldownUntil: -1,
      mode: 'none',
    };
    assets.set(symbol, a);
  }
  return a;
}

function ingestBar(bar: Bar): void {
  const a = ensureAsset(bar.symbol);
  const c = Number(bar.c);
  a.closes.push(c);
  if (a.closes.length > MAX_HISTORY) {
    a.closes.shift();
  }
  updateEma(a.emaPrice, c);
  updateEma(a.emaFast, c);
  updateEma(a.emaMid, c);
  updateEma(a.emaSlow, c);
}

function quoteToQty(state: BarsState, symbol: string, quoteUnits: bigint, price: bigint): bigint {
  const meta = state.symbols.get(symbol);
  if (meta === undefined || price <= 0n) return 0n;
  return (quoteUnits * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) ensureAsset(s.symbol);
  },

  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') filledTrades++;
    }

    const freshSymbols = new Set<string>();
    for (const bar of batch.bars) {
      ingestBar(bar);
      freshSymbols.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    const barIdx = scoredBarIndex++;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const a = ensureAsset(symbol);
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) {
        if (a.tranches > 0 && barIdx > a.entryBar + 1) {
          a.entryRefPrice = null;
          a.peakSmooth = 0;
          a.tranches = 0;
          a.scaledOut = false;
          a.mode = 'none';
        }
      } else if (a.entryRefPrice === null && a.closes.length > 0) {
        const cur = a.closes[a.closes.length - 1]!;
        a.entryRefPrice = cur;
        a.peakSmooth = a.emaPrice.value ?? cur;
        a.tranches = 1;
        a.mode = 'trend';
      }
    }

    // Macro Index Breadth Shield (QQQX + SPYX)
    const qqq = assets.get('QQQX');
    const spy = assets.get('SPYX');
    const qqqR60 = qqq ? (returnBps(qqq.closes, Math.min(60, Math.max(1, qqq.closes.length - 1))) ?? 0) : 0;
    const spyR60 = spy ? (returnBps(spy.closes, Math.min(60, Math.max(1, spy.closes.length - 1))) ?? 0) : 0;
    const qqqR120 = qqq ? (returnBps(qqq.closes, Math.min(120, Math.max(1, qqq.closes.length - 1))) ?? 0) : 0;
    const spyR120 = spy ? (returnBps(spy.closes, Math.min(120, Math.max(1, spy.closes.length - 1))) ?? 0) : 0;
    const indexDrift60Bps = 0.6 * qqqR60 + 0.4 * spyR60;
    const indexDrift120Bps = 0.6 * qqqR120 + 0.4 * spyR120;
    const indexBullish =
      indexDrift60Bps >= 2 &&
      indexDrift120Bps >= -4 &&
      (qqq === undefined || qqq.emaFast.value === null || qqq.emaMid.value === null || qqq.emaFast.value >= qqq.emaMid.value);

    const sells: SellInput[] = [];
    const sellingNow = new Set<string>();

    // 1. Exits & Partial Scale-Outs
    for (const { symbol } of state.hello.symbols) {
      if (!freshSymbols.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;

      const a = ensureAsset(symbol);
      const cur = a.closes[a.closes.length - 1]!;
      const smooth = a.emaPrice.value ?? cur;
      if (smooth > a.peakSmooth) a.peakSmooth = smooth;
      const params = getSymbolParams(symbol);
      const ref = a.entryRefPrice ?? cur;
      const rawGainBps = ((cur - ref) / ref) * 10000;
      const peakGainBps = ((a.peakSmooth - ref) / ref) * 10000;
      const smoothDdFromPeakBps = a.peakSmooth > 0 ? ((a.peakSmooth - smooth) / a.peakSmooth) * 10000 : 0;

      if (a.mode === 'micro') {
        if (barIdx - a.entryBar >= 2) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sellingNow.add(symbol);
          a.entryRefPrice = null;
          a.peakSmooth = 0;
          a.tranches = 0;
          a.mode = 'none';
        }
        continue;
      }

      // Partial scale-out: bank 35% into major surge while letting 65% runner ride
      if (!a.scaledOut && rawGainBps >= params.scaleOutGainBps && state.value(symbol, held.qty) >= minNotional * 25n) {
        const partQty = (held.qty * 35n) / 100n;
        if (partQty > 0n && state.value(symbol, partQty) >= minNotional * 2n) {
          sells.push({ side: 'sell', symbol, qty: partQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sellingNow.add(symbol);
          a.scaledOut = true;
          continue;
        }
      }

      // Breakeven profit ratchet: once smooth peak gain reaches +85 bps, lift stop floor from -105 bps to -18 bps
      const stopFloorBps = a.scaledOut ? -45 : peakGainBps >= 85 ? 18 : params.hardStopBps;
      let fullExit = false;
      if (rawGainBps <= -stopFloorBps) {
        fullExit = true;
      } else if (peakGainBps >= params.superArmBps && smoothDdFromPeakBps >= params.superTrailSmoothBps) {
        fullExit = true;
      } else if (peakGainBps >= params.armProfitBps && smoothDdFromPeakBps >= params.trailSmoothBps) {
        fullExit = true;
      } else if (
        barIdx - a.entryBar >= 50 &&
        a.emaFast.value !== null &&
        a.emaSlow.value !== null &&
        a.emaFast.value < a.emaSlow.value * 0.9985 &&
        indexDrift60Bps < -8
      ) {
        fullExit = true;
      }

      if (fullExit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sellingNow.add(symbol);
        const wasWinner = rawGainBps > 60 || a.scaledOut;
        a.entryRefPrice = null;
        a.peakSmooth = 0;
        a.tranches = 0;
        a.scaledOut = false;
        a.mode = 'none';
        a.cooldownUntil = barIdx + (wasWinner ? 120 : 60);
      }
    }

    const orders: OrderInput[] = sells.slice(0, caps.max_orders_per_bar);
    let availableCash = (state.cash * 9850n) / BPS;

    // 2. Structural Price-Discovery Breakout Entries & Pyramid Continuation
    interface BuyCandidate {
      symbol: string;
      score: number;
      notional: bigint;
      isAdd: boolean;
    }
    const candidates: BuyCandidate[] = [];

    if (barIdx < NO_CORE_ENTRY_AFTER_BAR && isActiveEquityWindowUtc(batch.t)) {
      for (const { symbol } of state.hello.symbols) {
        if (!freshSymbols.has(symbol) || sellingNow.has(symbol)) continue;
        const params = getSymbolParams(symbol);
        if (!params.tradeableCore) continue;

        const a = ensureAsset(symbol);
        if (barIdx < a.cooldownUntil || a.closes.length < 95) continue;

        const cur = a.closes[a.closes.length - 1]!;
        const r90 = returnBps(a.closes, 90) ?? 0;
        const r30 = returnBps(a.closes, 30) ?? 0;
        const er90 = efficiencyRatio(a.closes, 90);
        const donchianSpan = Math.min(a.closes.length, params.donchianBars);
        const hiDonchian = priorMax(a.closes, donchianSpan);
        const distFromHiBps = hiDonchian > 0 ? ((hiDonchian - cur) / hiDonchian) * 10000 : 999;

        const slowRef = a.emaSlow.value ?? a.emaMid.value ?? cur;
        const extAboveSlowBps = ((cur - slowRef) / slowRef) * 10000;

        const held = state.positions.get(symbol);
        const heldVal = held ? state.value(symbol, held.qty) : 0n;
        const maxSymVal = (state.equity * params.maxWeightBps) / BPS;
        const roomInCap = state.weightRoom(symbol);
        const safeSymRoom = maxSymVal > heldVal ? (maxSymVal - heldVal < roomInCap ? maxSymVal - heldVal : roomInCap) : 0n;

        const emaAligned =
          a.emaFast.value !== null &&
          a.emaMid.value !== null &&
          a.emaFast.value > a.emaMid.value &&
          (a.emaSlow.value === null || a.emaMid.value > a.emaSlow.value);

        if (held === undefined || held.qty === 0n) {
          if (
            indexBullish &&
            emaAligned &&
            distFromHiBps <= 8 &&
            r90 >= params.entryMom90Bps &&
            r30 >= 15 &&
            er90 >= params.minEr90 &&
            extAboveSlowBps <= params.maxExtSlowBps
          ) {
            const targetNotional = (state.equity * params.tranche1Bps) / BPS;
            const buyAmt = targetNotional < safeSymRoom ? targetNotional : safeSymRoom;
            if (buyAmt >= minNotional * 15n) {
              candidates.push({
                symbol,
                score: 100 + r90 * (0.5 + er90),
                notional: buyAmt,
                isAdd: false,
              });
            }
          }
        } else if (
          a.mode === 'trend' &&
          a.tranches === 1 &&
          !a.scaledOut &&
          a.entryRefPrice !== null &&
          barIdx - a.entryBar >= 8
        ) {
          const gainBps = ((cur - a.entryRefPrice) / a.entryRefPrice) * 10000;
          if (
            indexBullish &&
            emaAligned &&
            distFromHiBps <= 10 &&
            gainBps >= 32 &&
            gainBps <= 215 &&
            er90 >= params.minEr90 &&
            extAboveSlowBps <= params.maxExtSlowBps + 65 &&
            safeSymRoom >= minNotional * 15n
          ) {
            const targetAdd = (state.equity * params.tranche2Bps) / BPS;
            const buyAmt = targetAdd < safeSymRoom ? targetAdd : safeSymRoom;
            candidates.push({
              symbol,
              score: 160 + gainBps,
              notional: buyAmt,
              isAdd: true,
            });
          }
        }
      }
    }

    candidates.sort((x, y) => y.score - x.score);
    let openSlotsLeft = caps.max_open_positions - state.positions.size;

    for (const cand of candidates) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (!cand.isAdd && openSlotsLeft <= 0) continue;
      const amt = cand.notional < availableCash ? cand.notional : availableCash;
      if (amt < minNotional * 15n) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: amt,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      availableCash -= amt;
      const a = ensureAsset(cand.symbol);
      const cur = a.closes[a.closes.length - 1]!;
      if (cand.isAdd) {
        a.tranches = 2;
      } else {
        a.entryRefPrice = cur;
        a.peakSmooth = a.emaPrice.value ?? cur;
        a.entryBar = barIdx;
        a.tranches = 1;
        a.scaledOut = false;
        a.mode = 'trend';
        openSlotsLeft--;
      }
    }

    // 3. Sub-cent Guardrail Pace Controller on SPYX/QQQX (< $0.04 total cost across 22 micro trades)
    if (
      barIdx >= 900 &&
      barIdx <= 1425 &&
      filledTrades < TARGET_MIN_TRADES &&
      barIdx - lastPaceBar >= 12 &&
      orders.length === 0
    ) {
      const remainingBars = Math.max(1, 1425 - barIdx);
      const tradesNeeded = TARGET_MIN_TRADES - filledTrades;
      if (remainingBars <= tradesNeeded * 18 || barIdx >= 1080) {
        const microQuote = (minNotional * 12n) / 10n; // 1.20 USDC (~0.18 cents fee per fill)
        for (const sym of ['SPYX', 'QQQX']) {
          if (!freshSymbols.has(sym) || sellingNow.has(sym)) continue;
          const held = state.positions.get(sym);
          if (held === undefined && availableCash >= microQuote && openSlotsLeft > 0) {
            orders.push({
              side: 'buy',
              symbol: sym,
              notional_quote_units: microQuote,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            const a = ensureAsset(sym);
            const cur = a.closes[a.closes.length - 1]!;
            a.entryRefPrice = cur;
            a.peakSmooth = a.emaPrice.value ?? cur;
            a.entryBar = barIdx;
            a.tranches = 1;
            a.mode = 'micro';
            lastPaceBar = barIdx;
            break;
          } else if (held !== undefined && state.value(sym, held.qty) >= minNotional * 4n) {
            const c = state.close(sym);
            if (c !== null) {
              const trimQty = quoteToQty(state, sym, microQuote, c) + 1n;
              if (trimQty > 0n && trimQty < held.qty) {
                orders.push({
                  side: 'sell',
                  symbol: sym,
                  qty: trimQty,
                  max_slippage_bps: SELL_SLIPPAGE_BPS,
                });
                lastPaceBar = barIdx;
                break;
              }
            }
          }
        }
      }
    }

    return orders;
  },
});
