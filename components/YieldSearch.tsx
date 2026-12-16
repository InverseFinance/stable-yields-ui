'use client';
import { useRef } from 'react';
import { Search, X } from 'lucide-react';

// The search box of the yield tables, its text kept when switching tabs
export function YieldSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="relative w-full sm:w-64">
      <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') onChange('');
        }}
        placeholder="Search a token or protocol"
        aria-label="Search the yields by token or protocol"
        spellCheck={false}
        autoComplete="off"
        className="w-full appearance-none rounded-full border border-border bg-surface/50 py-1.5 pl-9 pr-8 text-sm text-foreground placeholder:text-muted-foreground focus:border-accent focus:outline-none [&::-webkit-search-cancel-button]:appearance-none"
      />
      {value && (
        <button
          type="button"
          aria-label="Clear the search"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          className="absolute right-2 top-1/2 flex -translate-y-1/2 cursor-pointer items-center justify-center rounded-full p-1 text-muted-foreground transition hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
