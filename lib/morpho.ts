import { unstable_cache } from 'next/cache';
import { CollateralToken, LeverageData, StakingData } from '@/app/types';
import { getCollateralRates, getMaxLeverage, getNetApy, isWorthLeveraging, MIN_LEVERAGE, MIN_MARKET_ASSETS_USD } from '@/lib/leverage';
import { getEthenaMultiplier } from '@/lib/ethena-points';
import { fetchJson, getMainListCoins, toLpCoins } from '@/lib/lps';

// Morpho's Read API, its GraphQL API shuts down on January 31, 2027
const MORPHO_API = 'https://api.morpho.org/v0';
const MORPHO_BLUE = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';
const CHAIN_ID = 1;
// the dollar stablecoins we take as debt, Morpho markets borrow all sorts of assets
// one of these tokens counts as a dollar
const DEBT_TOKENS = new Map([
  ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', { symbol: 'USDC', decimals: 6 }],
  ['0xdac17f958d2ee523a2206206994597c13d831ec7', { symbol: 'USDT', decimals: 6 }],
  ['0x6c3ea9036406852006290770bedfcaba0e23a0e8', { symbol: 'PYUSD', decimals: 6 }],
  ['0xdc035d45d973e3ec169d2276ddab16f1e407384f', { symbol: 'USDS', decimals: 18 }],
  ['0x8292bb45bf1ee4d140127049757c2e0ff06317ed', { symbol: 'RLUSD', decimals: 18 }],
  ['0xe343167631d89b6ffc58b88d6b7fb0228795491d', { symbol: 'USDG', decimals: 6 }],
]);
// our filters fit the market list in one page, a cursor is still followed this far
const MAX_LIST_PAGES = 10;
// Morpho's API blocks a server sending too many requests, its answers are shared by the pages for that long
const REVALIDATE_SECS = 300;
const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
// AdaptiveCurveIRM: the rate at target utilization is set by the market, the curve around it is fixed
const TARGET_UTILIZATION = 0.9;
const CURVE_STEEPNESS = 4;

interface MorphoApiPage<T> {
  data: T[];
  // null on the last page
  cursor: string | null;
}

interface MorphoApiMarket {
  market_id: `0x${string}`;
  loan_token: string;
  collateral_token: string;
  // liquidation LTV, 1e18 being 100%
  lltv_wad: string;
}

interface MorphoApiMarketState {
  // in loan token units, accrued to the time of the request
  total_supply_assets: string;
  total_borrow_assets: string;
  // borrow rate per second at the target utilization, 1e18 being 100%, null for another IRM
  rate_at_target_per_second_wad: string | null;
}

interface MorphoApiMarketLiquidity {
  // in loan token units: what the market holds, and what vaults can reallocate to it for a borrower
  market_liquidity: string;
  reallocatable_liquidity: string;
}

interface MarketFigures {
  // supplied to the market, in USD
  size: number;
  // borrowable amount, reallocations included, in USD
  liquidity: number;
  // in %
  utilization: number;
  // in %
  borrowApy: number;
}

export const getMorphoMarketUrl = (marketId: string) => `https://app.morpho.org/ethereum/market/${marketId}`;

const toDollars = (amount: string, decimals: number) => Number(amount) / 10 ** decimals;

// The AdaptiveCurveIRM borrow rate at a utilization, compounded continuously as Morpho accrues interest
function getAdaptiveCurveBorrowApy(rateAtTargetPerSecond: number, utilization: number) {
  const err = (utilization - TARGET_UTILIZATION)
    / (utilization > TARGET_UTILIZATION ? 1 - TARGET_UTILIZATION : TARGET_UTILIZATION);
  const coeff = err < 0 ? 1 - 1 / CURVE_STEEPNESS : CURVE_STEEPNESS - 1;
  return Math.expm1((coeff * err + 1) * rateAtTargetPerSecond * SECONDS_PER_YEAR);
}

