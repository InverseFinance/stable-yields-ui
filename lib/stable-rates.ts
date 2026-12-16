import { unstable_cache } from 'next/cache';
import { formatUnits, parseAbi, type Address } from 'viem';
import { StakingData } from '@/app/types';
import { fetchJson } from '@/lib/lps';
import { archiveClient } from '@/lib/rpc';

// Yield-bearing stablecoins of the main list, with the methodology of inverse-web's
// /api/dola/sdola-comparator that the app used to fetch: APYs from the vaults' exchange rates onchain,
// TVLs from DefiLlama and prices from CoinGecko

const ONE_DAY_SECS = 86_400;
const ONE_YEAR_SECS = 365 * ONE_DAY_SECS;
const WEEKS_PER_YEAR = 365 / 7;
// one block per 12s slot since the merge, slots without a block make the estimates a bit off
const SECONDS_PER_BLOCK = 12;
// 1e18 share units: the assets they convert to, read with 18 decimals, are the assets per share
// for any vault whose shares and assets have the same decimals
const SHARE_UNITS = BigInt(10) ** BigInt(18);
// the pages listing the rates revalidate as often
const REVALIDATE_SECS = 300;

const DEFILLAMA_CHART_API = 'https://yields.llama.fi/chart';
// serves CoinGecko's prices for coingecko:<id> coins, without an API key
const LLAMA_PRICES_API = 'https://coins.llama.fi/prices/current';
const ETHENA_YIELDS_API = 'https://ethena.fi/api/yields/protocol-and-staking-yield';
const CURVE_SAVINGS_API = 'https://prices.curve.finance/v1/crvusd/savings/statistics';
const SKY_OVERALL_API = 'https://info-sky.blockanalitica.com/api/v1/overall/?format=json';
const YEARN_SNAPSHOT_API = 'https://kong.yearn.fi/api/rest/snapshot/1';
const MONOLITH_DEPLOYMENTS_API = 'https://app.monolith.market/api/deployments?cacheFirst=true&factory=0xc68F3e777f28c52FF9DB0276a14F59D96Aa2f931&chainId=1';

const SDOLA: Address = '0xb45ad160634c528Cc3D2926d9807104FA3157305';
// DOLA price feed of Inverse Finance, 18 decimals
const DOLA_FEED: Address = '0x6255981e2a1EBeA600aFC506185590eD383517be';

const vaultAbi = parseAbi([
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function decimals() view returns (uint8)',
]);
const sDolaAbi = parseAbi(['function weeklyRevenue(uint256 week) view returns (uint256)']);
const priceFeedAbi = parseAbi(['function latestAnswer() view returns (int256)']);

export interface StableRates {
  // when the rates were computed, in ms
  timestamp: number;
  // highest APY first
  rates: StakingData[];
}

interface TvlInputs {
  // underlying assets held by the vault
  totalAssets: number;
  // USD price of the token priced, the underlying for most vaults
  price: number;
  llamaTvl?: number;
}

interface StableVault {
  symbol: string;
  project: string;
  link: string;
  // ERC-4626 vault the exchange rate and the assets are read from
  address: Address;
  underlying: Address;
  underlyingSymbol: string;
  // DefiLlama yield pool, for the TVL
  pool?: string;
  // CoinGecko id of the vault, or of its underlying that the exchange rate then converts
  coingeckoId: string;
  pricedToken: 'vault' | 'underlying';
  // APY the project reports, DefiLlama's pool APY when unset or unavailable,
  // shown when the exchange rate didn't grow in the last block
  fetchProjectApy?: () => Promise<number>;
  // the exchange rate grows unevenly from block to block, e.g. Maple's with loan payments,
  // so the last block's growth misses part of the yield and the reported APY is the current one
  useReportedApy?: boolean;
  // TVL in USD, DefiLlama's pool TVL when unset
  getTvl?: (inputs: TvlInputs) => number;
  image: string;
  largeImage?: string;
  // deposits are lent out to borrowers, directly or through other protocols' markets,
  // the tables' "No rehypothecation" filter hides the stable
  lendsDeposits?: boolean;
  // what holders wait for to redeem at par, unset when a redemption is instant
  exitDelay?: string;
  // reads it onchain when the protocol can change it, exitDelay being kept when that fails
  fetchExitDelay?: () => Promise<string | undefined>;
}

