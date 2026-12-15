import { unstable_cache } from 'next/cache';
import { CollateralToken, FixedYieldData, StakingData } from '@/app/types';
import { fetchJson } from '@/lib/lps';
import { getProjectLabel } from '@/lib/utils';

// Pendle PTs on the stablecoins of the main list, the fixed yields of the Fixed Yield tab
// and collaterals of the leverage markets

const PENDLE_API = 'https://api-v2.pendle.finance/core';
const CHAIN_ID = 1;
const ONE_DAY_MS = 86_400_000;
// with less time left, there is little to earn and the PT's market dries up
const MIN_DAYS_TO_MATURITY = 7;
// under that in its market, a PT can't be bought without moving its price much,
// it can still be a collateral of a leverage market, that has its own liquidity
const MIN_PT_LIQUIDITY_USD = 100_000;
// the pages listing the PTs revalidate as often
const REVALIDATE_SECS = 300;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

interface PendleListedMarket {
  address: string;
  expiry: string;
  // addresses prefixed with the chain id, e.g. 1-0x...
  pt: string;
  underlyingAsset: string;
}

interface PendleAsset {
  address: string;
  symbol: string;
  decimals: number;
  price?: { usd?: number | null };
  proIcon?: string;
}

interface PendleMarket {
  address: string;
  expiry: string;
  // issuer of the underlying, e.g. Ethena
  protocol?: string;
  pt: PendleAsset;
  underlyingAsset: PendleAsset;
  // what the PT is worth one of at maturity
  accountingAsset?: PendleAsset;
  liquidity?: { usd?: number };
  // 0.05 being 5%
  impliedApy: number;
}

const toAddress = (chainAddress: string) => chainAddress.slice(chainAddress.indexOf('-') + 1).toLowerCase();

// e.g. 25FEB2027, the way Pendle dates its tokens
function toMaturityLabel(maturity: number) {
  const date = new Date(maturity);
  return `${String(date.getUTCDate()).padStart(2, '0')}${MONTHS[date.getUTCMonth()]}${date.getUTCFullYear()}`;
}

export const getPendleMarketUrl = (market: string) =>
  `https://app.pendle.finance/trade/markets/${market}/swap?view=pt&chain=ethereum`;

// Pendle's markets that haven't matured yet, shared by the pages
const getLiveMarkets = unstable_cache(
  async () => (await fetchJson<{ markets: PendleListedMarket[] }>(`${PENDLE_API}/v1/${CHAIN_ID}/markets/active`)).markets,
  ['pendle-live-markets'],
  { revalidate: REVALIDATE_SECS },
);

const getMarket = unstable_cache(
  (address: string) => fetchJson<PendleMarket>(`${PENDLE_API}/v1/${CHAIN_ID}/markets/${address}`),
  ['pendle-market'],
  { revalidate: REVALIDATE_SECS },
);

// PTs on a stablecoin of the main list, or on the one such a stablecoin is built on, e.g. USDe for sUSDe,
// with a week at least before they mature
export async function fetchPendlePts(rates: StakingData[]): Promise<FixedYieldData[]> {
  try {
    const stables = new Map(rates.flatMap(rate => rate.address ? [[rate.address.toLowerCase(), rate] as const] : []));
    const baseStables = new Set(rates.flatMap(rate => rate.underlying ? [rate.underlying.toLowerCase()] : []));
    const minMaturity = Date.now() + MIN_DAYS_TO_MATURITY * ONE_DAY_MS;
    const candidates = (await getLiveMarkets()).filter(market => {
      const underlying = toAddress(market.underlyingAsset);
      return Date.parse(market.expiry) >= minMaturity && (stables.has(underlying) || baseStables.has(underlying));
    });

    const pts = await Promise.all(candidates.map(async (candidate): Promise<FixedYieldData | null> => {
      try {
        const market = await getMarket(candidate.address);
        const maturity = Date.parse(market.expiry);
        const fixedApy = market.impliedApy * 100;
        const price = market.pt.price?.usd || 0;
        if (!Number.isFinite(fixedApy) || fixedApy <= 0 || !price) return null;

        // a base stablecoin isn't in the main list, the PT goes by Pendle's names for it
        const stable = stables.get(market.underlyingAsset.address.toLowerCase());
        const underlyingSymbol = stable?.symbol || market.underlyingAsset.symbol;
        const project = stable?.project || market.protocol || 'Pendle';
        const name = `PT-${underlyingSymbol}`;
        return {
          id: market.address,
          symbol: `${name}-${toMaturityLabel(maturity)}`,
          name,
          address: market.pt.address as `0x${string}`,
          decimals: market.pt.decimals,
          image: market.pt.proIcon || stable?.image || '',
          underlyingSymbol,
          underlyingImage: stable?.image || market.underlyingAsset.proIcon || '',
          project,
          projectLabel: getProjectLabel(project),
          accountingSymbol: market.accountingAsset?.symbol || underlyingSymbol,
          fixedApy,
          variableApy: stable ? stable.avg30 || stable.apy : undefined,
          maturity,
          liquidity: market.liquidity?.usd || 0,
          price,
          link: getPendleMarketUrl(market.address),
        };
      } catch (err) {
        // the other PTs still get listed
        console.error(`Failed to fetch the Pendle market ${candidate.address}:`, err);
        return null;
      }
    }));
    return pts.filter((pt): pt is FixedYieldData => !!pt);
  } catch (err) {
    console.error('Failed to fetch the Pendle markets:', err);
    return [];
  }
}

// a PT to buy and hold, the others are only listed as collaterals
export const isBuyablePt = (pt: FixedYieldData) => pt.liquidity >= MIN_PT_LIQUIDITY_USD;

export const toCollateralToken = (pt: FixedYieldData): CollateralToken => ({
  symbol: pt.symbol,
  image: pt.image,
  apy: pt.fixedApy,
  vaultPrice: pt.price,
  decimals: pt.decimals,
  address: pt.address,
  maturity: pt.maturity,
});
