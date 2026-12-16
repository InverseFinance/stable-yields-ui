import type { FixedYieldData, LeverageData, StakingData } from '@/app/types';

// The filters of the yield tables: on the Stables tab, what a stablecoin does with its deposits and what it pays,
// on the Fixed Yield and Leverage tabs, a size floor under which an opportunity can't be entered or left at a fair price

export interface YieldFilters {
  // Stables tab: hides the yields where deposits are lent out to borrowers, directly or through other protocols
  noRehypothecation: boolean;
  // Stables tab: hides the yields that make holders wait to get their funds back at par
  instantExitOnly: boolean;
  // Stables tab: hides the yields at or below the 1-month US Treasury bill rate
  beatTbills: boolean;
  // Fixed Yield tab: hides the PTs whose Pendle market holds under MIN_PT_LIQUIDITY_USD
  minPtLiquidity: boolean;
  // Leverage tab: hides the markets with under MIN_LEVERAGE_LIQUIDITY_USD left to borrow
  minLeverageLiquidity: boolean;
}

export const DEFAULT_YIELD_FILTERS: YieldFilters = {
  noRehypothecation: true,
  instantExitOnly: false,
  beatTbills: false,
  minPtLiquidity: true,
  minLeverageLiquidity: true,
};

export function passesStableFilters(stable: StakingData, filters: YieldFilters, usTreasuryYield: number): boolean {
  if (filters.noRehypothecation && stable.lendsDeposits) return false;
  if (filters.instantExitOnly && stable.exitDelay) return false;
  // without the T-bill rate there's nothing to beat
  if (filters.beatTbills && usTreasuryYield > 0 && stable.apy <= usTreasuryYield) return false;
  return true;
}

// USD in a PT's Pendle market
export const MIN_PT_LIQUIDITY_USD = 100_000;
// USD left to borrow in a leverage market, under which there is no room to open a loop
export const MIN_LEVERAGE_LIQUIDITY_USD = 100_000;
// under that a PT's Pendle market holds next to nothing and its fixed APY means little: the PT isn't listed,
// even with the filter off
export const MIN_LISTED_PT_LIQUIDITY_USD = 10_000;

export const hasPtLiquidity = (pt: FixedYieldData) => pt.liquidity >= MIN_PT_LIQUIDITY_USD;
export const isListedPt = (pt: FixedYieldData) => pt.liquidity >= MIN_LISTED_PT_LIQUIDITY_USD;
// a market that has lent out all it can is no opportunity, a position held in it still is one
export const hasRoomToBorrow = (market: LeverageData) => market.liquidity >= MIN_LEVERAGE_LIQUIDITY_USD;
