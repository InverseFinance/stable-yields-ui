import { unstable_cache } from 'next/cache';
import { CollateralToken, FixedYieldData, StakingData } from '@/app/types';
import { fetchJson } from '@/lib/lps';
import { getProjectLabel } from '@/lib/utils';

// Pendle PTs on stablecoins, the fixed yields of the Fixed Yield tab, the ones on the stablecoins of the main list
// being collaterals of the leverage markets too

const PENDLE_API = 'https://api-v2.pendle.finance/core';
const CHAIN_ID = 1;
const ONE_DAY_MS = 86_400_000;
// how Pendle tags the markets on stablecoins, the ones listed beyond those on the main list's stablecoins
const STABLES_CATEGORY = 'stables';
// the most markets Pendle returns at once
const MARKETS_PAGE_SIZE = 100;
// with less time left, there is little to earn and the PT's market dries up, it's no longer taken as a collateral
const MIN_COLLATERAL_DAYS_TO_MATURITY = 7;
// the pages listing the PTs revalidate as often
const REVALIDATE_SECS = 300;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

interface PendleMarket {
  address: string;
  // of the underlying, e.g. sUSDe
  name: string;
  // issuer of the underlying, e.g. Ethena, missing for some
  protocol?: string | null;
  icon?: string;
  expiry: string;
  // token ids, addresses prefixed with the chain id, e.g. 1-0x...
  pt: string;
  underlyingAsset: string;
  // what the PT is worth one of at maturity
  accountingAsset: string;
  categoryIds?: string[];
  details?: {
    // USD of PT and SY in the market's pool
    liquidity?: number;
    // 0.05 being 5%
    impliedApy?: number;
  };
}

interface PendlePt {
  address: string;
  // e.g. PT sUSDe (USDe), what it's on and what it's worth one of at maturity
  name: string;
  decimals: number;
  proIcon?: string;
}

const toAddress = (id: string) => id.slice(id.indexOf('-') + 1).toLowerCase();

// e.g. 25FEB2027, the way Pendle dates its tokens
function toMaturityLabel(maturity: number) {
  const date = new Date(maturity);
  return `${String(date.getUTCDate()).padStart(2, '0')}${MONTHS[date.getUTCMonth()]}${date.getUTCFullYear()}`;
}

// e.g. USDe for PT sUSDe (USDe)
const getAccountingSymbol = (ptName: string) => ptName.match(/\(([^()]+)\)\s*$/)?.[1];

export const getPendleMarketUrl = (market: string) =>
  `https://app.pendle.finance/trade/markets/${market}/swap?view=pt&chain=ethereum`;

// Pendle's markets that haven't matured yet, with their implied APYs and liquidity, shared by the pages,
// a few calls for all of them rather than one per market, Pendle limits how many an IP makes in a week
const getLiveMarkets = unstable_cache(
  async () => {
    const markets: PendleMarket[] = [];
    for (let skip = 0; ; skip += MARKETS_PAGE_SIZE) {
      const page = await fetchJson<{ total: number; results: PendleMarket[] }>(
        `${PENDLE_API}/v2/markets/all?chainId=${CHAIN_ID}&isActive=true&limit=${MARKETS_PAGE_SIZE}&skip=${skip}`,
      );
      markets.push(...page.results);
      if (page.results.length < MARKETS_PAGE_SIZE || markets.length >= page.total) return markets;
    }
  },
  ['pendle-markets'],
  { revalidate: REVALIDATE_SECS },
);

// the PTs that haven't matured yet, Pendle lists the matured ones too
const getLivePts = unstable_cache(
  async () => {
    const { assets } = await fetchJson<{ assets: (PendlePt & { expiry?: string })[] }>(
      `${PENDLE_API}/v1/assets/all?chainId=${CHAIN_ID}&type=PT`,
    );
    const now = Date.now();
    return assets
      .filter(pt => !pt.expiry || Date.parse(pt.expiry) > now)
      .map(({ address, name, decimals, proIcon }): PendlePt => ({ address: address.toLowerCase(), name, decimals, proIcon }));
  },
  ['pendle-pts'],
  { revalidate: REVALIDATE_SECS },
);

