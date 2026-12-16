'use client';

import { useState, useEffect, useCallback, useId, useMemo, useRef, type FormEvent, type ReactNode } from 'react';
import { useAccount } from 'wagmi';
import { getGasPrice, readContracts } from 'wagmi/actions';
import { erc20Abi, formatUnits, isAddress } from 'viem';
import Image from 'next/image';
import {
  ArrowRight,
  BadgeCheck,
  Check,
  ChevronDown,
  CirclePause,
  ExternalLink,
  TrendingUp,
  Wallet as WalletIcon,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { wagmiConfig } from '@/lib/wagmi';
import { type TokenPrices } from '@/lib/fetchTokenPrices';
import { ETH_ADDRESS, type SupportedToken } from '@/lib/tokens';
import { type LeverageData, type LpData, type LpToken, type StakingData } from '@/app/types';
import { commify, formatUsd, smartShortNumber } from '@/lib/utils';
import { gaEvent } from '@/lib/analytics';
import { FEE_BPS } from '@/lib/enso';
import { fetchLeveragePositions, type LeveragePosition } from '@/lib/leverage-positions';
import { atBorrowApy } from '@/lib/leverage-position-math';
import { useFirmBorrowApy } from '@/lib/useFirmBorrowApy';
import {
  fetchTokenBalances,
  getBestStable,
  getRotation,
  IDLE_STABLES,
  resolveWallet,
  ROTATION_GAS,
  SWAP_SLIPPAGE_BPS,
  type Holding,
  type Rotation,
  type SwitchingCost,
} from '@/lib/wallet-scan';
import { ManagePositionModal } from './ManagePositionModal';
import { LpInfoCard, lpTokenToStakingData } from './LpsTable';
import { LpCoinIcons } from './CoinIcons';
import { InfoCard } from './InfoCard';
import { Tooltip } from './Tooltip';
import { getProjectImageSrc } from './ScreenshotView';
import { formatPoints, PointsPill } from './PointsPill';

export interface VaultPosition {
  stakingData: StakingData;
  balance: number;
  usdValue: number;
  estimatedYearlyYield: number;
  tokenAddress: `0x${string}`;
  decimals: number;
  amountWei: bigint;
  // set for LP positions
  lp?: LpData;
  // set for leveraged positions, which are held in a lending market
  leverage?: LeveragePosition;
  // market price to check swap output worth against, when the valuation price can differ from it
  marketPrice?: number;
  // set for a stablecoin held in the wallet, which earns nothing
  idle?: boolean;
}

type LpWithPosition = LpData & { position: LpToken };

// LP positions are only routable by Enso when the project supports its zap (not for staked Convex positions)
const isManageable = (pos: VaultPosition) => !pos.leverage && (!pos.lp || !!pos.lp.zap);

// dust isn't worth a row
const MIN_POSITION_USD = 1;
// the actions on holdings worth less are folded under their own toggle, closed at first
const SMALL_ACTION_USD = 100;

// a month being 365/12 days, a twelfth of the yearly yield
const toMonthly = (yearly: number) => yearly / 12;

// the popup has the room to show amounts in full, the rows keep the shortened ones
const formatFullUsd = (value: number) => `$${commify(value)}`;

const formatLeverage = (leverage: number) => `${leverage.toFixed(2)}x`;
// FiRM lends at a rate its borrower fixed when buying DBR, which the market's current one only approximates
const isFirm = (position: LeveragePosition) => position.market.project === 'FiRM';

const getPositionPoints = (position: LeveragePosition) =>
  position.market.pointsMultiplier ? position.market.pointsMultiplier * position.leverage : 0;
const formatApy = (apy: number) => `${apy.toFixed(2)}%`;

const shortenAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const getSymbol = (stable: StakingData) => stable.zapSymbol || stable.symbol;

// whole dollars, the way an amount reads in a sentence, millions shortened
const formatWholeUsd = (value: number) => value >= 1_000_000 ? formatUsd(value) : `$${commify(value, 0)}`;
// cents only matter for small costs
const formatCost = (value: number) => value >= 1_000 ? formatUsd(value, 1) : `$${value.toFixed(value < 10 ? 2 : 1)}`;
// a small holding's gain is in cents
const formatGain = (value: number) => value < 10 ? `$${value.toFixed(2)}` : formatWholeUsd(value);

function formatBreakEven(days: number) {
  if (days < 1) return 'Breaks even in under a day';
  // dust zapped at a high gas price
  if (days > 365) return 'Breaks even in over a year';
  const wholeDays = Math.ceil(days);
  return `Breaks even in ${wholeDays} day${wholeDays > 1 ? 's' : ''}`;
}

// what a switching cost is made of, shown on hover
// one line per cost of a rotation
const getCostBreakdown = (cost: SwitchingCost) => [
  `Enso fee (${smartShortNumber(FEE_BPS / 100, 2)}%): ${formatCost(cost.fee)}`,
  `Gas: ${cost.gas === undefined ? 'unknown' : formatCost(cost.gas)}`,
  cost.slippage ? `Slippage (${SWAP_SLIPPAGE_BPS / 100}%): ${formatCost(cost.slippage)}` : 'No slippage, a direct deposit',
];

const toHolding = (pos: VaultPosition): Holding => ({
  token: pos.tokenAddress,
  usdValue: pos.usdValue,
  apy: pos.stakingData.apy,
  idle: pos.idle,
});

// A leveraged position is worth its equity, and earns the net APY on it
const toVaultPosition = (position: LeveragePosition): VaultPosition => ({
  stakingData: {
    symbol: position.market.collateral.symbol,
    project: position.market.project,
    apy: position.netApy,
    avg30: 0,
    avg60: 0,
    avg90: 0,
    tvl: position.market.liquidity,
    link: position.market.link,
    image: getProjectImageSrc(position.market.project),
    vaultPrice: 0,
    totalAssets: 0,
    totalAssets30d: 0,
    totalAssets90d: 0,
    decimals: 18,
    zapDecimals: 18,
  },
  balance: position.deposits,
  usdValue: position.equity,
  estimatedYearlyYield: position.equity * position.netApy / 100,
  tokenAddress: position.market.id as `0x${string}`,
  decimals: 18,
  amountWei: BigInt(0),
  leverage: position,
});

// A stablecoin held idle, shown as a position so it can be moved to a stable of the list
const toIdlePosition = (token: SupportedToken, amountWei: bigint, price: number): VaultPosition => {
  const balance = Number(formatUnits(amountWei, token.decimals));
  return {
    stakingData: {
      symbol: token.symbol,
      project: 'Idle',
      apy: 0,
      avg30: 0,
      avg60: 0,
      avg90: 0,
      tvl: 0,
      link: '',
      image: token.logoUri,
      vaultPrice: price,
      totalAssets: 0,
      totalAssets30d: 0,
      totalAssets90d: 0,
      decimals: token.decimals,
      address: token.address,
    },
    balance,
    usdValue: balance * price,
    estimatedYearlyYield: 0,
    tokenAddress: token.address,
    decimals: token.decimals,
    amountWei,
    idle: true,
  };
};

async function fetchLpPositions(account: `0x${string}`, lps: LpWithPosition[]): Promise<VaultPosition[]> {
  if (!lps.length) return [];
  const balances = await readContracts(wagmiConfig, {
    allowFailure: true,
    contracts: lps.map(lp => ({
      address: lp.position.address,
      abi: erc20Abi,
      functionName: 'balanceOf' as const,
      args: [account] as const,
    })),
  });
  return lps.flatMap((lp, i) => {
    const { status, result } = balances[i];
    if (status !== 'success' || !result) return [];
    const { position } = lp;
    const balance = Number(formatUnits(result, position.decimals));
    const usdValue = balance * (position.price || 0);
    return [{
      stakingData: lpTokenToStakingData(lp, position),
      balance,
      usdValue,
      estimatedYearlyYield: usdValue * position.apr / 100,
      tokenAddress: position.address,
      decimals: position.decimals,
      amountWei: result,
      lp,
      // positions are valued from the pools' virtual prices, which ignore coins trading off $1
      marketPrice: lp.zap?.address === position.address ? lp.zap.price : undefined,
    }];
  });
}

// light mode takes darker shades of the theme's amber and green, too pale to read on white
const STAT_TONES = {
  neutral: 'border-border bg-surface/60 text-muted-foreground',
  idle: 'border-accent/40 bg-accent/10 text-amber-700 dark:text-accent',
  gain: 'border-success/40 bg-success/10 text-emerald-700 dark:text-success',
};

// one figure of the wallet's summary, or the mark of an idle holding
function StatChip({ icon: Icon, tone = 'neutral', tooltip, className = '', children }: {
  icon: LucideIcon;
  tone?: keyof typeof STAT_TONES;
  tooltip?: ReactNode;
  // its placement in the parent's layout
  className?: string;
  children: ReactNode;
}) {
  const chip = (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-normal ${STAT_TONES[tone]} ${tooltip ? '' : className}`}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{children}</span>
    </span>
  );
  return tooltip ? <Tooltip className={className} content={tooltip}>{chip}</Tooltip> : chip;
}

// a holding worth moving to the best stable of the list, with what the move costs and when it pays back:
// an idle one is zapped into it, a position rotated to it
function RotationRow({ pos, rotation, canMove, isConnected, onRotate }: {
  pos: VaultPosition;
  rotation: Rotation;
  // only the wallet holding the funds can move them
  canMove: boolean;
  isConnected: boolean;
  onRotate: () => void;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 py-4 border-b border-white/[0.05] last:border-b-0">
      <div className="min-w-0 flex flex-col gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="font-semibold text-foreground">
            {formatWholeUsd(pos.usdValue)} {getSymbol(pos.stakingData)}
          </span>
          {pos.idle ? (
            <StatChip icon={CirclePause} tone="idle">Idle</StatChip>
          ) : (
            <span className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">
              {pos.stakingData.project}
            </span>
          )}
          <span className="inline-flex flex-wrap items-center gap-x-2">
            <span className="font-mono text-amber-600 dark:text-accent">Now {formatApy(pos.stakingData.apy)}</span>
            <ArrowRight className="w-4 h-4 text-muted-foreground" />
            <span className="font-semibold text-success">{getSymbol(rotation.best)} ({rotation.best.project})</span>
          </span>
          <Tooltip content={`Est. APY once ${formatWholeUsd(pos.usdValue)} joins its ${formatUsd(rotation.best.tvl)} TVL, ${formatApy(rotation.best.apy)} before`}>
            <span className="rounded-md border border-success/40 bg-success/10 px-2 py-0.5 font-mono text-success">
              {formatApy(rotation.bestApy)}
            </span>
          </Tooltip>
        </div>
        <div className="text-muted-foreground">
          Extra profit: <span className="font-semibold text-success">+{formatGain(rotation.yearlyGain)}/yr</span>
          {' · '}
          <Tooltip content={getCostBreakdown(rotation.cost).map(line => <span key={line} className="block">{line}</span>)}>
            <span>{pos.idle ? 'Est. zap cost' : 'Est. switching cost'}: {formatCost(rotation.cost.total)}</span>
          </Tooltip>
          {' · '}
          <span className="font-semibold text-foreground">{formatBreakEven(rotation.breakEvenDays)}</span>
        </div>
      </div>
      <button
        onClick={onRotate}
        disabled={!canMove && isConnected}
        title={canMove ? undefined : 'Connect this wallet to move its funds'}
        className="w-full sm:w-auto shrink-0 cursor-pointer rounded-xl bg-[#0E76FD] px-5 py-2.5 text-sm font-bold text-white transition hover:bg-[#0E76FD]/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {pos.idle ? 'Zap in 1-Click' : 'Rotate in 1-Click'}
      </button>
    </div>
  );
}

export function UserPositions({
  data,
  lps,
  leverage,
  tokenPrices,
  refreshKey,
}: {
  data: StakingData[];
  lps: LpData[];
  leverage: LeverageData[];
  tokenPrices: TokenPrices;
  refreshKey?: number;
}) {
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const [firmBorrowApy, setFirmBorrowApy] = useFirmBorrowApy();
  // what the rate input holds while being typed
  const [borrowApyDraft, setBorrowApyDraft] = useState<string>();
  // a wallet looked up by address or ENS name, shown in place of the connected one
  const [scanInput, setScanInput] = useState('');
  const [scanned, setScanned] = useState<{ address: `0x${string}`; label: string }>();
  const [scanError, setScanError] = useState<string>();
  const [isResolving, setIsResolving] = useState(false);
  const [positions, setPositions] = useState<VaultPosition[]>([]);
  // lowercase address of the wallet the positions were read from
  const [positionsOf, setPositionsOf] = useState<string>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [managing, setManaging] = useState<{ position: VaultPosition; destination?: string; amount?: string } | null>(null);
  const [infoPosition, setInfoPosition] = useState<VaultPosition | null>(null);
  // the card of 1-click actions, open at first, and its small holdings, closed at first
  const [actionsOpen, setActionsOpen] = useState(true);
  const [smallActionsOpen, setSmallActionsOpen] = useState(false);
  const actionsId = useId();
  const smallActionsId = useId();
  // network gas price, for what a rotation costs
  const [gasPrice, setGasPrice] = useState<bigint>();
  // the positions of a wallet arriving once another one was asked for are dropped
  const latestRequest = useRef(0);

  const viewedAddress = scanned?.address ?? address;
  // only the wallet holding the funds can move them
  const isOwnWallet = !!address && !!viewedAddress && address.toLowerCase() === viewedAddress.toLowerCase();

  // positions can be moved to any stablecoin or zappable LP
  const destinations = useMemo(() => [
    ...data,
    ...lps.flatMap(lp => lp.zap?.price ? [lpTokenToStakingData(lp, lp.zap)] : []),
  ], [data, lps]);

  const loadPositions = useCallback(async (addr: `0x${string}`) => {
    const request = ++latestRequest.current;
    setIsLoading(true);
    try {
      const lpsWithPosition = lps.filter((lp): lp is LpWithPosition => !!lp.position);
      const listed = data.flatMap(item => {
        const token = (item.zapAddress || item.address) as `0x${string}` | undefined;
        return token ? [{ item, token }] : [];
      });
      // a stablecoin of the list is read as one of its positions
      const listedTokens = new Set(listed.map(({ token }) => token.toLowerCase()));
      const idleTokens = IDLE_STABLES.filter(token => !listedTokens.has(token.address.toLowerCase()));
      // read from the chain, any wallet can be looked up without being connected
      const [balances, lpPositions, leveragePositions] = await Promise.all([
        fetchTokenBalances(addr, [...listed.map(({ token }) => token), ...idleTokens.map(token => token.address)]),
        fetchLpPositions(addr, lpsWithPosition).catch(err => {
          console.error('Failed to fetch LP positions:', err);
          return [];
        }),
        fetchLeveragePositions(addr, leverage).catch(err => {
          console.error('Failed to fetch leveraged positions:', err);
          return [];
        }),
      ]);
      if (request !== latestRequest.current) return;

      const found = listed.flatMap(({ item, token }, i): VaultPosition[] => {
        const amountWei = balances[i];
        if (!amountWei) return [];
        const decimals = item.zapDecimals || item.decimals;
        const balance = Number(formatUnits(amountWei, decimals));
        const usdValue = balance * item.vaultPrice;
        return [{
          stakingData: item,
          balance,
          usdValue,
          estimatedYearlyYield: usdValue * item.apy / 100,
          tokenAddress: token,
          decimals,
          amountWei,
        }];
      });
      const idle = idleTokens.flatMap((token, i) => {
        const amountWei = balances[listed.length + i];
        // a stablecoin without a price is counted at a dollar
        return amountWei ? [toIdlePosition(token, amountWei, tokenPrices[token.address.toLowerCase()] ?? token.price ?? 1)] : [];
      });

      setPositions([...found, ...idle, ...lpPositions, ...leveragePositions.map(toVaultPosition)]
        .filter(position => position.usdValue >= MIN_POSITION_USD)
        .sort((a, b) => b.usdValue - a.usdValue));
      setLoadFailed(false);
    } catch (err) {
      console.error('Failed to fetch positions:', err);
      if (request !== latestRequest.current) return;
      setPositions([]);
      setLoadFailed(true);
    } finally {
      if (request === latestRequest.current) {
        setPositionsOf(addr.toLowerCase());
        setIsLoading(false);
      }
    }
  }, [data, lps, leverage, tokenPrices]);

  useEffect(() => {
    if (viewedAddress) {
      loadPositions(viewedAddress);
      return;
    }
    latestRequest.current++;
    setPositions([]);
    setPositionsOf(undefined);
    setIsLoading(false);
  }, [viewedAddress, loadPositions, refreshKey]);

  // a scanned wallet that gets connected is shown as the user's own
  useEffect(() => {
    if (address && scanned?.address.toLowerCase() === address.toLowerCase()) setScanned(undefined);
  }, [address, scanned]);

  // read again with the positions
  useEffect(() => {
    if (!viewedAddress) return;
    getGasPrice(wagmiConfig).then(setGasPrice).catch(err => console.error('Failed to fetch the gas price:', err));
  }, [viewedAddress, refreshKey]);

  useEffect(() => {
    if (!infoPosition) return;
    const handleEscKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInfoPosition(null);
    };
    window.addEventListener('keydown', handleEscKey);
    return () => window.removeEventListener('keydown', handleEscKey);
  }, [infoPosition]);

  // always recomputed, so dropping the user's rate puts a position back on the market's right away
  const withUserRate = useCallback((position: LeveragePosition) => (
    isFirm(position) ? atBorrowApy(position, firmBorrowApy || position.market.borrowApy) : position
  ), [firmBorrowApy]);

  // while another wallet loads, the previous one's positions aren't shown under its name
  const isLoaded = !!viewedAddress && positionsOf === viewedAddress.toLowerCase();

  const shownPositions = useMemo(() => (isLoaded ? positions : []).map(position => {
    if (!position.leverage) return position;
    const leverage = withUserRate(position.leverage);
    if (leverage === position.leverage) return position;
    return {
      ...position,
      leverage,
      stakingData: { ...position.stakingData, apy: leverage.netApy },
      estimatedYearlyYield: leverage.equity * leverage.netApy / 100,
    };
  }), [positions, isLoaded, withUserRate]);

  const ethPrice = tokenPrices[ETH_ADDRESS];
  const rotationGasUsd = gasPrice && ethPrice
    ? Number(formatUnits(gasPrice * BigInt(ROTATION_GAS), 18)) * ethPrice
    : undefined;

  // holdings to move to the best stable of the list, every idle one included, the ones already in it,
  // and how many were compared to it, LPs and loops being left as they are
  const { rotations, bestHeld, comparedCount } = useMemo(() => {
    const rotations = new Map<string, Rotation>();
    const bestHeld = new Set<string>();
    let comparedCount = 0;
    for (const pos of shownPositions) {
      if (pos.lp || pos.leverage) continue;
      const holding = toHolding(pos);
      const gap = getBestStable(data, holding);
      if (!gap) continue;
      comparedCount++;
      if (gap.gapApy <= 0) {
        if (!pos.idle) bestHeld.add(pos.tokenAddress);
        continue;
      }
      const rotation = getRotation(gap, holding, rotationGasUsd);
      if (rotation) rotations.set(pos.tokenAddress, rotation);
    }
    return { rotations, bestHeld, comparedCount };
  }, [shownPositions, data, rotationGasUsd]);
  const rotatable = shownPositions.filter(pos => rotations.has(pos.tokenAddress));
  const otherPositions = shownPositions.filter(pos => !rotations.has(pos.tokenAddress));
  const largeActions = rotatable.filter(pos => pos.usdValue >= SMALL_ACTION_USD);
  const smallActions = rotatable.filter(pos => pos.usdValue < SMALL_ACTION_USD);
  const smallActionsGain = smallActions.reduce((prev, pos) => prev + rotations.get(pos.tokenAddress)!.yearlyGain, 0);
  // an idle holding is zapped into the best stable, a position rotated to it
  const zapCount = rotatable.filter(pos => pos.idle).length;
  const rotationCount = rotatable.length - zapCount;
  const actionsLabel = [
    zapCount ? `${zapCount} zap${zapCount > 1 ? 's' : ''}` : '',
    rotationCount ? `${rotationCount} rotation${rotationCount > 1 ? 's' : ''}` : '',
  ].filter(Boolean).join(' & ');

  const totalYearlyUsd = shownPositions.reduce((prev, curr) => prev+curr.estimatedYearlyYield, 0);
  const totalIdleUsd = shownPositions.reduce((prev, curr) => prev + (curr.idle ? curr.usdValue : 0), 0);
  const totalGapUsd = Array.from(rotations.values()).reduce((prev, curr) => prev + curr.yearlyGain, 0);
  const totalUsd = shownPositions.reduce((prev, curr) => prev + curr.usdValue, 0);
  // a leveraged position counts its equity, as its yield does
  const avgApy = totalUsd > 0 ? totalYearlyUsd / totalUsd * 100 : 0;
  const idleShare = totalUsd > 0 ? totalIdleUsd / totalUsd * 100 : 0;
  const infoLeverage = infoPosition?.leverage && withUserRate(infoPosition.leverage);
  const infoProject = infoLeverage?.market.project || infoPosition?.lp?.project || '';
  const infoLink = infoLeverage?.market.link || infoPosition?.lp?.link || '';

  const handleScan = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = scanInput.trim();
    if (!input || isResolving) return;
    setScanError(undefined);
    setIsResolving(true);
    try {
      const resolved = await resolveWallet(input);
      if (!resolved) {
        setScanError(input.includes('.') ? `No address found for ${input}` : 'Enter an Ethereum address or an ENS name');
        return;
      }
      const isName = !isAddress(input, { strict: false });
      gaEvent({ action: 'wallet_scan', params: { category: 'positions', label: isName ? 'ens' : 'address', value: 0 } });
      // the connected wallet shows as such
      setScanned(address && resolved.toLowerCase() === address.toLowerCase()
        ? undefined
        : { address: resolved, label: isName ? input.toLowerCase() : shortenAddress(resolved) });
      setScanInput('');
    } catch (err) {
      console.error('Failed to resolve the wallet:', err);
      setScanError(`No address found for ${input}`);
    } finally {
      setIsResolving(false);
    }
  };

  const cancelScan = () => {
    setScanned(undefined);
    setScanError(undefined);
  };

  const handleManage = (pos: VaultPosition, rotation?: Rotation) => {
    setBorrowApyDraft(undefined);
    if (!isManageable(pos)) {
      setInfoPosition(pos);
      return;
    }
    // funds are moved by the wallet holding them
    if (!isOwnWallet) {
      openConnectModal?.();
      return;
    }
    if (!rotation) {
      setManaging({ position: pos });
      return;
    }
    gaEvent({ action: pos.idle ? 'zap_click' : 'rotation_click', params: { category: 'positions', label: `${getSymbol(pos.stakingData)}-${getSymbol(rotation.best)}`, value: 0 } });
    // one click moves the whole holding to the best stable, the amount can still be changed
    setManaging({
      position: pos,
      destination: rotation.best.zapAddress || rotation.best.address,
      amount: formatUnits(pos.amountWei, pos.decimals),
    });
  };

  const summary = !viewedAddress ? (
    <p className="text-xs text-muted-foreground">
      See the idle stablecoins of any wallet and what they could earn, no need to connect.
    </p>
  ) : !isLoaded || isLoading ? (
    // stand-ins for the figures, so the page doesn't jump when they arrive
    <div className="flex flex-wrap gap-2" aria-hidden="true">
      {['w-36', 'w-28', 'w-32'].map(width => (
        <span key={width} className={`h-6 ${width} rounded-full bg-surface animate-pulse`} />
      ))}
    </div>
  ) : loadFailed ? null : shownPositions.length === 0 ? (
    <p className="text-xs text-muted-foreground">
      No stablecoins or positions found in {scanned ? 'this' : 'your'} wallet.
    </p>
  ) : (
    <div className="flex flex-wrap gap-2">
      <StatChip icon={WalletIcon}>
        <b className="font-semibold text-foreground">{formatUsd(totalUsd)}</b>
        {' '}in {shownPositions.length} position{shownPositions.length > 1 ? 's' : ''}
      </StatChip>
      <StatChip icon={TrendingUp} tooltip="Yearly earnings over the total value">
        <b className="font-semibold text-foreground">{formatApy(avgApy)}</b> avg APY
      </StatChip>
      {totalIdleUsd > 0 && (
        <StatChip
          icon={CirclePause}
          tone="idle"
          tooltip={`${idleShare < 1 ? 'Under 1' : Math.round(idleShare)}% of the value sits in stablecoins earning nothing`}
        >
          <b className="font-semibold">{formatUsd(totalIdleUsd)}</b> idle
        </StatChip>
      )}
      {rotatable.length > 0 ? (
        <StatChip icon={Zap} tone="gain" tooltip="Extra yield a year from the 1-click actions below, before their one-off costs">
          <b className="font-semibold">+{formatUsd(totalGapUsd)}/yr</b> with {actionsLabel}
        </StatChip>
      ) : comparedCount > 0 && (
        // a holding further from the best than the APYs' day-to-day moves would have an action
        <StatChip icon={BadgeCheck} tone="gain">At or near the best rates</StatChip>
      )}
    </div>
  );

  const renderRotationRow = (pos: VaultPosition) => (
    <RotationRow
      key={pos.tokenAddress}
      pos={pos}
      rotation={rotations.get(pos.tokenAddress)!}
      canMove={isOwnWallet}
      isConnected={isConnected}
      onRotate={() => handleManage(pos, rotations.get(pos.tokenAddress))}
    />
  );

  return (
    <>
      <div className="w-full">
        {/* the summary spans the title's row and the scan form's, a phone shows it before the form */}
        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 mb-3">
          <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-lg font-semibold text-foreground sm:min-h-[42px]">
            <span>{!viewedAddress ? 'Scan any wallet' : scanned ? `Wallet ${scanned.label}` : 'Your Positions'}</span>
            {isLoaded && !isLoading && totalYearlyUsd > 0 && (
              <b className="text-success">(+{formatUsd(toMonthly(totalYearlyUsd))} monthly)</b>
            )}
            {scanned && (
              <button
                onClick={cancelScan}
                title={address ? 'Back to your wallet' : undefined}
                className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-sm font-medium text-muted-foreground transition cursor-pointer hover:border-foreground/40 hover:text-foreground"
              >
                <X className="w-4 h-4" /> Cancel scan
              </button>
            )}
          </h2>
          {summary && <div className="sm:col-span-2 sm:row-start-2">{summary}</div>}
          <form onSubmit={handleScan} className="flex flex-col gap-1 w-full sm:w-auto sm:items-end sm:col-start-2 sm:row-start-1">
            <div className="flex gap-2 w-full">
              <input
                value={scanInput}
                onChange={event => {
                  setScanInput(event.target.value);
                  setScanError(undefined);
                }}
                placeholder="Scan any wallet: 0x… or ENS"
                aria-label="Wallet address or ENS name to scan"
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 flex-1 sm:w-80 rounded-lg border border-border bg-surface/50 px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-accent focus:outline-none"
              />
              <button
                type="submit"
                disabled={isResolving || !scanInput.trim()}
                className="cta-button text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isResolving ? 'Scanning…' : 'Scan'}
              </button>
            </div>
            {!!scanError && <span role="alert" className="text-xs text-red-400">{scanError}</span>}
          </form>
        </div>
        {!!viewedAddress && (!isLoaded || isLoading ? (
          <div className="text-muted-foreground text-sm">{scanned ? 'Scanning the wallet…' : 'Loading positions…'}</div>
        ) : loadFailed ? (
          <div className="text-muted-foreground text-sm">Couldn&apos;t read this wallet, try again in a moment.</div>
        ) : shownPositions.length > 0 && (
          <div className="flex flex-col gap-2">
            {rotatable.length > 0 && (
              // nothing clipped, a tooltip of the first row opens above the card's header
              <div className="mb-1 bg-container border border-white/[0.05] rounded-xl">
                {/* the whole header opens and closes the card, the title's button stretching over it */}
                <div className="group relative flex items-center gap-3 px-4 py-3">
                  <div className="flex-1 min-w-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                    <h3 className="font-semibold text-foreground">
                      <button
                        type="button"
                        onClick={() => setActionsOpen(open => !open)}
                        aria-expanded={actionsOpen}
                        aria-controls={actionsId}
                        className="cursor-pointer text-left after:absolute after:inset-0"
                      >
                        Actionable 1-Click {zapCount && rotationCount ? 'Zaps & Rotations' : zapCount ? 'Zaps' : 'Rotations'}
                      </button>
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      Includes the {smartShortNumber(FEE_BPS / 100, 2)}% Enso fee, gas and slippage
                    </span>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 shrink-0 text-muted-foreground transition group-hover:text-foreground ${actionsOpen ? 'rotate-180' : ''}`}
                  />
                </div>
                <div id={actionsId} hidden={!actionsOpen} className="border-t border-white/[0.05]">
                  {largeActions.map(renderRotationRow)}
                  {smallActions.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setSmallActionsOpen(open => !open)}
                        aria-expanded={smallActionsOpen}
                        aria-controls={smallActionsId}
                        className="group flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left text-sm text-muted-foreground"
                      >
                        <span className="inline-flex flex-wrap items-center gap-x-2">
                          <ChevronDown
                            className={`w-4 h-4 shrink-0 transition group-hover:text-foreground ${smallActionsOpen ? 'rotate-180' : ''}`}
                          />
                          <span className="font-medium text-foreground">Small positions</span>
                          <span>· {smallActions.length} under ${SMALL_ACTION_USD}</span>
                        </span>
                        <span className="shrink-0 font-semibold text-success">+{formatGain(smallActionsGain)}/yr</span>
                      </button>
                      <div id={smallActionsId} hidden={!smallActionsOpen} className="border-t border-white/[0.05]">
                        {smallActions.map(renderRotationRow)}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
            {otherPositions.map(pos => {
              // funds can only be moved from the wallet holding them, another connected one can't
              const needsOwner = isManageable(pos) && !isOwnWallet;
              return (
                <div
                  key={pos.tokenAddress}
                  className="flex items-center justify-between bg-container border border-white/[0.05] rounded-xl px-4 py-3 gap-4"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {pos.lp || pos.leverage ? (
                      <LpCoinIcons coins={pos.lp?.coins || pos.leverage!.market.collateral.coins} sizeClassName="w-8 h-8" />
                    ) : (
                      <Image
                        src={pos.stakingData.image}
                        alt={pos.stakingData.symbol}
                        width={36}
                        height={36}
                        className="rounded-full shrink-0"
                      />
                    )}
                    <div className="min-w-0">
                      {/* on narrow screens the project goes under long LP names instead of being cut */}
                      <div className="flex flex-wrap items-baseline gap-x-1 font-semibold text-foreground text-sm">
                        <span className="truncate">{pos.stakingData.zapSymbol || pos.stakingData.symbol}</span>
                        {pos.idle ? (
                          <StatChip icon={CirclePause} tone="idle" className="self-center ml-1">Idle</StatChip>
                        ) : (
                          <span className="text-muted-foreground font-normal text-xs">
                            ({pos.stakingData.project})
                          </span>
                        )}
                        {bestHeld.has(pos.tokenAddress) && (
                          <Tooltip
                            className="self-center"
                            content="No stable on the list pays more for this amount, counting how much it would lower the APY of a smaller vault"
                          >
                            {/* a phone's narrow column takes the short wording on one line */}
                            <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success whitespace-nowrap">
                              <Check className="w-3 h-3" />
                              <span className="sm:hidden">Best yield</span>
                              <span className="hidden sm:inline">Best Stable Yield right now</span>
                            </span>
                          </Tooltip>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {pos.leverage
                          ? `${formatUsd(pos.leverage.deposits)} deposits · ${formatUsd(pos.leverage.debt)} debt`
                          : `${pos.balance < 1 ? '<1' : commify(pos.balance)} tokens`}
                      </div>
                      {/* Mobile-only USD row */}
                      <div className="text-xs text-muted-foreground sm:hidden mt-0.5">
                        {formatUsd(pos.usdValue)} · {pos.idle ? '$0/mo' : <span className="text-green-400">+{formatUsd(toMonthly(pos.estimatedYearlyYield))}/mo</span>}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-6 shrink-0 pr-6">
                    {!!pos.leverage && !!getPositionPoints(pos.leverage) && (
                      <div className="text-right hidden sm:block">
                        <div className="flex justify-end">
                          <PointsPill
                            multiplier={getPositionPoints(pos.leverage)}
                            tooltip={`${formatPoints(getPositionPoints(pos.leverage))} Ethena sats on your equity, from ${formatPoints(pos.leverage.market.pointsMultiplier!)} per dollar deposited at ${formatLeverage(pos.leverage.leverage)}`}
                          />
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">Ethena sats</div>
                      </div>
                    )}
                    {pos.leverage && (
                      <div className="text-right hidden sm:block">
                        <div className="text-sm font-semibold text-foreground">{formatLeverage(pos.leverage.leverage)}</div>
                        <div className="text-xs text-muted-foreground">Est. leverage</div>
                      </div>
                    )}
                    <div className="text-right hidden sm:block">
                      <div className="text-sm font-semibold text-foreground">{formatUsd(pos.usdValue)}</div>
                      <div className="text-xs text-muted-foreground">{pos.leverage ? 'Equity' : 'Value'}</div>
                    </div>
                    <div className="text-right hidden sm:block">
                      <div className={`text-sm font-semibold ${pos.idle ? 'text-muted-foreground' : 'text-green-400'}`}>
                        {pos.idle ? '$0' : `+${formatUsd(toMonthly(pos.estimatedYearlyYield))}`}/mo
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {pos.stakingData.apy.toFixed(2)}% {pos.leverage ? 'Net Equity APY' : 'APY'}
                      </div>
                    </div>
                    <button
                      onClick={() => handleManage(pos)}
                      disabled={needsOwner && isConnected}
                      title={needsOwner ? 'Connect this wallet to move its funds' : undefined}
                      className="cta-button text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      Manage
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {managing && address && (
        <ManagePositionModal
          position={managing.position}
          allPositions={shownPositions.filter(isManageable)}
          yieldData={destinations}
          tokenPrices={tokenPrices}
          address={address}
          initialDestination={managing.destination}
          initialAmount={managing.amount}
          onDismiss={() => setManaging(null)}
          onSuccess={() => {
            setManaging(null);
            loadPositions(address);
          }}
        />
      )}

      {infoPosition && (infoPosition.lp || infoLeverage) && (
        <div
          className="fixed inset-0 bg-background/50 backdrop-blur-sm flex items-end sm:items-center justify-center z-50"
          onClick={() => setInfoPosition(null)}
        >
          <div
            className="bg-container p-4 sm:p-6 rounded-t-2xl sm:rounded-xl shadow-xl w-full sm:w-xl sm:max-w-lg max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            {infoLeverage ? (
              <InfoCard
                title={<><span className="font-bold">{infoLeverage.market.collateral.symbol}</span><span>loop on</span></>}
                image={getProjectImageSrc(infoProject)}
                imageAlt={infoProject}
                stats={[
                  { label: 'Deposits', value: formatFullUsd(infoLeverage.deposits) },
                  { label: `${infoLeverage.market.debt.symbol} debt`, value: formatFullUsd(infoLeverage.debt) },
                  { label: 'Equity', value: formatFullUsd(infoLeverage.equity) },
                  { label: 'Est. leverage', value: formatLeverage(infoLeverage.leverage) },
                  { label: `${infoLeverage.market.collateral.symbol} APY`, value: formatApy(infoLeverage.market.collateralApy) },
                  {
                    label: `${infoLeverage.market.debt.symbol} borrow APY`,
                    // a FiRM borrower fixed their own rate when buying DBR, so they set it here
                    value: isFirm(infoLeverage) ? (
                      <span className="inline-flex items-center gap-2">
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          max="100"
                          aria-label={`Your fixed ${infoLeverage.market.debt.symbol} borrow APY`}
                          value={borrowApyDraft ?? infoLeverage.borrowApy.toFixed(2)}
                          onChange={event => {
                            const text = event.target.value;
                            setBorrowApyDraft(text);
                            const rate = Number(text);
                            setFirmBorrowApy(text !== '' && Number.isFinite(rate) && rate > 0 ? rate : undefined);
                          }}
                          className="w-20 rounded border border-border bg-surface/50 px-1.5 py-0.5 text-right font-mono text-foreground focus:border-accent focus:outline-none"
                        />
                        <span>% fixed</span>
                        {!!firmBorrowApy && (
                          <button
                            onClick={() => { setFirmBorrowApy(undefined); setBorrowApyDraft(undefined); }}
                            className="cursor-pointer text-xs text-muted-foreground underline hover:text-foreground"
                          >
                            market rate
                          </button>
                        )}
                      </span>
                    ) : `${formatApy(infoLeverage.borrowApy)}${infoLeverage.market.fixedBorrowRate ? ' fixed' : ''}`,
                  },
                  { label: 'Net equity APY', value: formatApy(infoLeverage.netApy) },
                  ...(getPositionPoints(infoLeverage) ? [{
                    label: 'Ethena sats',
                    value: `${formatPoints(getPositionPoints(infoLeverage))} (${formatPoints(infoLeverage.market.pointsMultiplier!)} per dollar deposited)`,
                  }] : []),
                ]}
                message={isFirm(infoLeverage)
                  ? `Set the fixed rate you locked in with DBR, it is kept for your FiRM positions. Adding to, repaying or closing this position happens on ${infoProject}.`
                  : `Adding to, repaying or closing this position happens on ${infoProject}.`}
              />
            ) : (
              <LpInfoCard
                lp={infoPosition.lp!}
                message={`Managing ${infoProject} positions isn't available here, withdraw or claim your rewards on ${infoProject}.`}
              />
            )}
            <div className="flex gap-4 justify-end pt-3">
              <button
                onClick={() => setInfoPosition(null)}
                className="cursor-pointer px-3 sm:px-4 py-2 text-sm sm:text-base text-muted-foreground hover:text-foreground transition"
              >
                Cancel
              </button>
              <a
                href={infoLink}
                target="_blank"
                rel="noopener noreferrer"
                className="cta-button inline-flex items-center gap-1.5 px-3 sm:px-4 py-2 text-sm sm:text-base text-foreground"
              >
                View on {infoProject} <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        </div>
      )}

    </>
  );
}
