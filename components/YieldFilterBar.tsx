'use client';
import { type ReactNode } from 'react';
import { Check } from 'lucide-react';
import {
  MIN_LEVERAGE_LIQUIDITY_USD,
  MIN_LISTED_PT_LIQUIDITY_USD,
  MIN_PT_LIQUIDITY_USD,
  type YieldFilters,
} from '@/lib/yield-filters';
import { Tooltip } from './Tooltip';

// e.g. $100k or $1M
const formatFloor = (usd: number) => usd >= 1e6 ? `$${usd / 1e6}M` : `$${usd / 1e3}k`;

interface FilterOption {
  label: ReactNode;
  tooltip: string;
  disabled?: boolean;
}

function getOptions(usTreasuryYield: number): Record<keyof YieldFilters, FilterOption> {
  const tbillRate = `${usTreasuryYield.toFixed(2)}%`;
  return {
    noRehypothecation: {
      label: 'No rehypothecation',
      tooltip: 'Hides the yields where deposits are lent out to borrowers, directly or through other protocols',
    },
    instantExitOnly: {
      label: 'Instant exit only',
      tooltip: 'Hides the yields that make you wait to get your funds back at par: a cooldown or a withdrawal queue',
    },
    beatTbills: {
      label: <>Beat T-bills{usTreasuryYield > 0 && <span className="text-muted-foreground">{tbillRate}</span>}</>,
      tooltip: usTreasuryYield > 0
        ? `Hides the yields at or below the 1-month US Treasury bill rate, ${tbillRate}`
        : 'The US Treasury bill rate is unavailable right now',
      disabled: !usTreasuryYield,
    },
    minPtLiquidity: {
      label: <>Min liquidity<span className="text-muted-foreground">{formatFloor(MIN_PT_LIQUIDITY_USD)}</span></>,
      tooltip: `Hides the PTs whose Pendle market holds under ${formatFloor(MIN_PT_LIQUIDITY_USD)}, where buying or selling moves the price more. Off, the PTs down to ${formatFloor(MIN_LISTED_PT_LIQUIDITY_USD)} are listed`,
    },
    minLeverageLiquidity: {
      label: <>Min liquidity<span className="text-muted-foreground">{formatFloor(MIN_LEVERAGE_LIQUIDITY_USD)}</span></>,
      tooltip: `Hides the markets with under ${formatFloor(MIN_LEVERAGE_LIQUIDITY_USD)} left to borrow, too little to open a loop`,
    },
  };
}

// The filters a yield table shows, and how many of its rows they hide
export function YieldFilterBar({ keys, filters, onToggle, usTreasuryYield, hiddenCount, children }: {
  // none for a table without filters
  keys: (keyof YieldFilters)[];
  filters: YieldFilters;
  onToggle: (key: keyof YieldFilters) => void;
  // 1-month US Treasury bill rate in %, 0 when unavailable
  usTreasuryYield: number;
  // rows of the table the filters hide
  hiddenCount: number;
  // other controls of the table, shown before the filters
  children?: ReactNode;
}) {
  const options = getOptions(usTreasuryYield);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      {keys.length > 0 && <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2">
        {keys.map(key => {
          const option = options[key];
          const isOn = filters[key];
          return (
            <Tooltip key={key} content={option.tooltip}>
              <button
                type="button"
                aria-pressed={isOn}
                disabled={option.disabled}
                onClick={() => onToggle(key)}
                className={`inline-flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${isOn ? 'border-accent/50 bg-accent/10 text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
              >
                <span
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${isOn ? 'border-accent bg-accent text-black' : 'border-muted-foreground/60'}`}
                >
                  {isOn && <Check className="h-3 w-3" strokeWidth={3} />}
                </span>
                <span className="inline-flex gap-1.5">{option.label}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>}
      {hiddenCount > 0 && (
        <span className="ml-auto text-xs sm:text-sm text-muted-foreground">
          {hiddenCount} hidden by the filter{keys.length > 1 ? 's' : ''}
        </span>
      )}
    </div>
  );
}