// Markets listed in Morpho's app taking one of these tokens as collateral
async function fetchListedMarkets(collaterals: string[]): Promise<MorphoApiMarket[]> {
  const query = [
    `chain_id=${CHAIN_ID}`,
    'listed=true',
    'limit=1000',
    ...collaterals.map(address => `collateral_tokens=${address}`),
  ].join('&');
  const markets: MorphoApiMarket[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res: MorphoApiPage<MorphoApiMarket> = await fetchJson(
      `${MORPHO_API}/blue/markets?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    markets.push(...res.data);
    cursor = res.cursor;
    if (!cursor) break;
  }
  return markets;
}

// Size, liquidity and rates of a market, null when it's too small to list
async function fetchMarketFigures(marketId: string, debtDecimals: number): Promise<MarketFigures | null> {
  const marketUrl = `${MORPHO_API}/blue/markets/${CHAIN_ID}:${marketId}`;
  const { data: state } = await fetchJson<{ data: MorphoApiMarketState }>(`${marketUrl}/state`);
  const size = toDollars(state.total_supply_assets, debtDecimals);
  if (size < MIN_MARKET_ASSETS_USD) return null;

  const utilization = toDollars(state.total_borrow_assets, debtDecimals) / size;
  const [{ data: liquidity }, borrowApy] = await Promise.all([
    fetchJson<{ data: MorphoApiMarketLiquidity }>(`${marketUrl}/liquidity`),
    state.rate_at_target_per_second_wad
      ? getAdaptiveCurveBorrowApy(Number(state.rate_at_target_per_second_wad) / 1e18, utilization)
      // the API has no current rate for another IRM, its shortest average stands in
      : fetchJson<{ data: { borrow_apy_averages: Record<string, number | null> } }>(`${marketUrl}/apy-averages`)
        .then(res => res.data.borrow_apy_averages['6h']),
  ]);
  if (borrowApy == null) return null;

  return {
    size,
    liquidity: toDollars(liquidity.market_liquidity, debtDecimals) + toDollars(liquidity.reallocatable_liquidity, debtDecimals),
    utilization: utilization * 100,
    borrowApy: borrowApy * 100,
  };
}

const getListedMarkets = unstable_cache(fetchListedMarkets, ['morpho-listed-markets'], { revalidate: REVALIDATE_SECS });
const getMarketFigures = unstable_cache(fetchMarketFigures, ['morpho-market-figures'], { revalidate: REVALIDATE_SECS });

// Morpho's USD price of a token, undefined when it has none
async function fetchTokenPrice(address: string): Promise<number | undefined> {
  const { data } = await fetchJson<{ data: { price: number | null } }>(`${MORPHO_API}/tokens/${CHAIN_ID}:${address}/price`);
  return data.price ?? undefined;
}

// the token holders of a main list stable get, the one a market takes as collateral
const getCollateralToken = (rate: CollateralToken) => rate.zapAddress
  ? { symbol: rate.zapSymbol || rate.symbol, decimals: rate.zapDecimals ?? rate.decimals }
  : { symbol: rate.symbol, decimals: rate.decimals };

// Morpho markets borrowing a dollar stablecoin against a stablecoin of the main list, or a PT on one
export async function fetchMorphoMarkets(rates: StakingData[], pts: CollateralToken[] = []): Promise<LeverageData[]> {
  try {
    const collateralRates = getCollateralRates([...rates, ...pts]);
    if (!collateralRates.size) return [];
    const mainListCoins = getMainListCoins(rates);
    const listedMarkets = await getListedMarkets([...collateralRates.keys()]);
    const candidates = listedMarkets.flatMap(market => {
      const rate = collateralRates.get(market.collateral_token.toLowerCase());
      const debtToken = DEBT_TOKENS.get(market.loan_token.toLowerCase());
      // a max LTV too low for a loop rules the market out before its figures are requested
      const isLoopable = getMaxLeverage(Number(market.lltv_wad) / 1e18) >= MIN_LEVERAGE;
      return rate && debtToken && isLoopable ? [{ market, rate, debtToken }] : [];
    });

    const markets = await Promise.all(candidates.map(async ({ market, rate, debtToken }) => {
      try {
        const [figures, collateralPrice] = await Promise.all([
          getMarketFigures(market.market_id, debtToken.decimals),
          // a position is valued at the main list's price, Morpho's is only needed without one
          rate.vaultPrice ? undefined : fetchTokenPrice(market.collateral_token).catch(() => undefined),
        ]);
        if (!figures) return null;

        const collateralToken = getCollateralToken(rate);
        const debt = toLpCoins([{ address: market.loan_token, symbol: debtToken.symbol }], mainListCoins)[0];
        const collateralApy = rate.apy || 0;
        const lltv = Number(market.lltv_wad) / 1e18;
        const maxLeverage = getMaxLeverage(lltv);
        const leverageMarket: LeverageData = {
          id: market.market_id,
          name: `${collateralToken.symbol}/${debt.symbol}`,
          project: 'Morpho',
          collateral: {
            symbol: collateralToken.symbol,
            coins: [{ address: market.collateral_token, symbol: collateralToken.symbol, image: rate.image }],
          },
          debt,
          liquidity: figures.liquidity,
          utilization: figures.utilization,
          maxLeverage,
          maxLtv: lltv * 100,
          collateralApy,
          collateralMaturity: rate.maturity,
          pointsMultiplier: getEthenaMultiplier('Morpho', [collateralToken.symbol]),
          borrowApy: figures.borrowApy,
          maxNetApy: getNetApy(collateralApy, figures.borrowApy, maxLeverage),
          link: getMorphoMarketUrl(market.market_id),
          positionSource: {
            kind: 'morpho',
            contract: MORPHO_BLUE as `0x${string}`,
            marketId: market.market_id,
            collateralDecimals: collateralToken.decimals,
            debtDecimals: debtToken.decimals,
            collateralPrice,
            collateralVaultPrice: rate.vaultPrice,
          },
        };
        return isWorthLeveraging(leverageMarket) ? leverageMarket : null;
      } catch (err) {
        // the other markets still get listed
        console.error(`Failed to fetch Morpho market ${market.market_id}:`, err);
        return null;
      }
    }));
    return markets.filter((market): market is LeverageData => !!market);
  } catch (err) {
    console.error('Failed to fetch Morpho markets:', err);
    return [];
  }
}