// APY of an APR in %, compounded a number of times a year
const aprToApy = (apr: number, compoundingsPerYear: number) =>
  ((1 + apr / 100 / compoundingsPerYear) ** compoundingsPerYear - 1) * 100;

async function fetchEthenaApy(): Promise<number> {
  const { stakingYield } = await fetchJson<{ stakingYield: { value: number } }>(ETHENA_YIELDS_API);
  return stakingYield.value;
}

async function fetchScrvUsdApy(): Promise<number> {
  const { proj_apy } = await fetchJson<{ proj_apy: number }>(CURVE_SAVINGS_API);
  return proj_apy;
}

async function fetchSUsdsApy(): Promise<number> {
  const [overall] = await fetchJson<{ sky_savings_rate_apy: string }[]>(SKY_OVERALL_API);
  return Number(overall.sky_savings_rate_apy) * 100;
}

interface YearnSnapshot {
  performance?: {
    oracle?: { apy?: number | null } | null;
    estimated?: { apy?: number | null } | null;
    historical?: { weeklyNet?: number | null } | null;
  } | null;
}

// Yearn's estimated APY for a vault, else its net APY over the last week
async function fetchYearnApy(vault: Address): Promise<number> {
  const { performance } = await fetchJson<YearnSnapshot>(`${YEARN_SNAPSHOT_API}/${vault}`);
  return (performance?.oracle?.apy || performance?.estimated?.apy || performance?.historical?.weeklyNet || 0) * 100;
}

// staking APY of a Monolith stablecoin, already in % (inverse-web multiplies it by 100 once more)
async function fetchMonolithStakingApy(deploymentId: number): Promise<number> {
  const { deployments } = await fetchJson<{ deployments: { id: number | string; stakingApy: number }[] }>(MONOLITH_DEPLOYMENTS_API);
  return deployments.find(d => d.id === deploymentId)?.stakingApy || 0;
}

// sDOLA's APY over its last full week of revenue, compounded weekly, as Inverse's dola-staking API reports it
async function fetchSDolaApy(): Promise<number> {
  // sDOLA counts weeks from the unix epoch, the current one isn't over
  const lastWeek = BigInt(Math.floor(Date.now() / 1000 / (7 * ONE_DAY_SECS)) - 1);
  const [revenue, totalAssets] = await Promise.all([
    archiveClient.readContract({ address: SDOLA, abi: sDolaAbi, functionName: 'weeklyRevenue', args: [lastWeek] }),
    archiveClient.readContract({ address: SDOLA, abi: vaultAbi, functionName: 'totalAssets' }),
  ]);
  if (!totalAssets) return 0;
  return aprToApy(Number(revenue) / Number(totalAssets) * WEEKS_PER_YEAR * 100, WEEKS_PER_YEAR);
}

const cooldownAbi = parseAbi([
  'function cooldownDuration() view returns (uint24)',
  'function redeemCoolDownPeriod() view returns (uint256)',
]);

