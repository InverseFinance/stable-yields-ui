import { erc20Abi, getAddress, isAddress } from 'viem';
import { normalize } from 'viem/ens';
import { getEnsAddress, readContracts } from 'wagmi/actions';
import { type StakingData } from '@/app/types';
import { FEE_BPS } from '@/lib/enso';
import { DOLA_TOKEN, SUPPORTED_TOKENS, type SupportedToken } from '@/lib/tokens';
import { wagmiConfig } from '@/lib/wagmi';

// Reads any wallet, connected or not: its stablecoins earning nothing,
// and the holdings worth moving to the best stable of the list

// a smaller gap is within the APYs' day-to-day moves
export const MIN_YIELD_GAP_APY = 0.5;
// a rotation taking longer to pay back its costs isn't worth suggesting
export const MAX_BREAK_EVEN_DAYS = 90;
// nor one earning less a year, dust isn't worth signing transactions for
export const MIN_YEARLY_GAIN_USD = 10;
// gas units of a rotation: the token approval and Enso's route, which redeems, swaps and deposits
export const ROTATION_GAS = 450_000;
// price impact of the stablecoin swap a route makes, unless it only deposits a vault's own underlying
export const SWAP_SLIPPAGE_BPS = 5;

// stablecoins earning nothing while held
export const IDLE_STABLES: SupportedToken[] = [{ ...DOLA_TOKEN, usd: 0 }, ...SUPPORTED_TOKENS]
  .filter(token => token.isIdleStable);

// the address typed or pasted, or the one an ENS name points to
export async function resolveWallet(input: string): Promise<`0x${string}` | undefined> {
  const text = input.trim();
  // addresses are pasted in any case, a wrong checksum included
  if (isAddress(text, { strict: false })) return getAddress(text);
  // an ENS name has a dot, e.g. name.eth
  if (!text.includes('.')) return undefined;
  const address = await getEnsAddress(wagmiConfig, { chainId: 1, name: normalize(text) });
  return address ?? undefined;
}

// balances of the tokens in the wallet, undefined for the ones that couldn't be read
export async function fetchTokenBalances(account: `0x${string}`, tokens: `0x${string}`[]): Promise<(bigint | undefined)[]> {
  if (!tokens.length) return [];
  const results = await readContracts(wagmiConfig, {
    allowFailure: true,
    contracts: tokens.map(token => ({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf' as const,
      args: [account] as const,
    })),
  });
  // none read is the RPC failing, not an empty wallet
  const failure = results.every(({ status }) => status === 'failure') ? results[0].error : undefined;
  if (failure) throw failure;
  return results.map(({ status, result }) => status === 'success' ? result : undefined);
}

// what a deposit would earn in a stable of the list, which shares its yield with the stable's other holders
export const getApyAfterDeposit = (stable: StakingData, depositUsd: number) =>
  stable.tvl > 0 ? stable.apy * stable.tvl / (stable.tvl + depositUsd) : stable.apy;

export interface Holding {
  token: string;
  usdValue: number;
  // in %
  apy: number;
  // a stablecoin earning nothing
  idle?: boolean;
}

export interface YieldGap {
  // the stable of the list the holding would earn the most in
  best: StakingData;
  // what it would earn there once deposited
  bestApy: number;
  // in percentage points, 0 or less when the holding already earns the most
  gapApy: number;
  yearlyGain: number;
}

// what a rotation would cost, in USD
export interface SwitchingCost {
  fee: number;
  // the approval and the route, undefined while the gas or ETH price is unknown
  gas?: number;
  slippage: number;
  total: number;
}

export interface Rotation extends YieldGap {
  cost: SwitchingCost;
  // days of extra yield paying the costs back
  breakEvenDays: number;
}

// the stable of the list a holding would earn the most in, undefined when there is no other
export function getBestStable(stables: StakingData[], holding: Holding): YieldGap | undefined {
  const heldToken = holding.token.toLowerCase();
  let best: StakingData | undefined;
  let bestApy = -Infinity;
  for (const stable of stables) {
    const token = (stable.zapAddress || stable.address)?.toLowerCase();
    if (!token || token === heldToken) continue;
    const apy = getApyAfterDeposit(stable, holding.usdValue);
    if (apy > bestApy) {
      best = stable;
      bestApy = apy;
    }
  }
  if (!best) return undefined;
  const gapApy = bestApy - holding.apy;
  return { best, bestApy, gapApy, yearlyGain: holding.usdValue * gapApy / 100 };
}

export function getSwitchingCost(holding: Holding, destination: StakingData, gasUsd?: number): SwitchingCost {
  const fee = holding.usdValue * FEE_BPS / 10_000;
  // an idle stablecoin goes into a vault of its own at the vault's price, any other route swaps
  const isDeposit = !!holding.idle && destination.underlying?.toLowerCase() === holding.token.toLowerCase();
  const slippage = isDeposit ? 0 : holding.usdValue * SWAP_SLIPPAGE_BPS / 10_000;
  return { fee, gas: gasUsd, slippage, total: fee + (gasUsd ?? 0) + slippage };
}

// moving a holding to the best stable, when the gap is wide enough and pays the costs back soon enough
export function getRotation(gap: YieldGap, holding: Holding, gasUsd?: number): Rotation | undefined {
  if (gap.gapApy < MIN_YIELD_GAP_APY || gap.yearlyGain < MIN_YEARLY_GAIN_USD) return undefined;
  const cost = getSwitchingCost(holding, gap.best, gasUsd);
  const breakEvenDays = cost.total / (gap.yearlyGain / 365);
  return breakEvenDays <= MAX_BREAK_EVEN_DAYS ? { ...gap, cost, breakEvenDays } : undefined;
}
