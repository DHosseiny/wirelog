import Big from "big.js";
import type { Candle } from "./candles.js";

export const MFI_PERIOD = 14;

/** Pass one chronological slot per interval from a single market, using null for gaps. */
export function calculateMfi(slots: readonly (Candle | null)[], period = MFI_PERIOD): (number | null)[] {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("MFI period must be a positive integer.");

  let positive = new Big(0);
  let total = new Big(0);
  let previousPrice: Big | null = null;
  let consecutiveFlows = 0;
  const history: { positive: Big; total: Big }[] = [];

  return slots.map((bar, index) => {
    if (!bar || bar.partial) {
      previousPrice = null;
      consecutiveFlows = 0;
      return null;
    }
    // The common divisor of three in HLC3 cancels in both the comparison and the MFI ratio.
    const price = new Big(bar.high).plus(bar.low).plus(bar.close);
    if (previousPrice && bar.volume !== null && !bar.volumeProxy) {
      consecutiveFlows++;
      const direction = price.cmp(previousPrice);
      if (direction !== 0) {
        const flow = price.times(bar.volume);
        total = total.plus(flow);
        if (direction > 0) positive = positive.plus(flow);
      }
    } else {
      // This candle's price can establish the baseline for the next flow.
      consecutiveFlows = 0;
    }
    previousPrice = price;

    // Subtract the cumulative totals at the candle immediately preceding this window's flows.
    const position = index % period;
    const before = history[position];
    history[position] = { positive, total };
    if (!before || consecutiveFlows < period) return null;
    const windowFlow = total.minus(before.total);
    return windowFlow.eq(0) ? null : positive.minus(before.positive).times(100).div(windowFlow).toNumber();
  });
}