// the wait a cooldown in seconds makes, none when it's 0
function formatCooldown(secs: number): string | undefined {
  if (secs <= 0) return undefined;
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))}-minute cooldown`;
  if (secs < ONE_DAY_SECS) return `${Math.round(secs / 3600)}-hour cooldown`;
  return `${Math.round(secs / ONE_DAY_SECS)}-day cooldown`;
}

// a cooldown the protocol sets onchain
async function readCooldown(address: Address, functionName: 'cooldownDuration' | 'redeemCoolDownPeriod'): Promise<string | undefined> {
  const secs = await archiveClient.readContract({ address, abi: cooldownAbi, functionName });
  return formatCooldown(Number(secs));
}

const STABLE_VAULTS: StableVault[] = [
  {
    symbol: 'sfrxUSD',
    project: 'Frax',
    link: 'https://frax.com/earn',
    pool: '42523cca-14b0-44f6-95fb-4781069520a5',
    address: '0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6',
    underlying: '0xCAcd6fd266aF91b8AeD52aCCc382b4e165586E29',
    underlyingSymbol: 'frxUSD',
    coingeckoId: 'frax-usd',
    pricedToken: 'underlying',
    image: 'https://assets.coingecko.com/coins/images/53964/standard/sfrxUSD.png?1737792232',
    largeImage: 'https://cdn.jsdelivr.net/gh/curvefi/curve-assets/images/assets/0xcf62f905562626cfcdd2261162a51fd02fc9c5b6.png',
  },
  {
    symbol: 'sUSDe',
    project: 'Ethena',
    link: 'https://app.ethena.fi/earn',
    pool: '66985a81-9c51-46ca-9977-42b4fe7bc6df',
    address: '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497',
    underlying: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3',
    underlyingSymbol: 'USDe',
    coingeckoId: 'ethena-usde',
    pricedToken: 'underlying',
    fetchProjectApy: fetchEthenaApy,
    // Ethena sets the unstaking cooldown from the liquidity of USDe's reserve, it has been up to 7 days
    exitDelay: 'Cooldown',
    fetchExitDelay: () => readCooldown('0x9D39A5DE30e57443BfF2A8307A4256c8797A3497', 'cooldownDuration'),
    image: 'https://assets.coingecko.com/coins/images/33669/standard/sUSDe-Symbol-Color.png?1716307680',
    largeImage: 'https://cdn.jsdelivr.net/gh/curvefi/curve-assets/images/assets/0x9d39a5de30e57443bff2a8307a4256c8797a3497.png',
  },
  {
    symbol: 'sDOLA',
    project: 'FiRM',
    link: 'https://earn.inverse.finance',
    pool: 'bf0f95c9-bc46-467d-9762-1d80ff50cd74',
    address: SDOLA,
    underlying: '0x865377367054516e17014CcdED1e7d814EDC9ce4',
    underlyingSymbol: 'DOLA',
    coingeckoId: 'dola-usd',
    pricedToken: 'underlying',
    fetchProjectApy: fetchSDolaApy,
    // its DOLA valued at the price of Inverse's feed
    getTvl: ({ totalAssets, price }) => totalAssets * price,
    image: 'https://assets.coingecko.com/coins/images/35495/standard/sDOLAlogoFINAL.png?1708922289',
    largeImage: 'https://cdn.jsdelivr.net/gh/curvefi/curve-assets/images/assets/0xb45ad160634c528cc3d2926d9807104fa3157305.png',
  },
  {
    symbol: 'scrvUSD',
    project: 'Curve',
    link: 'https://crvusd.curve.fi/#/ethereum/scrvUSD',
    pool: '5fd328af-4203-471b-bd16-1705c726d926',
    address: '0x0655977FEb2f289A4aB78af67BAB0d17aAb84367',
    underlying: '0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E',
    underlyingSymbol: 'crvUSD',
    coingeckoId: 'crvusd',
    pricedToken: 'underlying',
    fetchProjectApy: fetchScrvUsdApy,
    image: 'https://assets.coingecko.com/coins/images/51712/standard/scrvusd.jpg?1746671018',
    largeImage: 'https://cdn.jsdelivr.net/gh/curvefi/curve-assets/images/assets/0x0655977feb2f289a4ab78af67bab0d17aab84367.png',
  },
  {
    symbol: 'sUSDS',
    project: 'Sky',
    link: 'https://sky.money',
    pool: 'd8c4eff5-c8a9-46fc-a888-057c4c668e72',
    address: '0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD',
    underlying: '0xdC035D45d973E3EC169d2276DDab16f1e407384F',
    underlyingSymbol: 'USDS',
    coingeckoId: 'usds',
    pricedToken: 'underlying',
    fetchProjectApy: fetchSUsdsApy,
    image: 'https://cdn.jsdelivr.net/gh/curvefi/curve-assets/images/assets/0xa3931d71877c0e7a3148cb7eb4463524fec27fbd.png',
  },
  {
    symbol: 'yvUSDS-1',
    project: 'Yearn',
    link: 'https://yearn.fi/vaults/1/0x182863131F9a4630fF9E27830d945B1413e347E8',
    pool: '7501ef09-87d1-405c-b2b2-f269b2727289',
    address: '0x182863131F9a4630fF9E27830d945B1413e347E8',
    underlying: '0xdC035D45d973E3EC169d2276DDab16f1e407384F',
    underlyingSymbol: 'USDS',
    coingeckoId: 'usds',
    pricedToken: 'underlying',
    fetchProjectApy: () => fetchYearnApy('0x182863131F9a4630fF9E27830d945B1413e347E8'),
    // not lending, despite its Spark and Grove strategy names: they stake the USDS in Sky's SPK and GROVE
    // reward farms, which hold it, and sell the rewards for more USDS
    image: 'https://token-assets-one.vercel.app/api/tokens/1/0xdc035d45d973e3ec169d2276ddab16f1e407384f/logo-128.png',
  },
  {
    symbol: 'fxSAVE',
    project: 'Fx-protocol',
    link: 'https://fx.aladdin.club/v2/fxsave',
    pool: 'ee0b7069-f8f3-4aa2-a415-728f13e6cc3d',
    address: '0x7743e50F534a7f9F1791DdE7dCD89F7783Eefc39',
    underlying: '0x65C9A641afCEB9C0E6034e558A319488FA0FA3be',
    underlyingSymbol: 'fxUSD',
    // CoinGecko prices fxSAVE, not the stability pool share it holds
    coingeckoId: 'fx-usd-saving',
    pricedToken: 'vault',
    // the stability pool fxSAVE redeems from makes redemptions wait a cooldown, unless they pay a fee
    exitDelay: 'Cooldown',
    fetchExitDelay: () => readCooldown('0x65C9A641afCEB9C0E6034e558A319488FA0FA3be', 'redeemCoolDownPeriod'),
    image: 'https://raw.githubusercontent.com/AladdinDAO/aladdin-assets/refs/heads/main/images/branding/fxSave.png',
  },
  {
    symbol: 'sreUSD',
    project: 'Resupply',
    link: 'https://resupply.fi/savings-reusd',
    pool: 'a1b05c10-6d01-4b64-9247-4e86ca82a291',
    address: '0x557AB1e003951A73c12D16F0fEA8490E39C33C35',
    underlying: '0x57aB1E0003F623289CD798B1824Be09a793e4Bec',
    underlyingSymbol: 'reUSD',
    coingeckoId: 'resupply-usd',
    pricedToken: 'underlying',
    image: 'https://raw.githubusercontent.com/resupplyfi/resupply-brand-kit/refs/heads/main/Logos%20%26%20Token%20Icons/sreUSD%20-%20Logo%20Design/sreUSD%20-%20Token%20icon/sreusd-icon-green-bg-128.png',
  },
  {
    symbol: 'yBOLD',
    project: 'Yearn',
    link: 'https://yearn.fi/vaults/1/0x9F4330700a36B29952869fac9b33f45EEdd8A3d8',
    pool: '4c29f645-12db-461f-a1d7-16900d624271',
    // Staked yBOLD, the yield is measured on its exchange rate
    address: '0x23346B04a7f55b8760E5860AA5A77383D63491cD',
    underlying: '0x6440f144b7e50D6a8439336510312d2F54beB01D',
    underlyingSymbol: 'BOLD',
    coingeckoId: 'liquity-bold-2',
    pricedToken: 'underlying',
    fetchProjectApy: () => fetchYearnApy('0x9F4330700a36B29952869fac9b33f45EEdd8A3d8'),
    image: 'https://www.inverse.finance/assets/projects/ybold.png',
  },
  {
    symbol: 'yvUSDT-1',
    project: 'Yearn',
    link: 'https://yearn.fi/vaults/1/0x310B7Ea7475A0B449Cfd73bE81522F1B88eFAFaa',
    pool: 'daf810d4-b190-4d9a-a5c6-f784d6272a77',
    address: '0x310B7Ea7475A0B449Cfd73bE81522F1B88eFAFaa',
    underlying: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    underlyingSymbol: 'USDT',
    coingeckoId: 'tether',
    pricedToken: 'underlying',
    fetchProjectApy: () => fetchYearnApy('0x310B7Ea7475A0B449Cfd73bE81522F1B88eFAFaa'),
    // supplied to SparkLend and to a Yearn-curated Morpho vault
    lendsDeposits: true,
    image: 'https://token-assets-one.vercel.app/api/tokens/1/0xdac17f958d2ee523a2206206994597c13d831ec7/logo-128.png',
  },
  {
    symbol: 'yvUSD',
    project: 'Yearn',
    link: 'https://yearn.fi/vaults/1/0x696d02Db93291651ED510704c9b286841d506987',
    pool: '13995c55-4d83-4784-b6a8-3dac45e05675',
    address: '0x696d02Db93291651ED510704c9b286841d506987',
    underlying: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    underlyingSymbol: 'USDC',
    coingeckoId: 'usd-coin',
    pricedToken: 'underlying',
    fetchProjectApy: () => fetchYearnApy('0x696d02Db93291651ED510704c9b286841d506987'),
    // the vault's assets less the TVL of DefiLlama's yvUSD pool, whose underlying token is yvUSD itself
    getTvl: ({ totalAssets, llamaTvl }) => totalAssets - (llamaTvl || 0),
    // part of it is lent on Morpho and other markets, some through loops, the rest is mostly in yvUSDS-1
    lendsDeposits: true,
    image: 'https://yearn.fi/yvusd-128.png',
  },
  {
    symbol: 'sGHO',
    project: 'Aave',
    link: 'https://app.aave.com/sgho/',
    pool: '19d024ed-9c70-4323-9a81-fe873ea5f0e0',
    address: '0xE1753F2e00940cC31213dd92013cF019DFE4ca1d',
    underlying: '0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f',
    underlyingSymbol: 'GHO',
    coingeckoId: 'gho',
    pricedToken: 'underlying',
    image: 'https://app.aave.com/icons/tokens/sgho.svg',
    largeImage: 'https://www.inverse.finance/assets/projects/sgho.png',
  },
  {
    symbol: 'swanUSD',
    project: 'Swan DAO',
    link: 'https://swanusd.com/',
    address: '0xfa80c7349cC2357C42A64C2954B24B1a61C29435',
    underlying: '0x9BF2B2F57A2968A0E81546Ed50cBbbb7C9d6e05E',
    underlyingSymbol: 'swanUSD',
    coingeckoId: 'swanusd',
    pricedToken: 'underlying',
    fetchProjectApy: () => fetchMonolithStakingApy(2),
    image: 'https://app.monolith.market/coins/0xd0a32f6d4850f9d6df7d4f8f84af1fcd3cf993cc.png',
  },
  {
    symbol: 'syrupUSDC',
    project: 'Maple',
    link: 'https://maple.finance/',
    pool: '43641cf5-a92e-416b-bce9-27113d3c0db6',
    address: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b',
    underlying: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    underlyingSymbol: 'USDC',
    coingeckoId: 'usd-coin',
    pricedToken: 'underlying',
    useReportedApy: true,
    // lent to institutional borrowers, withdrawals wait their turn as loans are repaid
    lendsDeposits: true,
    exitDelay: 'Withdrawal queue',
    image: 'https://coin-images.coingecko.com/coins/images/54658/large/syrupUSDC.png',
  },
  {
    symbol: 'syrupUSDT',
    project: 'Maple',
    link: 'https://maple.finance/',
    pool: '8edfdf02-cdbb-43f7-bca6-954e5fe56813',
    address: '0x356B8d89c1e1239Cbbb9dE4815c39A1474d5BA7D',
    underlying: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    underlyingSymbol: 'USDT',
    coingeckoId: 'tether',
    pricedToken: 'underlying',
    useReportedApy: true,
    lendsDeposits: true,
    exitDelay: 'Withdrawal queue',
    image: 'https://coin-images.coingecko.com/coins/images/69514/large/syrupUSDT.png',
  },
];

interface BlockRef {
  number: bigint;
  timestamp: number;
}

interface VaultState {
  // underlying assets per share, null when the vault can't be read, e.g. it wasn't deployed yet
  exchangeRate: number | null;
  totalAssets: bigint | null;
}

// vault states at a block, in the order of STABLE_VAULTS
interface Snapshot {
  block: BlockRef;
  states: VaultState[];
}

// latest point of a DefiLlama pool chart
interface LlamaPoolPoint {
  tvlUsd: number;
  apy: number | null;
}

const toBlockRef = (block: { number: bigint; timestamp: bigint }): BlockRef =>
  ({ number: block.number, timestamp: Number(block.timestamp) });

const getBlock = async (blockNumber: bigint) => toBlockRef(await archiveClient.getBlock({ blockNumber }));

// Block mined about at a past timestamp: estimated at 12s a block, then corrected once for the slots that had no block,
// which leaves it minutes off at most, the APYs use its actual timestamp
async function getBlockAt(timestamp: number, head: BlockRef): Promise<BlockRef> {
  const estimate = await getBlock(head.number - BigInt(Math.round((head.timestamp - timestamp) / SECONDS_PER_BLOCK)));
  return getBlock(estimate.number + BigInt(Math.round((timestamp - estimate.timestamp) / SECONDS_PER_BLOCK)));
}

async function takeSnapshot(block: BlockRef): Promise<Snapshot> {
  const results = await archiveClient.multicall({
    blockNumber: block.number,
    contracts: STABLE_VAULTS.flatMap(vault => [
      { address: vault.address, abi: vaultAbi, functionName: 'convertToAssets', args: [SHARE_UNITS] } as const,
      { address: vault.address, abi: vaultAbi, functionName: 'totalAssets' } as const,
    ]),
  });
  const read = (index: number) => results[index].status === 'success' ? results[index].result as bigint : null;
  return {
    block,
    states: STABLE_VAULTS.map((_, i) => {
      const assetsPerShareUnits = read(2 * i);
      return {
        exchangeRate: assetsPerShareUnits ? Number(formatUnits(assetsPerShareUnits, 18)) : null,
        totalAssets: read(2 * i + 1),
      };
    }),
  };
}

// a past snapshot only feeds the averages, without it they are left at 0
async function takePastSnapshot(head: BlockRef, days: number): Promise<Snapshot | null> {
  try {
    return await takeSnapshot(await getBlockAt(head.timestamp - days * ONE_DAY_SECS, head));
  } catch (err) {
    console.error(`Failed to read the stable vaults ${days} days ago:`, err);
    return null;
  }
}

async function readDecimals(): Promise<number[]> {
  const results = await archiveClient.multicall({
    contracts: STABLE_VAULTS.map(vault => ({ address: vault.address, abi: vaultAbi, functionName: 'decimals' } as const)),
  });
  return results.map(r => r.status === 'success' ? r.result : 18);
}

// Compounded yearly growth of the exchange rate since a past snapshot, in %,
// 0 when it can't be measured, e.g. the vault is younger than the period
function getApy(vaultIndex: number, current: Snapshot, past: Snapshot | null): number {
  const rate = current.states[vaultIndex].exchangeRate;
  const pastRate = past?.states[vaultIndex].exchangeRate;
  const seconds = past ? current.block.timestamp - past.block.timestamp : 0;
  if (!rate || !pastRate || seconds <= 0) return 0;
  const apy = 100 * ((rate / pastRate) ** (ONE_YEAR_SECS / seconds) - 1);
  // a step in the exchange rate within the last block can annualize to Infinity
  return Number.isFinite(apy) ? apy : 0;
}

async function fetchLlamaPool(pool: string): Promise<LlamaPoolPoint | undefined> {
  const { status, data } = await fetchJson<{ status: string; data: LlamaPoolPoint[] }>(`${DEFILLAMA_CHART_API}/${pool}`);
  return status === 'success' ? data.at(-1) : undefined;
}

// USD prices keyed by CoinGecko id
async function fetchCoingeckoPrices(ids: string[]): Promise<Record<string, number>> {
  const { coins } = await fetchJson<{ coins: Record<string, { price: number }> }>(
    `${LLAMA_PRICES_API}/${ids.map(id => `coingecko:${id}`).join(',')}`,
  );
  return Object.fromEntries(Object.entries(coins).map(([key, { price }]) => [key.replace('coingecko:', ''), price]));
}

async function readDolaPrice(): Promise<number | undefined> {
  try {
    const answer = await archiveClient.readContract({ address: DOLA_FEED, abi: priceFeedAbi, functionName: 'latestAnswer' });
    return answer > BigInt(0) ? Number(formatUnits(answer, 18)) : undefined;
  } catch (err) {
    console.error('Failed to read the DOLA price feed:', err);
    return undefined;
  }
}

async function fetchProjectApy(vault: StableVault): Promise<number | undefined> {
  try {
    return await vault.fetchProjectApy?.();
  } catch (err) {
    console.error(`Failed to fetch the ${vault.symbol} APY:`, err);
    return undefined;
  }
}

// what holders wait for to redeem at par, the configured wait when it can't be read
async function fetchExitDelay(vault: StableVault): Promise<string | undefined> {
  if (!vault.fetchExitDelay) return vault.exitDelay;
  try {
    return await vault.fetchExitDelay();
  } catch (err) {
    console.error(`Failed to read the ${vault.symbol} exit delay:`, err);
    return vault.exitDelay;
  }
}

async function fetchLlamaPoolOf(vault: StableVault): Promise<LlamaPoolPoint | undefined> {
  if (!vault.pool) return undefined;
  try {
    return await fetchLlamaPool(vault.pool);
  } catch (err) {
    console.error(`Failed to fetch the DefiLlama pool of ${vault.symbol}:`, err);
    return undefined;
  }
}

const toAmount = (value: bigint | null | undefined, decimals: number) =>
  value ? Number(formatUnits(value, decimals)) : 0;

async function fetchStableRates(): Promise<StableRates> {
  const head = toBlockRef(await archiveClient.getBlock());
  const [current, lastBlock, past30d, past60d, past90d, decimals, llamaPools, projectApys, exitDelays, prices, dolaPrice] = await Promise.all([
    takeSnapshot(head),
    getBlock(head.number - BigInt(1)).then(takeSnapshot),
    takePastSnapshot(head, 30),
    takePastSnapshot(head, 60),
    takePastSnapshot(head, 90),
    readDecimals(),
    Promise.all(STABLE_VAULTS.map(fetchLlamaPoolOf)),
    Promise.all(STABLE_VAULTS.map(fetchProjectApy)),
    Promise.all(STABLE_VAULTS.map(fetchExitDelay)),
    fetchCoingeckoPrices([...new Set(STABLE_VAULTS.map(vault => vault.coingeckoId))]),
    readDolaPrice(),
  ]);
  // DOLA at the price of Inverse's feed rather than CoinGecko's
  if (dolaPrice) prices['dola-usd'] = dolaPrice;

  const rates = STABLE_VAULTS.map((vault, i): StakingData => {
    const state = current.states[i];
    const totalAssets = toAmount(state.totalAssets, decimals[i]);
    const price = prices[vault.coingeckoId] || 0;
    const llamaTvl = llamaPools[i]?.tvlUsd;
    // APY the project reports, DefiLlama's when it has none
    const reportedApy = projectApys[i] || llamaPools[i]?.apy || 0;
    return {
      symbol: vault.symbol,
      project: vault.project,
      link: vault.link,
      address: vault.address,
      underlying: vault.underlying,
      underlyingSymbol: vault.underlyingSymbol,
      pool: vault.pool,
      image: vault.image,
      largeImage: vault.largeImage,
      isVault: true,
      decimals: decimals[i],
      // growth of the exchange rate in the last block, the reported APY when it didn't grow or grows unevenly
      apy: vault.useReportedApy
        ? reportedApy || getApy(i, current, lastBlock)
        : getApy(i, current, lastBlock) || reportedApy,
      avg30: getApy(i, current, past30d),
      avg60: getApy(i, current, past60d),
      avg90: getApy(i, current, past90d),
      tvl: vault.getTvl ? vault.getTvl({ totalAssets, price, llamaTvl }) : llamaTvl || totalAssets,
      vaultPrice: vault.pricedToken === 'vault' ? price : price * (state.exchangeRate || 0),
      totalAssets,
      totalAssets30d: toAmount(past30d?.states[i].totalAssets, decimals[i]),
      totalAssets90d: toAmount(past90d?.states[i].totalAssets, decimals[i]),
      lendsDeposits: vault.lendsDeposits,
      exitDelay: exitDelays[i],
    };
  });

  return {
    timestamp: Date.now(),
    rates: rates.sort((a, b) => b.apy - a.apy),
  };
}

let pending: Promise<StableRates> | undefined;

// pages rendered at the same time share a computation
function fetchStableRatesOnce(): Promise<StableRates> {
  pending ??= fetchStableRates().finally(() => {
    pending = undefined;
  });
  return pending;
}

// Rates shared by the pages, computed again at most every 5 minutes, the last ones are kept when that fails,
// the key changes with the fields of the rates so that cached ones without a new field aren't served
export const getStableRates = unstable_cache(fetchStableRatesOnce, ['stable-rates', 'exit-delays'], { revalidate: REVALIDATE_SECS });
