import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Plus,
  Search,
  Truck,
  ShoppingBag,
  ArrowDownLeft,
  FileSpreadsheet,
  Check,
  X,
  Camera,
  Layers,
  Filter,
} from 'lucide-react';
import { formatINR, ChallanStatus } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { StatusText } from '../../components/ui/StatusText.js';
import { Button } from '../../components/ui/Button.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { Badge } from '../../components/ui/badge.js';
import { getChallanTotals } from './pricing.js';
import { getISTDateRangePreset } from '../../utils/syncStatus.js';

type ChallanFilter = 'all' | 'sales' | 'purchase' | 'delivery';

export const ChallansScreen: React.FC = () => {
  const { currentCompanyId, currentTenant } = useAppStore();
  return <CompanyChallans key={JSON.stringify([currentTenant?.id, currentCompanyId])} companyId={currentCompanyId} />;
};

const CompanyChallans: React.FC<{ companyId: string }> = ({ companyId: currentCompanyId }) => {
  const navigate = useNavigate();
  const { currentUser } = useAppStore();
  const [filter, setFilter] = useState<ChallanFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);

  // R4: Party and Date Range History Filtering
  const [selectedPartyId, setSelectedPartyId] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);

  const { data: stockItems = [] } = useQuery({
    queryKey: ['stock-items', currentCompanyId],
    queryFn: () => api.stock.items.list(currentCompanyId),
  });

  const { data: fetchedChallans = [], isLoading, isError, refetch } = useQuery({
    queryKey: [
      'challans',
      currentCompanyId,
      searchQuery,
      filter,
      selectedItemIds,
      selectedPartyId,
      startDate,
      endDate,
    ],
    queryFn: () =>
      api.challans.list(
        currentCompanyId,
        searchQuery,
        filter,
        selectedItemIds,
        {
          partyId: selectedPartyId || undefined,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
        }
      ),
  });

  const challans = currentCompanyId === 'all'
    ? fetchedChallans
    : fetchedChallans.filter(challan => challan.companyId === currentCompanyId);
  const { data: companies = [] } = useQuery({ queryKey: ['companies'], queryFn: () => api.companies.list() });
  const companyNames = new Map(companies.map(company => [company.id, company.name]));

  const { data: parties = [] } = useQuery({
    queryKey: ['parties', currentCompanyId],
    queryFn: () => api.parties.list(currentCompanyId),
  });

  const { data: rawTasks = [] } = useQuery({
    queryKey: ['tasks', currentCompanyId, currentUser?.id],
    queryFn: () =>
      api.tasks.list(
        currentCompanyId,
        currentUser?.id ? { assignedToUserId: currentUser.id } : undefined
      ),
  });

  const tasks = React.useMemo(
    () =>
      currentUser?.id
        ? rawTasks.filter((t) => t.assignedToUserId === currentUser.id)
        : rawTasks,
    [rawTasks, currentUser?.id]
  );

  const partyMap = new Map(parties.map((p) => [p.id, p]));

  // Find popular machine items for quick filter chips (scoped to active company when selected)
  const machineItems = stockItems.filter(
    (item) =>
      (currentCompanyId === 'all' || item.companyId === currentCompanyId) &&
      (item.name.toUpperCase().includes('MACHINE') ||
        item.group.toLowerCase().includes('machine'))
  );

  const toggleItemFilter = (itemId: string) => {
    setSelectedItemIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId]
    );
  };

  const clearItemFilter = () => {
    setSelectedItemIds([]);
  };

  const clearAllFilters = () => {
    setSelectedPartyId('');
    setStartDate('');
    setEndDate('');
    setSelectedItemIds([]);
    setSearchQuery('');
  };

  const hasHistoryFilters = Boolean(selectedPartyId) || Boolean(startDate) || Boolean(endDate);

  const getTypeIcon = (type: 'sales' | 'purchase' | 'delivery' | string) => {
    switch (type) {
      case 'sales':
        return <ShoppingBag className="w-5 h-5 text-accent" />;
      case 'purchase':
        return <ArrowDownLeft className="w-5 h-5 text-label-2" />;
      case 'delivery':
        return <Truck className="w-5 h-5 text-accent" />;
      default:
        return <FileSpreadsheet className="w-5 h-5 text-label-2" />;
    }
  };

  const getStatusBadge = (status: ChallanStatus | string) => {
    switch (status) {
      case 'synced':
      case 'delivered':
        return <StatusText text="Synced" variant="ok" />;
      case 'queued':
        return <StatusText text="Queued" variant="warn" />;
      case 'failed':
        return <StatusText text="Sync failed" variant="danger" />;
      case 'draft':
        return <StatusText text="Draft" variant="neutral" />;
      case 'cancelled':
        return <StatusText text="Cancelled" variant="neutral" />;
      default:
        return <StatusText text={String(status || 'Unknown')} variant="neutral" />;
    }
  };

  return (
    <LargeTitleScreen
      title="Challans"
      headerAction={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilterSheetOpen(true)}
            aria-label="Filter Challans"
            className="w-9 h-9 rounded-full bg-surface/80 border border-separator/40 flex items-center justify-center text-label hover:bg-fill/60 active:scale-95 transition-all relative"
          >
            <Filter className="w-4 h-4 text-label-2" />
            {hasHistoryFilters && (
              <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-accent rounded-full ring-2 ring-surface" />
            )}
          </button>
          <Button
            size="small"
            onClick={() => navigate('/challans/new')}
            className="flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4 stroke-[2.2]" />
            <span>New</span>
          </Button>
        </div>
      }
    >
      {/* Search Bar */}
      <div className="relative">
        <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-label-2" />
        <input
          type="search"
          aria-label="Search challans"
          placeholder="Voucher, party or vehicle"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="w-full h-11 pl-10 pr-4 bg-surface rounded-xl border border-separator/40 text-body text-label placeholder:text-label-3 focus:outline-none focus:ring-1 focus:ring-accent focus:border-accent transition-all shadow-xs"
        />
      </div>

      {/* Segmented Control for Types */}
      <SegmentedControl
        options={[
          { value: 'all', label: 'All' },
          { value: 'sales', label: 'Sales' },
          { value: 'purchase', label: 'Purchase' },
          { value: 'delivery', label: 'Delivery' },
        ]}
        value={filter}
        onChange={(val) => setFilter(val as ChallanFilter)}
      />

      {/* Active History Filters Chips Bar */}
      {hasHistoryFilters && (
        <div className="flex items-center gap-1.5 flex-wrap px-1 text-footnote">
          {selectedPartyId && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-accent-soft text-accent font-semibold text-caption">
              <span>Party: {partyMap.get(selectedPartyId)?.name ?? 'Selected'}</span>
              <button
                type="button"
                aria-label="Clear party filter"
                onClick={() => setSelectedPartyId('')}
                className="hover:opacity-75"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </span>
          )}
          {(startDate || endDate) && (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-fill border border-separator/40 text-label font-medium text-caption">
              <span>{startDate || 'Any'} → {endDate || 'Any'}</span>
              <button
                type="button"
                aria-label="Clear date filter"
                onClick={() => {
                  setStartDate('');
                  setEndDate('');
                }}
                className="hover:opacity-75"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              setSelectedPartyId('');
              setStartDate('');
              setEndDate('');
            }}
            className="text-caption font-semibold text-accent hover:underline ml-1"
          >
            Clear All
          </button>
        </div>
      )}

      {/* Item-Specific Filter Chips (TAI MACHINE, SV MACHINE, 130K MACHINE, etc.) */}
      {machineItems.length > 0 && (
        <div className="workspace-panel flex min-w-0 flex-col gap-1.5 p-3 sm:px-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-footnote font-semibold text-label">
              <Layers className="w-3.5 h-3.5 text-accent" />
              <span>Machines</span>
            </div>
            {selectedItemIds.length > 0 && (
              <button
                type="button"
                onClick={clearItemFilter}
                aria-label={`Clear ${selectedItemIds.length} selected machine filters`}
                className="text-caption font-semibold text-accent hover:underline flex items-center gap-1"
              >
                <X className="w-3 h-3" />
                <span>Clear ({selectedItemIds.length})</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-1">
            {machineItems.map((item) => {
              const isSelected = selectedItemIds.includes(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleItemFilter(item.id)}
                  aria-pressed={isSelected}
                  className={`px-2.5 py-1.5 rounded-lg text-footnote font-semibold transition-all flex items-center gap-1.5 min-h-9 shrink-0 whitespace-nowrap active:scale-[0.98] ${
                    isSelected
                      ? 'bg-accent text-white shadow-xs'
                      : 'bg-fill/30 text-label hover:bg-fill/60 border border-separator/40'
                  }`}
                >
                  {isSelected && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
                  <span>{item.name}</span>
                </button>
              );
            })}
          </div>

        </div>
      )}

      {/* Challan List */}
      <InsetGroup>
        {isLoading ? (
          <div className="p-8 text-center text-label-2 text-subhead animate-pulse">
            Loading challans...
          </div>
        ) : isError ? (
          <div className="p-8 text-center flex flex-col items-center gap-3">
            <span className="text-danger text-subhead">Could not load challans. Try again.</span>
            <Button variant="tinted" size="small" onClick={() => refetch()}>
              Retry
            </Button>
          </div>
        ) : challans.length === 0 ? (
          <div className="p-10 text-center flex flex-col items-center justify-center gap-2.5">
            <FileSpreadsheet className="w-8 h-8 text-label-3 opacity-50" />
            <span className="text-subhead font-semibold text-label">
              No challans found
            </span>
            <span className="text-footnote text-label-2">
              {searchQuery || selectedItemIds.length > 0 || hasHistoryFilters
                ? 'Try clearing active filters or search query'
                : 'Create your first delivery or sales challan'}
            </span>
            {(selectedItemIds.length > 0 || hasHistoryFilters) && (
              <Button
                variant="tinted"
                size="small"
                onClick={clearAllFilters}
                className="mt-1"
              >
                Clear All Filters
              </Button>
            )}
          </div>
        ) : (
          challans.map((challan) => {
            const party = partyMap.get(challan.partyId);
            const { total: totalPaise } = getChallanTotals(challan);
            const totalQty = challan.lines.reduce(
              (acc, line) => acc + line.qty,
              0
            );
            const challanTasks = tasks.filter((t) => t.challanId === challan.id);
            const hasPhotoTask = challanTasks.some((t) => !!t.photoUrl);
            const primaryDesc = challan.lines[0]?.description || 'Material';
            const extraCount = challan.lines.length - 1;

            return (
              <Row
                key={challan.id}
                leading={getTypeIcon(challan.type)}
                title={
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold text-label truncate">{challan.number}</span>
                    {challanTasks.length > 0 && (
                      <Badge variant="secondary" size="sm" className="gap-1 font-semibold">
                        {hasPhotoTask && <Camera className="w-3 h-3" />}
                        <span>{challanTasks.length} {challanTasks.length === 1 ? 'task' : 'tasks'}</span>
                      </Badge>
                    )}
                  </div>
                }
                subtitle={
                  <div className="flex flex-col gap-0.5 text-footnote text-label-2 min-w-0">
                    <span className="line-clamp-2 whitespace-normal font-medium text-label [overflow-wrap:anywhere]">
                      {party?.name ?? 'Party unavailable'}
                    </span>
                    {currentCompanyId === 'all' && companyNames.get(challan.companyId) && (
                      <span className="truncate text-label-2">{companyNames.get(challan.companyId)}</span>
                    )}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-label-3">
                      <span className="whitespace-nowrap tabular-nums">{challan.date}</span>
                      <span className="whitespace-nowrap tabular-nums">{totalQty} {totalQty === 1 ? 'unit' : 'units'}</span>
                      {challan.vehicleNo && <span className="break-all uppercase">{challan.vehicleNo}</span>}
                    </div>
                    <span className="truncate" title={challan.lines.map(line => line.description).join(', ')}>
                      {primaryDesc}{extraCount > 0 ? ` +${extraCount} more` : ''}
                    </span>
                    {challan.failureReason && (challan.status === 'failed' || challan.status === 'queued') && (
                      <span
                        className={`truncate text-caption font-medium ${
                          challan.status === 'failed' ? 'text-danger' : 'text-warn'
                        }`}
                        title={challan.failureReason}
                      >
                        {challan.failureReason}
                      </span>
                    )}
                  </div>
                }
                trailing={
                  totalPaise === undefined ? (
                    <span className="text-footnote font-medium text-label-3">
                      Pricing unavailable
                    </span>
                  ) : (
                    <span className="tabular-nums font-semibold text-label">
                      {formatINR(totalPaise)}
                    </span>
                  )
                }
                trailingSubtitle={getStatusBadge(challan.status)}
                chevron
                onClick={() => navigate(`/challans/${challan.id}`)}
              />
            );
          })
        )}
      </InsetGroup>

      {/* Filter Sheet for Party and Date Range */}
      <Sheet
        open={filterSheetOpen}
        onOpenChange={setFilterSheetOpen}
        title="Filter Challans"
      >
        <div className="flex flex-col gap-4 pt-2">
          {/* Party (Person) Selector */}
          <div>
            <label htmlFor="challan-filter-party" className="text-caption font-semibold text-label-2 uppercase tracking-wide block mb-1.5">
              Party
            </label>
            <select
              id="challan-filter-party"
              aria-label="Filter by Party"
              value={selectedPartyId}
              onChange={(e) => setSelectedPartyId(e.target.value)}
              className="w-full h-11 px-3 bg-surface rounded-xl border border-separator/40 text-body text-label focus:outline-none focus:ring-2 focus:ring-accent/30"
            >
              <option value="">All Parties</option>
              {parties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.city})
                </option>
              ))}
            </select>
          </div>

          {/* Date Range Inputs */}
          <div>
            <label className="text-caption font-semibold text-label-2 uppercase tracking-wide block mb-1.5">
              Date Range
            </label>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="challan-from-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  From Date
                </label>
                <input
                  id="challan-from-date"
                  type="date"
                  aria-label="From Date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full h-10 px-2.5 bg-surface rounded-xl border border-separator/40 text-footnote text-label focus:outline-none focus:ring-2 focus:ring-accent/30"
                />
              </div>
              <div>
                <label htmlFor="challan-to-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  To Date
                </label>
                <input
                  id="challan-to-date"
                  type="date"
                  aria-label="To Date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="w-full h-10 px-2.5 bg-surface rounded-xl border border-separator/40 text-footnote text-label focus:outline-none focus:ring-2 focus:ring-accent/30"
                />
              </div>
            </div>
          </div>

          {/* Quick Date Presets */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] text-label-3 font-medium">Quick Date Presets</span>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  setStartDate('');
                  setEndDate('');
                }}
                className="px-2.5 py-1 rounded-lg text-caption font-semibold bg-fill/50 hover:bg-fill text-label border border-separator/40"
              >
                All Time
              </button>
              <button
                type="button"
                onClick={() => {
                  const range = getISTDateRangePreset('today');
                  setStartDate(range.startDate);
                  setEndDate(range.endDate);
                }}
                className="px-2.5 py-1 rounded-lg text-caption font-semibold bg-fill/50 hover:bg-fill text-label border border-separator/40"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => {
                  const range = getISTDateRangePreset('this_month');
                  setStartDate(range.startDate);
                  setEndDate(range.endDate);
                }}
                className="px-2.5 py-1 rounded-lg text-caption font-semibold bg-fill/50 hover:bg-fill text-label border border-separator/40"
              >
                This Month
              </button>
              <button
                type="button"
                onClick={() => {
                  const range = getISTDateRangePreset('last_30_days');
                  setStartDate(range.startDate);
                  setEndDate(range.endDate);
                }}
                className="px-2.5 py-1 rounded-lg text-caption font-semibold bg-fill/50 hover:bg-fill text-label border border-separator/40"
              >
                Last 30 Days
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 pt-2">
            <Button
              variant="tinted"
              fullWidth
              onClick={() => {
                setSelectedPartyId('');
                setStartDate('');
                setEndDate('');
              }}
            >
              Reset
            </Button>
            <Button fullWidth onClick={() => setFilterSheetOpen(false)}>
              Apply Filters
            </Button>
          </div>
        </div>
      </Sheet>
    </LargeTitleScreen>
  );
};
