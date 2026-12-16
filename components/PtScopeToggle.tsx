'use client';
import { Tooltip } from './Tooltip';

// The PTs the Fixed Yield tab lists: those on the Stables list's stablecoins and on the ones they're built on,
// or those of all Pendle's stablecoin markets
export type PtScope = 'stables' | 'all';

const OPTIONS: { key: PtScope; label: string; tooltip: string }[] = [
  {
    key: 'stables',
    label: 'Stables list',
    tooltip: "PTs on the Stables tab's stablecoins and on the ones they're built on, e.g. USDe for sUSDe",
  },
  {
    key: 'all',
    label: 'All stable Pendle markets',
    tooltip: "PTs of every stablecoin market Pendle lists on Ethereum, including stablecoins the Stables list doesn't review",
  },
];

export function PtScopeToggle({ scope, onChange }: { scope: PtScope; onChange: (scope: PtScope) => void }) {
  return (
    <div role="group" aria-label="Fixed yield markets" className="flex w-fit items-center gap-0.5 rounded-full border border-border p-0.5">
      {OPTIONS.map(option => {
        const isOn = option.key === scope;
        return (
          <Tooltip key={option.key} content={option.tooltip}>
            <button
              type="button"
              aria-pressed={isOn}
              onClick={() => {
                if (!isOn) onChange(option.key);
              }}
              className={`cursor-pointer rounded-full border px-3 py-1 text-sm transition ${isOn ? 'border-accent/50 bg-accent/10 text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
            >
              {option.label}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}
