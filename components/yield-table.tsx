'use client';
import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { ChartData, FixedYieldData, LeverageData, LpData, StakingData } from "@/app/types";
import FuturisticTable from "./ui/futuristic-table";
import FuturisticChart from "./ui/futuristic-chart";
import { TokenPrices } from "@/lib/fetchTokenPrices";
import { LanguageProvider } from "@/lib/useLanguage";
import { gaEvent } from "@/lib/analytics";
import { UserPositions } from "./UserPositions";
import { LpsTable } from "./LpsTable";
import { LeverageTable } from "./LeverageTable";
import { FixedYieldTable } from "./FixedYieldTable";
import { YieldFilterBar } from "./YieldFilterBar";
import { YieldSearch } from "./YieldSearch";
import { PtScopeToggle, type PtScope } from "./PtScopeToggle";
import {
    DEFAULT_YIELD_FILTERS,
    hasPtLiquidity,
    hasRoomToBorrow,
    passesStableFilters,
    type YieldFilters,
} from "@/lib/yield-filters";
import {
    getLeverageSearchTexts,
    getLpSearchTexts,
    getPtSearchTexts,
    getStableSearchTexts,
    matchesSearch,
    toSearchTerms,
} from "@/lib/yield-search";

const COLUMNS = [
    {
        key: 'symbol',
        label: 'Stablecoin',
    },
    {
        key: 'project',
        label: 'Project',
    },
    {
        key: 'apy',
        label: 'APY',
    },
    {
        key: 'avg30',
        label: '30d Avg.',
    },
    // {
    //     key: 'avg60',
    //     label: '60d Avg.',
    // },
    {
        key: 'avg90',
        label: '90d Avg.',
    },
    {
        key: 'tvl',
        label: 'TVL',
        type: 'usd',
    },
    // {
    //     key: 'tvlGrowth90',
    //     label: '90d TVL Growth',
    // },
    {
        key: 'link',
        label: '',
        isCta: true,
        ctaText: 'Supply',
    }
    // {
    //     key: 'type',
    //     label: 'Type',
    //     className: 'w-[200px]'
    // },
]

const TABS = [
    { key: 'stables', label: 'Stables', path: '/' },
    { key: 'fixed-yield', label: 'Fixed Yield', path: '/fixed-yield' },
    { key: 'stable-pairs', label: 'Stable Pairs', path: '/pairs' },
    { key: 'leverage', label: 'Leverage', path: '/leverage' },
] as const;

export type TabKey = typeof TABS[number]['key'];

const pathOfTab = (tab: TabKey) => TABS.find(t => t.key === tab)!.path;

// the filters each tab shows
const TAB_FILTERS: Record<TabKey, (keyof YieldFilters)[]> = {
    'stables': ['noRehypothecation', 'instantExitOnly', 'beatTbills'],
    'fixed-yield': ['minPtLiquidity'],
    'stable-pairs': [],
    'leverage': ['minLeverageLiquidity'],
};

// what a tab's rows are called in its empty states
const TAB_NOUNS: Record<TabKey, string> = {
    'stables': 'stables',
    'fixed-yield': 'fixed yields',
    'stable-pairs': 'stable pairs',
    'leverage': 'leverage opportunities',
};

// the pages a tab owns, the other ones showing the same tables keep their own url
const isTabPath = (pathname: string) => TABS.some(tab => tab.path === (pathname.replace(/(.)\/$/, '$1') || '/'));

// stable default, the positions reload when the LPs change
const NO_LPS: LpData[] = [];
const NO_LEVERAGE: LeverageData[] = [];
const NO_FIXED_YIELDS: FixedYieldData[] = [];

const TabEmptyState = ({ text }: { text: string }) => (
    <div className="bg-container rounded-2xl p-10 sm:p-16 text-center text-muted-foreground text-sm sm:text-base">
        {text}
    </div>
);

