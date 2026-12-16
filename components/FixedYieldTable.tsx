'use client';

import { ReactNode, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { ExternalLink } from 'lucide-react';
import { FixedYieldData } from '@/app/types';
import { gaEvent } from '@/lib/analytics';
import { formatDate, smartShortNumber } from '@/lib/utils';
import { getProjectImageSrc } from './ScreenshotView';
import { InfoCard } from './InfoCard';
import { EARNED_TONE, Pill, TokenCell } from './LeverageTable';
import { type PtScope } from './PtScopeToggle';

const CELL_CLASS = 'min-w-[80px] p-2 text-primary-foreground text-sm sm:text-base font-bold whitespace-nowrap';
const ONE_DAY_MS = 86_400_000;

const formatPercent = (value: number | undefined) => value ? `${value.toFixed(2)}%` : '-';

const formatDays = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;

// what a PT redeems for at maturity, e.g. 1 USDe worth of sUSDe, unknown when Pendle doesn't name its accounting asset
function getRedemption(pt: FixedYieldData) {
  if (!pt.accountingSymbol) return undefined;
  return pt.accountingSymbol === pt.underlyingSymbol
    ? `1 ${pt.underlyingSymbol}`
    : `1 ${pt.accountingSymbol} worth of ${pt.underlyingSymbol}`;
}

const FOOTNOTES: Record<PtScope, string> = {
  stables: "Pendle PTs on the stablecoins of the Stables list and on the ones they're built on, e.g. USDe for sUSDe: bought at a discount, a PT is worth its stablecoin at maturity, which makes its fixed yield.",
  all: "Pendle PTs of every stablecoin market Pendle lists on Ethereum: bought at a discount, a PT is worth its stablecoin at maturity, which makes its fixed yield. Off the Stables list, a stablecoin isn't reviewed.",
};

interface Column {
  key: string;
  label: string;
  // shown when hovering the column header
  title?: string;
  value: (pt: FixedYieldData) => number | string;
  render: (pt: FixedYieldData, daysLeft: number) => ReactNode;
}

const COLUMNS: Column[] = [
  {
    key: 'pt',
    label: 'PT',
    title: 'Pendle principal token, bought at a discount and worth its stablecoin at maturity',
    value: pt => pt.name.toLowerCase(),
    render: pt => (
      <TokenCell coins={[{ address: pt.address, symbol: pt.name, image: pt.image }]} symbol={pt.name} pills={null} />
    ),
  },
  {
    key: 'project',
    label: 'Project',
    title: 'Issuer of the stablecoin the PT is on',
    value: pt => pt.projectLabel,
    render: pt => (
      <TokenCell
        coins={[{ address: pt.project, symbol: pt.projectLabel, image: getProjectImageSrc(pt.project) }]}
        symbol={pt.projectLabel}
        pills={null}
      />
    ),
  },
  {
    key: 'fixedApy',
    label: 'Fixed APY',
    title: 'Yield locked in until maturity when buying the PT now',
    value: pt => pt.fixedApy,
    render: pt => <span className="text-success">{formatPercent(pt.fixedApy)}</span>,
  },
  {
    key: 'maturity',
    label: 'Maturity',
    title: 'Date the PT is worth its stablecoin, the fixed APY runs until then',
    value: pt => pt.maturity,
    render: (pt, daysLeft) => (
      <div className="flex flex-col items-start gap-1">
        <span>{formatDate(pt.maturity)}</span>
        <Pill tone={EARNED_TONE}>{formatDays(daysLeft)}</Pill>
      </div>
    ),
  },
  {
    key: 'liquidity',
    label: 'Liquidity',
    title: 'Held in the Pendle market, what can be bought without moving the price much',
    value: pt => pt.liquidity,
    render: pt => smartShortNumber(pt.liquidity, 1, true, true),
  },
];

export function FixedYieldTable({ pts, now, scope }: {
  pts: FixedYieldData[];
  // time of the page render, the days left are counted from it so the browser renders the same
  now: number;
  // the markets the PTs come from
  scope: PtScope;
}) {
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' }>({ key: 'fixedApy', direction: 'desc' });
  const [selectedPt, setSelectedPt] = useState<FixedYieldData>();

  useEffect(() => {
    if (!selectedPt) return;
    const handleEscKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedPt(undefined);
    };
    window.addEventListener('keydown', handleEscKey);
    return () => window.removeEventListener('keydown', handleEscKey);
  }, [selectedPt]);

  const getDaysLeft = (pt: FixedYieldData) => Math.max(Math.ceil((pt.maturity - now) / ONE_DAY_MS), 0);

  const getValue = COLUMNS.find(column => column.key === sortConfig.key)?.value || (() => 0);
  const sortedPts = [...pts].sort((a, b) => {
    const aValue = getValue(a);
    const bValue = getValue(b);
    if (aValue < bValue) return sortConfig.direction === 'asc' ? -1 : 1;
    if (aValue > bValue) return sortConfig.direction === 'asc' ? 1 : -1;
    return 0;
  });

  const handleSort = (key: string) => {
    setSortConfig(prev => ({
      key,
      direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc',
    }));
  };

  const handleBuy = (pt: FixedYieldData) => {
    gaEvent({ action: 'fixed_yield_pt_click', params: { category: 'fixed_yield', label: pt.symbol, value: 0 } });
    setSelectedPt(pt);
  };

  const closeModal = () => setSelectedPt(undefined);

  return (
    <div className="w-full">
      <motion.div
        className="bg-container backdrop-blur-lg rounded-2xl p-2 sm:p-4 shadow-xl"
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
      >
        <div className="overflow-x-auto lg:overflow-x-visible">
          <table className="w-full text-left text-foreground min-w-[680px]">
            <thead>
              <tr className="text-muted-foreground">
                {COLUMNS.map(column => (
                  <th
                    key={column.key}
                    title={column.title}
                    className="min-w-[80px] align-bottom p-2 text-sm sm:text-base cursor-pointer hover:text-primary transition"
                    onClick={() => handleSort(column.key)}
                  >
                    {column.label} {sortConfig.key === column.key && (sortConfig.direction === 'asc' ? '▲' : '▼')}
                  </th>
                ))}
                <th className="p-2" />
              </tr>
            </thead>
            <tbody>
              {sortedPts.map(pt => (
                <tr
                  key={pt.id}
                  className="table-border hover:bg-muted/50 transition cursor-pointer sm:cursor-default"
                  onClick={() => {
                    if (window.innerWidth < 640) handleBuy(pt);
                  }}
                >
                  {COLUMNS.map(column => (
                    <td key={column.key} className={CELL_CLASS}>{column.render(pt, getDaysLeft(pt))}</td>
                  ))}
                  <td className={CELL_CLASS}>
                    <button
                      className="cta-button px-3 py-2 text-sm sm:text-base"
                      onClick={e => {
                        e.stopPropagation();
                        handleBuy(pt);
                      }}
                    >
                      Buy
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-muted-foreground text-xs sm:text-sm mt-2">{FOOTNOTES[scope]}</p>
      </motion.div>

      {selectedPt && (
        <div
          className="fixed inset-0 bg-background/50 backdrop-blur-sm flex items-end sm:items-center justify-center z-50"
          onClick={closeModal}
        >
          <div
            className="bg-container p-4 sm:p-6 rounded-t-2xl sm:rounded-xl shadow-xl w-full sm:w-xl sm:max-w-lg max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <InfoCard
              title={<><span>Buy</span><span className="font-bold">{selectedPt.name}</span><span>on</span></>}
              image={getProjectImageSrc('Pendle')}
              imageAlt="Pendle"
              stats={[
                { label: 'Fixed APY', value: formatPercent(selectedPt.fixedApy) },
                { label: 'Maturity', value: `${formatDate(selectedPt.maturity)}, in ${formatDays(getDaysLeft(selectedPt))}` },
                ...(selectedPt.variableApy === undefined
                  ? []
                  : [{ label: `${selectedPt.underlyingSymbol} 30d APY`, value: formatPercent(selectedPt.variableApy) }]),
                { label: 'PT price', value: `$${selectedPt.price.toFixed(4)}` },
                { label: 'Liquidity', value: smartShortNumber(selectedPt.liquidity, 1, true, true) },
              ]}
              message={`${selectedPt.name} ${getRedemption(selectedPt) ? `redeems for ${getRedemption(selectedPt)}` : 'matures'} on ${formatDate(selectedPt.maturity)}, holding it until then earns the fixed APY. It can be sold on Pendle before that, at the market price.`}
            />

            <div className="flex gap-4 justify-end pt-3">
              <button
                onClick={closeModal}
                className="cursor-pointer px-3 sm:px-4 py-2 text-sm sm:text-base text-muted-foreground hover:text-foreground transition"
              >
                Cancel
              </button>
              <a
                href={selectedPt.link}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => gaEvent({ action: 'fixed_yield_visit_pendle_click', params: { category: 'fixed_yield', label: selectedPt.symbol, value: 0 } })}
                className="cta-button inline-flex items-center gap-1.5 px-3 sm:px-4 py-2 text-sm sm:text-base text-foreground"
              >
                Buy on Pendle <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
