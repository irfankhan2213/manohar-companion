import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Search, X, Layers, Plus, Edit3, Check, RotateCw } from 'lucide-react';
import { StockItem, StockBalance, can } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/Button.js';
import { NumericInput } from '../../components/ui/NumericInput.js';
import { useToast } from '../../components/ui/Toast.js';
import { StockItemEditorSheet } from './StockItemEditorSheet.js';

type StockListItem = StockItem & {
  totalQty?: number;
  balances?: StockBalance[];
};

interface StockItemWithTotal {
  item: StockListItem;
  totalQty: number;
  isLow: boolean;
}

export const StockScreen: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { currentCompanyId, currentRole, currentUser } = useAppStore();
  const { showToast } = useToast();
  const actor = currentUser || currentRole;

  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = React.useDeferredValue(searchQuery);
  const [tabFilter, setTabFilter] = useState<'all' | 'low'>('all');
  const [isCombined, setIsCombined] = useState(false);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(60);

  // Bulk Quantity Edit State
  const [isBulkEdit, setIsBulkEdit] = useState(false);
  const [bulkEdits, setBulkEdits] = useState<Record<string, number>>({});

  React.useEffect(() => {
    setVisibleCount(60);
  }, [deferredSearch, tabFilter, isCombined, currentCompanyId]);

  React.useEffect(() => {
    setIsBulkEdit(false);
    setBulkEdits({});
  }, [currentCompanyId]);

  const canEditStock = can(actor, 'stock.adjust') || can(actor, 'tally.write.stock');

  // Fetch stock items
  const {
    data: stockItems = [],
    isLoading: itemsLoading,
    isError: itemsError,
    refetch: refetchItems,
  } = useQuery({
    queryKey: ['stock-items', currentCompanyId],
    queryFn: () => api.stock.items.list(currentCompanyId),
  });

  const stockWithTotals: StockItemWithTotal[] = React.useMemo(() => {
    const baseList = stockItems.map((item) => {
      const totalQty =
        typeof item.totalQty === 'number'
          ? item.totalQty
          : item.balances
          ? item.balances.reduce((s, b) => s + b.qty, 0)
          : 0;
      const isLow = totalQty <= item.reorderLevel;
      return {
        item,
        totalQty,
        isLow,
      };
    });

    if (!isCombined || currentCompanyId !== 'all') {
      return baseList;
    }

    // Combined Stock View: merge items with matching name/partNo across company branches
    const mergedMap = new Map<string, StockItemWithTotal>();
    for (const entry of baseList) {
      const key = (entry.item.partNo || entry.item.name).trim().toLowerCase();
      const existing = mergedMap.get(key);
      if (existing) {
        const combinedQty = existing.totalQty + entry.totalQty;
        const combinedReorder = Math.max(existing.item.reorderLevel, entry.item.reorderLevel);
        mergedMap.set(key, {
          item: existing.item,
          totalQty: combinedQty,
          isLow: combinedQty <= combinedReorder,
        });
      } else {
        mergedMap.set(key, { ...entry });
      }
    }
    return Array.from(mergedMap.values());
  }, [stockItems, isCombined, currentCompanyId]);

  const filteredItems = React.useMemo(() => {
    let list = stockWithTotals;

    if (deferredSearch.trim() !== '') {
      const q = deferredSearch.toLowerCase();
      list = list.filter(
        (i) =>
          i.item.name.toLowerCase().includes(q) ||
          i.item.partNo?.toLowerCase().includes(q) ||
          i.item.group.toLowerCase().includes(q) ||
          i.item.description?.toLowerCase().includes(q)
      );
    }

    if (tabFilter === 'low') {
      list = list.filter((i) => i.isLow);
    }

    return list;
  }, [stockWithTotals, deferredSearch, tabFilter]);

  const modifiedEntries = React.useMemo(() => {
    const out: Array<{ item: StockListItem; prevQty: number; newQty: number }> = [];
    for (const entry of stockWithTotals) {
      if (Object.prototype.hasOwnProperty.call(bulkEdits, entry.item.id)) {
        const nextVal = bulkEdits[entry.item.id]!;
        if (nextVal !== entry.totalQty) {
          out.push({ item: entry.item, prevQty: entry.totalQty, newQty: nextVal });
        }
      }
    }
    return out;
  }, [bulkEdits, stockWithTotals]);

  const bulkSaveMutation = useMutation({
    mutationFn: async () => {
      if (modifiedEntries.length === 0) return { success: true, updatedCount: 0 };
      const payload: Array<{ itemId: string; godownId?: string; newQty: number }> = [];
      for (const m of modifiedEntries) {
        const balances = m.item.balances || [];
        let remainingDelta = m.newQty - m.prevQty;
        if (balances.length <= 1) {
          payload.push({
            itemId: m.item.id,
            godownId: balances[0]?.godownId,
            newQty: Math.max(0, m.newQty),
          });
        } else if (remainingDelta >= 0) {
          payload.push({
            itemId: m.item.id,
            godownId: balances[0]!.godownId,
            newQty: balances[0]!.qty + remainingDelta,
          });
        } else {
          // Spread reductions across godowns if subtracting more than primary godown holds
          let toRemove = Math.abs(remainingDelta);
          for (const b of balances) {
            if (toRemove <= 0) break;
            const take = Math.min(b.qty, toRemove);
            if (take > 0) {
              payload.push({
                itemId: m.item.id,
                godownId: b.godownId,
                newQty: b.qty - take,
              });
              toRemove -= take;
            }
          }
        }
      }
      if (api.stock.bulkAdjust) {
        return await api.stock.bulkAdjust(payload, 'Bulk quantity edit');
      }
      for (const u of payload) {
        const gId = u.godownId || 'g1';
        const match = modifiedEntries.find((m) => m.item.id === u.itemId);
        const curQty = match?.item.balances?.find((b) => b.godownId === gId)?.qty ?? match?.prevQty ?? 0;
        await api.stock.adjust(u.itemId, gId, u.newQty - curQty, 'Bulk quantity edit');
      }
      return { success: true, updatedCount: modifiedEntries.length };
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-item'] });
      queryClient.invalidateQueries({ queryKey: ['outbox'] });
      setIsBulkEdit(false);
      setBulkEdits({});
      showToast({
        message: `Updated ${res.updatedCount} item${res.updatedCount === 1 ? '' : 's'} & queued Tally sync`,
        variant: 'success',
      });
    },
    onError: (err: any) => {
      showToast({
        message: err?.message || 'Failed to save bulk stock updates',
        variant: 'danger',
      });
    },
  });

  return (
    <LargeTitleScreen
      title="Stock"
      subtitle={
        canEditStock ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (isBulkEdit) {
                  setIsBulkEdit(false);
                  setBulkEdits({});
                } else {
                  setIsCombined(false);
                  setIsBulkEdit(true);
                }
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 font-semibold text-subhead rounded-xl border transition-all ${
                isBulkEdit
                  ? 'bg-fill text-label border-separator'
                  : 'bg-surface text-label border-separator/60 hover:bg-fill/50'
              }`}
            >
              <Edit3 className="w-3.5 h-3.5" />
              <span>{isBulkEdit ? 'Done' : 'Bulk Qty'}</span>
            </button>
            <button
              type="button"
              onClick={() => setCreateSheetOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-accent text-white font-semibold text-subhead rounded-xl shadow-xs hover:opacity-90 active:scale-[0.98] transition-all"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
              <span>New Item</span>
            </button>
          </div>
        ) : undefined
      }
    >
      {/* Search Input */}
      <div className="relative w-full">
        <Search className="w-4 h-4 text-label-3 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="search"
          aria-label="Search item, part number or group"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search item, part number or group"
          className="w-full h-11 pl-10 pr-4 bg-surface rounded-xl border border-separator/40 text-body text-label placeholder:text-label-3 outline-none focus:border-accent focus:ring-1 focus:ring-accent transition-all shadow-xs"
        />
        {searchQuery && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => setSearchQuery('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-label-3 hover:text-label p-1"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Combined Switch row if All Companies is active */}
      {currentCompanyId === 'all' && (
        <div className="flex items-center justify-between p-4 bg-surface border border-separator/40 rounded-ios-card shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
              <Layers className="w-5 h-5" />
            </div>
            <div className="flex flex-col">
              <span className="text-headline font-semibold text-label">
                Combined Stock View
              </span>
              <span className="text-footnote text-label-2">
                Sum matching items across all companies
              </span>
            </div>
          </div>
          <input
            type="checkbox"
            aria-label="Combined Stock View"
            checked={isCombined}
            onChange={(e) => setIsCombined(e.target.checked)}
            className="w-5 h-5 accent-accent rounded cursor-pointer"
          />
        </div>
      )}

      {/* 2-Option Segmented Control: All | Low */}
      <SegmentedControl
        options={[
          { value: 'all', label: 'All Items' },
          { value: 'low', label: 'Low Stock' },
        ]}
        value={tabFilter}
        onChange={(val) => setTabFilter(val as typeof tabFilter)}
      />

      {/* Stock Items List */}
      <InsetGroup>
        {itemsLoading ? (
          <div className="p-8 text-center text-label-2 text-subhead animate-pulse">
            Loading inventory...
          </div>
        ) : itemsError ? (
          <div
            role="alert"
            className="p-8 text-center flex flex-col items-center justify-center gap-3"
          >
            <span className="text-subhead font-semibold text-danger">
              Could not load stock inventory
            </span>
            <Button variant="tinted" size="small" onClick={() => refetchItems()}>
              Retry
            </Button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="p-10 text-center flex flex-col items-center justify-center gap-2.5">
            <Layers className="w-8 h-8 text-label-3 opacity-50" />
            <span className="text-subhead font-semibold text-label">No stock items found</span>
            <span className="text-footnote text-label-2">
              {searchQuery || tabFilter === 'low'
                ? 'Try clearing active search or low stock filter.'
                : 'No items found in stock records.'}
            </span>
            {canEditStock && (
              <button
                type="button"
                onClick={() => setCreateSheetOpen(true)}
                className="mt-1 text-subhead font-semibold text-accent hover:opacity-80 active:opacity-60 transition-opacity flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Create a new stock item</span>
              </button>
            )}
          </div>
        ) : (
          <>
            {filteredItems.slice(0, visibleCount).map(({ item, totalQty, isLow }) => {
              const draftQty = Object.prototype.hasOwnProperty.call(bulkEdits, item.id)
                ? bulkEdits[item.id]!
                : totalQty;
              const isModified = isBulkEdit && draftQty !== totalQty;
              const delta = draftQty - totalQty;
              const subText = [
                item.partNo || null,
                item.group,
                item.description || null,
              ]
                .filter(Boolean)
                .join(' · ');

              if (isBulkEdit) {
                return (
                  <div
                    key={item.id}
                    className={`flex items-center justify-between gap-3 px-4 py-3 border-b last:border-b-0 border-separator/30 ${
                      isModified ? 'bg-accent/5' : ''
                    }`}
                  >
                    <div className="flex flex-col min-w-0 flex-1">
                      <span className="text-subhead font-semibold text-label truncate">
                        {item.name}
                      </span>
                      <span className="text-caption text-label-2 truncate">
                        {subText}
                      </span>
                      {isModified && (
                        <span className={`text-[11px] font-semibold mt-0.5 ${delta > 0 ? 'text-ok' : 'text-danger'}`}>
                          Was {totalQty} → {delta > 0 ? `+${delta}` : delta} {item.unit}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <NumericInput
                        aria-label={`Quantity for ${item.name}`}
                        min={0}
                        emptyValue={0}
                        value={draftQty}
                        onValueChange={(val) =>
                          setBulkEdits((prev) => ({
                            ...prev,
                            [item.id]: val,
                          }))
                        }
                        className="w-24 h-10 px-2.5 bg-surface border border-separator/70 rounded-xl text-subhead font-bold text-right tabular-nums text-label outline-none focus:border-accent focus:ring-1 focus:ring-accent"
                      />
                      <span className="text-caption text-label-2 w-8 truncate">
                        {item.unit}
                      </span>
                    </div>
                  </div>
                );
              }

              return (
                <Row
                  key={item.id}
                  onClick={() => navigate(`/stock/${item.id}`)}
                  title={item.name}
                  subtitle={subText}
                  trailing={
                    <span className="tabular-nums font-semibold text-label">
                      {totalQty} {item.unit}
                    </span>
                  }
                  trailingSubtitle={
                    isLow ? (
                      <Badge variant="warning" size="sm">
                        Low Stock
                      </Badge>
                    ) : (
                      <span className="text-footnote text-label-2 font-medium">In stock</span>
                    )
                  }
                  chevron
                />
              );
            })}
            {filteredItems.length > visibleCount && (
              <div className="p-3 flex justify-center border-t border-separator/30">
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + 60)}
                  className="text-subhead font-semibold text-accent hover:opacity-80 active:opacity-60 transition-opacity py-1 px-4"
                >
                  Show more ({filteredItems.length - visibleCount} remaining)
                </button>
              </div>
            )}
          </>
        )}
      </InsetGroup>

      {/* Sticky Bulk Save Action Bar */}
      {isBulkEdit && (
        <div className="sticky bottom-16 md:bottom-4 z-30 p-3 bg-surface/95 backdrop-blur-md border border-accent/30 rounded-2xl shadow-lg flex items-center justify-between gap-3">
          <div className="flex flex-col">
            <span className="text-subhead font-bold text-label">
              {modifiedEntries.length} {modifiedEntries.length === 1 ? 'item' : 'items'} changed
            </span>
            <span className="text-caption text-label-2">
              Tap any quantity to clear and type new count
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="tinted"
              size="small"
              onClick={() => {
                setBulkEdits({});
                setIsBulkEdit(false);
              }}
            >
              Cancel
            </Button>
            <Button
              size="small"
              disabled={modifiedEntries.length === 0 || bulkSaveMutation.isPending}
              onClick={() => bulkSaveMutation.mutate()}
              className="flex items-center gap-1.5"
            >
              {bulkSaveMutation.isPending ? (
                <RotateCw className="w-4 h-4 animate-spin" />
              ) : (
                <Check className="w-4 h-4" />
              )}
              <span>
                {bulkSaveMutation.isPending ? 'Saving...' : `Save (${modifiedEntries.length})`}
              </span>
            </Button>
          </div>
        </div>
      )}

      {/* Create Stock Item Sheet */}
      <StockItemEditorSheet
        open={createSheetOpen}
        onOpenChange={setCreateSheetOpen}
        initialItem={null}
        onSuccess={(created) => navigate(`/stock/${created.id}`)}
      />
    </LargeTitleScreen>
  );
};