export const YieldTable = ({
    data,
    chartData,
    lps = NO_LPS,
    leverage = NO_LEVERAGE,
    fixedYields = NO_FIXED_YIELDS,
    timestamp,
    renderedAt,
    usTreasuryYield,
    tokenPrices,
    initialTab = 'stables',
}: {
    data: StakingData[];
    chartData: ChartData[];
    lps?: LpData[];
    leverage?: LeverageData[];
    fixedYields?: FixedYieldData[];
    timestamp: number;
    // when the page was rendered, what the PTs' days left are counted from
    renderedAt: number;
    usTreasuryYield: number;
    tokenPrices: TokenPrices
    // tab the page it is rendered on points to
    initialTab?: TabKey;
}) => {
    const [positionsRefreshKey, setPositionsRefreshKey] = useState(0);
    const [activeTab, setActiveTab] = useState<TabKey>(initialTab);
    const [filters, setFilters] = useState<YieldFilters>(DEFAULT_YIELD_FILTERS);
    const [ptScope, setPtScope] = useState<PtScope>('stables');
    const scopedFixedYields = useMemo(
        () => ptScope === 'all' ? fixedYields : fixedYields.filter(pt => pt.curated),
        [fixedYields, ptScope],
    );

    const [query, setQuery] = useState('');
    const searchTerms = useMemo(() => toSearchTerms(query), [query]);

    // the opportunities of each tab the search finds
    const found = useMemo(() => ({
        'stables': data.filter(stable => matchesSearch(getStableSearchTexts(stable), searchTerms)),
        'fixed-yield': scopedFixedYields.filter(pt => matchesSearch(getPtSearchTexts(pt), searchTerms)),
        'stable-pairs': lps.filter(lp => matchesSearch(getLpSearchTexts(lp), searchTerms)),
        'leverage': leverage.filter(market => matchesSearch(getLeverageSearchTexts(market), searchTerms)),
    } satisfies Record<TabKey, unknown[]>), [data, scopedFixedYields, lps, leverage, searchTerms]);

    // the ones the tab's filters let through, the positions still cover the hidden ones
    const shown = useMemo(() => ({
        'stables': found['stables'].filter(stable => passesStableFilters(stable, filters, usTreasuryYield)),
        'fixed-yield': filters.minPtLiquidity ? found['fixed-yield'].filter(hasPtLiquidity) : found['fixed-yield'],
        'stable-pairs': found['stable-pairs'],
        'leverage': filters.minLeverageLiquidity ? found['leverage'].filter(hasRoomToBorrow) : found['leverage'],
    } satisfies Record<TabKey, unknown[]>), [found, filters, usTreasuryYield]);

    // why a tab that has opportunities shows none: the search finds none of them, or the filters hide all it finds
    const getEmptyText = (tab: TabKey) => {
        const noun = TAB_NOUNS[tab];
        if (found[tab].length > 0) return `No ${noun} match the filter${TAB_FILTERS[tab].length > 1 ? 's' : ''}`;
        const searched = `“${query.trim()}”`;
        // the search may find PTs the Stables list doesn't have
        if (tab === 'fixed-yield' && ptScope === 'stables' && fixedYields.some(pt => matchesSearch(getPtSearchTexts(pt), searchTerms))) {
            return `No fixed yields on the Stables list match ${searched}, some of All stable Pendle markets do`;
        }
        return `No ${noun} match ${searched}`;
    };

    const handleFilterToggle = (key: keyof YieldFilters) => {
        const isOn = !filters[key];
        gaEvent({ action: 'yields_filter_toggle', params: { category: 'yields', label: `${key}_${isOn ? 'on' : 'off'}`, value: 0 } });
        setFilters(prev => ({ ...prev, [key]: isOn }));
    };

    const handleSearchChange = (value: string) => {
        // counts the searches, not what is searched, which could be anything pasted
        if (!query.trim() && value.trim()) {
            gaEvent({ action: 'yields_search', params: { category: 'yields', label: activeTab, value: 0 } });
        }
        setQuery(value);
    };

    const handlePtScopeChange = (scope: PtScope) => {
        gaEvent({ action: 'fixed_yield_scope_switch', params: { category: 'fixed_yield', label: scope, value: 0 } });
        setPtScope(scope);
    };

    const handleTabChange = (tab: TabKey) => {
        gaEvent({ action: 'yields_tab_switch', params: { category: 'yields', label: tab, value: 0 } });
        setActiveTab(tab);
        // the url follows the tab so it can be shared, replaced rather than navigated to keep the loaded data
        if (isTabPath(window.location.pathname)) {
            window.history.replaceState(null, '', `${pathOfTab(tab)}${window.location.search}${window.location.hash}`);
        }
    };

    return (
        <LanguageProvider>
            <div className="flex flex-col gap-8 w-full px-3 sm:px-0">
                <UserPositions data={data} lps={lps} leverage={leverage} tokenPrices={tokenPrices} refreshKey={positionsRefreshKey} />
                <div className="flex flex-col gap-4">
                    <div role="tablist" aria-label="Yield categories" className="flex gap-1 border-b border-border">
                        {TABS.map(tab => {
                            const isActive = tab.key === activeTab;
                            return (
                                <button
                                    key={tab.key}
                                    id={`yields-tab-${tab.key}`}
                                    role="tab"
                                    aria-selected={isActive}
                                    aria-controls={`yields-panel-${tab.key}`}
                                    onClick={() => handleTabChange(tab.key)}
                                    className={`relative cursor-pointer px-4 py-2.5 text-base sm:text-lg font-semibold transition-colors ${isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                                >
                                    {tab.label}
                                    {isActive && (
                                        <motion.span layoutId="yields-tab-underline" className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />
                                    )}
                                </button>
                            );
                        })}
                    </div>
                    {/* the search is common to the tabs, the filters and the PT scope are the active tab's */}
                    <YieldFilterBar
                        keys={TAB_FILTERS[activeTab]}
                        filters={filters}
                        onToggle={handleFilterToggle}
                        usTreasuryYield={usTreasuryYield}
                        hiddenCount={found[activeTab].length - shown[activeTab].length}
                    >
                        <YieldSearch value={query} onChange={handleSearchChange} />
                        {activeTab === 'fixed-yield' && fixedYields.length > 0 && (
                            <PtScopeToggle scope={ptScope} onChange={handlePtScopeChange} />
                        )}
                    </YieldFilterBar>
                    {/* panels stay mounted to keep their state when switching tabs */}
                    <div id="yields-panel-stables" role="tabpanel" aria-labelledby="yields-tab-stables" hidden={activeTab !== 'stables'}>
                        <div className="flex flex-col gap-8">
                            {data.length > 0 && shown['stables'].length === 0 ? (
                                <TabEmptyState text={getEmptyText('stables')} />
                            ) : (
                                <FuturisticTable
                                    tokenPrices={tokenPrices}
                                    usTreasuryYield={usTreasuryYield}
                                    scrollableBody={false}
                                    data={shown['stables'].map(d => ({ ...d, tokens: (d.tokens ? d.tokens : [d]), type: d.isVault ? 'Tokenized Vault' : 'Lending' }))}
                                    columns={COLUMNS}
                                    timestamp={timestamp}
                                    onDepositSuccess={() => setPositionsRefreshKey(k => k + 1)}
                                />
                            )}
                            <FuturisticChart data={chartData} />
                        </div>
                    </div>
                    <div id="yields-panel-fixed-yield" role="tabpanel" aria-labelledby="yields-tab-fixed-yield" hidden={activeTab !== 'fixed-yield'}>
                        {fixedYields.length === 0
                            ? <TabEmptyState text="No fixed yields available right now" />
                            : scopedFixedYields.length === 0
                                ? <TabEmptyState text="No fixed yields on the Stables list right now" />
                                : shown['fixed-yield'].length === 0
                                    ? <TabEmptyState text={getEmptyText('fixed-yield')} />
                                    : <FixedYieldTable pts={shown['fixed-yield']} now={renderedAt} scope={ptScope} />}
                    </div>
                    <div id="yields-panel-stable-pairs" role="tabpanel" aria-labelledby="yields-tab-stable-pairs" hidden={activeTab !== 'stable-pairs'}>
                        {lps.length === 0
                            ? <TabEmptyState text="No stable pairs available right now" />
                            : shown['stable-pairs'].length === 0
                                ? <TabEmptyState text={getEmptyText('stable-pairs')} />
                                : <LpsTable lps={shown['stable-pairs']} tokenPrices={tokenPrices} onDepositSuccess={() => setPositionsRefreshKey(k => k + 1)} />}
                    </div>
                    <div id="yields-panel-leverage" role="tabpanel" aria-labelledby="yields-tab-leverage" hidden={activeTab !== 'leverage'}>
                        {leverage.length === 0
                            ? <TabEmptyState text="No leverage opportunities available right now" />
                            : shown['leverage'].length === 0
                                ? <TabEmptyState text={getEmptyText('leverage')} />
                                : <LeverageTable markets={shown['leverage']} />}
                    </div>
                </div>
            </div>
        </LanguageProvider>
    );
}