// USD prices of the PTs keyed by token id, which Pendle updates about every minute
const getPtPrices = unstable_cache(
  async () => (await fetchJson<{ prices: Record<string, number | null> }>(
    `${PENDLE_API}/v1/prices/assets?chainId=${CHAIN_ID}&type=PT`,
  )).prices,
  ['pendle-pt-prices'],
  { revalidate: REVALIDATE_SECS },
);

// The PTs that haven't matured yet on Pendle's stablecoin markets, every maturity of each: the curated ones are on
// a stablecoin of the main list, or on the one such a stablecoin is built on, e.g. USDe for sUSDe
export async function fetchPendlePts(rates: StakingData[]): Promise<FixedYieldData[]> {
  try {
    const stables = new Map(rates.flatMap(rate => rate.address ? [[rate.address.toLowerCase(), rate] as const] : []));
    const baseStables = new Set(rates.flatMap(rate => rate.underlying ? [rate.underlying.toLowerCase()] : []));
    const [markets, livePts, prices] = await Promise.all([getLiveMarkets(), getLivePts(), getPtPrices()]);
    const ptsByAddress = new Map(livePts.map(pt => [pt.address, pt]));
    const now = Date.now();

    return markets.flatMap((market): FixedYieldData[] => {
      const underlying = toAddress(market.underlyingAsset);
      const curated = stables.has(underlying) || baseStables.has(underlying);
      const maturity = Date.parse(market.expiry);
      if (!(maturity > now) || !(curated || market.categoryIds?.includes(STABLES_CATEGORY))) return [];

      const ptAddress = toAddress(market.pt);
      const pt = ptsByAddress.get(ptAddress);
      const fixedApy = (market.details?.impliedApy ?? NaN) * 100;
      const price = prices[market.pt.toLowerCase()] || 0;
      if (!pt || !Number.isFinite(fixedApy) || fixedApy <= 0 || !price) return [];

      // a base stablecoin or another one isn't in the main list, the PT goes by Pendle's names for it
      const stable = stables.get(underlying);
      const underlyingSymbol = stable?.symbol || market.name;
      const project = stable?.project || market.protocol?.trim() || 'Pendle';
      const name = `PT-${underlyingSymbol}`;
      return [{
        id: market.address,
        symbol: `${name}-${toMaturityLabel(maturity)}`,
        name,
        address: ptAddress as `0x${string}`,
        decimals: pt.decimals,
        image: pt.proIcon || stable?.image || market.icon || '',
        underlyingSymbol,
        underlyingImage: stable?.image || market.icon || '',
        project,
        projectLabel: getProjectLabel(project),
        accountingSymbol: getAccountingSymbol(pt.name)
          || (market.accountingAsset === market.underlyingAsset ? underlyingSymbol : undefined),
        fixedApy,
        variableApy: stable ? stable.avg30 || stable.apy : undefined,
        maturity,
        liquidity: market.details?.liquidity || 0,
        price,
        link: getPendleMarketUrl(market.address),
        curated,
      }];
    });
  } catch (err) {
    console.error('Failed to fetch the Pendle markets:', err);
    return [];
  }
}

// a PT the leverage markets take as collateral: on a stablecoin of the main list, with a week left at least
export const isCollateralPt = (pt: FixedYieldData) =>
  pt.curated && pt.maturity >= Date.now() + MIN_COLLATERAL_DAYS_TO_MATURITY * ONE_DAY_MS;

export const toCollateralToken = (pt: FixedYieldData): CollateralToken => ({
  symbol: pt.symbol,
  image: pt.image,
  apy: pt.fixedApy,
  vaultPrice: pt.price,
  decimals: pt.decimals,
  address: pt.address,
  maturity: pt.maturity,
});
