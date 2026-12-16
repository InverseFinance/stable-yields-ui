import type { FixedYieldData, LeverageData, LpData, StakingData } from '@/app/types';
import { formatDate, getProjectLabel } from '@/lib/utils';

// The search box of the yield tables, shared by their tabs: a row matches when each word searched is in the texts
// it shows, case and punctuation aside, so "pt susde" finds PT-sUSDe and "usg/sdola" finds USG/sDOLA

// lowercase letters, digits and spaces
const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9\s]/g, '');

export const toSearchTerms = (query: string) => normalize(query).split(/\s+/).filter(Boolean);

export function matchesSearch(texts: (string | undefined)[], terms: string[]): boolean {
  if (!terms.length) return true;
  const haystack = normalize(texts.filter(Boolean).join(' '));
  return terms.every(term => haystack.includes(term));
}

// what each kind of row is searched by: its tokens and protocols, and a PT's maturity date
export const getStableSearchTexts = (stable: StakingData) => [
  stable.symbol,
  stable.name,
  stable.underlyingSymbol,
  stable.zapSymbol,
  stable.project,
  getProjectLabel(stable.project),
];

export const getPtSearchTexts = (pt: FixedYieldData) => [
  pt.name,
  pt.symbol,
  pt.underlyingSymbol,
  pt.accountingSymbol,
  pt.project,
  pt.projectLabel,
  'Pendle',
  formatDate(pt.maturity),
];

export const getLpSearchTexts = (lp: LpData) => [lp.symbol, lp.name, lp.project, ...lp.coins.map(coin => coin.symbol)];

export const getLeverageSearchTexts = (market: LeverageData) => [
  market.name,
  market.project,
  market.collateral.symbol,
  ...market.collateral.coins.map(coin => coin.symbol),
  market.debt.symbol,
];
