import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  Trash2,
  RotateCw,
  Warehouse,
  Layers,
  Sparkles,
  AlertCircle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { StockItem, StockBalance, paiseToRupees, rupeesToPaise } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { Button } from '../../components/ui/Button.js';
import { NumericInput } from '../../components/ui/NumericInput.js';
import { useToast } from '../../components/ui/Toast.js';

interface CustomFieldRow {
  id: string;
  key: string;
  value: string;
}

const COMMON_UNITS = [
  { value: 'pcs', label: 'Pieces (pcs)' },
  { value: 'nos', label: 'Numbers (nos)' },
  { value: 'set', label: 'Sets (set)' },
  { value: 'box', label: 'Boxes (box)' },
  { value: 'mtr', label: 'Meters (mtr)' },
  { value: 'kgs', label: 'Kilograms (kgs)' },
  { value: 'roll', label: 'Rolls (roll)' },
  { value: 'doz', label: 'Dozens (doz)' },
  { value: 'pkt', label: 'Packets (pkt)' },
  { value: 'bag', label: 'Bags (bag)' },
];

const DEFAULT_GROUPS = [
  'General',
  'Primary',
  'Motors',
  'Sewing Machines',
  'Spare Parts',
];

const PRESET_CUSTOM_KEYS = [
  'Brand',
  'Rack Location',
  'Color',
  'Model / Series',
  'Size / Dimension',
  'Warranty',
  'Supplier',
];

const EMPTY_BALANCES: StockBalance[] = [];

interface StockItemEditorSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialItem?: StockItem | null;
  initialBalances?: StockBalance[];
  defaultName?: string;
  defaultCompanyId?: string;
  onSuccess?: (item: StockItem) => void;
  onDeleted?: (itemId: string) => void;
}

export const StockItemEditorSheet: React.FC<StockItemEditorSheetProps> = ({
  open,
  onOpenChange,
  initialItem,
  initialBalances = EMPTY_BALANCES,
  defaultName = '',
  defaultCompanyId,
  onSuccess,
  onDeleted,
}) => {
  const queryClient = useQueryClient();
  const { currentCompanyId } = useAppStore();
  const { showToast } = useToast();

  const isEditMode = Boolean(initialItem?.id);

  // Form states
  const [selectedCompanyId, setSelectedCompanyId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [group, setGroup] = useState('General');
  const [unit, setUnit] = useState('pcs');
  const [customUnit, setCustomUnit] = useState('');
  const [isCustomUnit, setIsCustomUnit] = useState(false);

  const [sellingRateRs, setSellingRateRs] = useState('');
  const [purchaseRateRs, setPurchaseRateRs] = useState('');
  const [reorderLevel, setReorderLevel] = useState('0');
  const [hsnCode, setHsnCode] = useState('');
  const [gstRate, setGstRate] = useState('18');
  const [partNo, setPartNo] = useState('');
  const [alias, setAlias] = useState('');

  const [customFields, setCustomFields] = useState<CustomFieldRow[]>([]);
  const [godownQuantities, setGodownQuantities] = useState<Record<string, number>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const lastInitKeyRef = useRef<string | null>(null);

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
    enabled: open,
  });

  const queryCompanyScope =
    initialItem?.companyId ||
    (defaultCompanyId && defaultCompanyId !== 'all' ? defaultCompanyId : currentCompanyId);

  const { data: godowns = [] } = useQuery({
    queryKey: ['godowns', queryCompanyScope],
    queryFn: () => api.godowns.list(queryCompanyScope),
    enabled: open,
  });

  const { data: existingItems = [] } = useQuery({
    queryKey: ['stock-items', queryCompanyScope],
    queryFn: () => api.stock.items.list(queryCompanyScope),
    enabled: open,
  });

  // Reset / populate form once per open session or switched item
  useEffect(() => {
    if (!open) {
      lastInitKeyRef.current = null;
      return;
    }

    const initKey = `${initialItem?.id ?? 'new'}:${defaultName}`;
    if (lastInitKeyRef.current === initKey) return;
    lastInitKeyRef.current = initKey;

    setFormError(null);
    setShowDeleteConfirm(false);

    if (initialItem) {
      setSelectedCompanyId(initialItem.companyId);
      setName(initialItem.name || '');
      setDescription(initialItem.description || '');
      setPartNo(initialItem.partNo || '');
      setAlias(initialItem.alias || '');
      setGroup(initialItem.group || 'General');

      const isStandard = COMMON_UNITS.some((u) => u.value === initialItem.unit);
      if (isStandard) {
        setUnit(initialItem.unit);
        setIsCustomUnit(false);
        setCustomUnit('');
      } else {
        setUnit('custom');
        setIsCustomUnit(true);
        setCustomUnit(initialItem.unit || '');
      }

      setSellingRateRs(initialItem.rate ? String(paiseToRupees(initialItem.rate)) : '');
      setPurchaseRateRs(
        initialItem.purchaseRate ? String(paiseToRupees(initialItem.purchaseRate)) : ''
      );
      setReorderLevel(
        initialItem.reorderLevel !== undefined ? String(initialItem.reorderLevel) : '0'
      );
      setHsnCode(initialItem.hsnCode || '');
      setGstRate(initialItem.gstRate !== undefined ? String(initialItem.gstRate) : '18');

      const hasSpecs =
        initialItem.customValues &&
        typeof initialItem.customValues === 'object' &&
        Object.keys(initialItem.customValues).length > 0;

      if (hasSpecs) {
        const rows: CustomFieldRow[] = Object.entries(initialItem.customValues!).map(
          ([k, v], idx) => ({
            id: `cf-${idx}-${k}`,
            key: k,
            value: String(v),
          })
        );
        setCustomFields(rows);
      } else {
        setCustomFields([]);
      }

      const bMap: Record<string, number> = {};
      for (const b of initialBalances) {
        bMap[b.godownId] = b.qty;
      }
      setGodownQuantities(bMap);

      setShowAdvanced(
        Boolean(
          initialItem.partNo ||
            initialItem.alias ||
            initialItem.hsnCode ||
            initialItem.purchaseRate ||
            (initialItem.reorderLevel ?? 0) > 0 ||
            hasSpecs
        )
      );
    } else {
      setSelectedCompanyId(
        defaultCompanyId && defaultCompanyId !== 'all'
          ? defaultCompanyId
          : currentCompanyId !== 'all'
          ? currentCompanyId
          : companies[0]?.id || ''
      );
      setName(defaultName);
      setDescription('');
      setPartNo('');
      setAlias('');
      setGroup('General');
      setUnit('pcs');
      setIsCustomUnit(false);
      setCustomUnit('');
      setSellingRateRs('');
      setPurchaseRateRs('');
      setReorderLevel('0');
      setHsnCode('');
      setGstRate('18');
      setCustomFields([]);
      setGodownQuantities({});
      setShowAdvanced(false);
    }
  }, [open, initialItem, defaultName, defaultCompanyId, currentCompanyId, companies, initialBalances]);

  // Default selectedCompanyId when companies load asynchronously while sheet is open
  useEffect(() => {
    if (open && !isEditMode && currentCompanyId === 'all' && !selectedCompanyId && companies[0]) {
      setSelectedCompanyId(
        defaultCompanyId && defaultCompanyId !== 'all' ? defaultCompanyId : companies[0].id
      );
    }
  }, [open, isEditMode, currentCompanyId, defaultCompanyId, selectedCompanyId, companies]);

  const resolvedCompanyId =
    initialItem?.companyId ||
    (defaultCompanyId && defaultCompanyId !== 'all'
      ? defaultCompanyId
      : currentCompanyId !== 'all'
      ? currentCompanyId
      : selectedCompanyId || companies[0]?.id || godowns[0]?.companyId || 'c1');

  const companyGodowns = useMemo(() => {
    const filtered = godowns.filter((g) => g.companyId === resolvedCompanyId);
    return filtered.length > 0 ? filtered : godowns;
  }, [godowns, resolvedCompanyId]);

  const groupChips = useMemo(() => {
    const set = new Set<string>(['General', 'Primary']);
    for (const item of existingItems) {
      if (item.group?.trim() && item.companyId === resolvedCompanyId) {
        set.add(item.group.trim());
      }
    }
    for (const g of DEFAULT_GROUPS) {
      set.add(g);
    }
    return Array.from(set).slice(0, 10);
  }, [existingItems, resolvedCompanyId]);

  const handleAddCustomField = (presetKey?: string) => {
    const keyToUse = presetKey || '';
    if (presetKey && customFields.some((f) => f.key.toLowerCase() === presetKey.toLowerCase())) {
      showToast({ message: `Field "${presetKey}" already added`, variant: 'neutral' });
      return;
    }
    setCustomFields((prev) => [
      ...prev,
      {
        id: `cf-${Date.now()}-${Math.random().toString(36).substring(2, 5)}`,
        key: keyToUse,
        value: '',
      },
    ]);
  };

  const handleUpdateCustomField = (id: string, field: 'key' | 'value', val: string) => {
    setCustomFields((prev) =>
      prev.map((row) => (row.id === id ? { ...row, [field]: val } : row))
    );
  };

  const handleRemoveCustomField = (id: string) => {
    setCustomFields((prev) => prev.filter((row) => row.id !== id));
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      if (!name.trim()) {
        throw new Error('Item name is required');
      }

      const effectiveUnit = isCustomUnit ? customUnit.trim() || 'pcs' : unit;
      const ratePaise = sellingRateRs.trim()
        ? rupeesToPaise(parseFloat(sellingRateRs) || 0)
        : 0;
      const purchaseRatePaise = purchaseRateRs.trim()
        ? rupeesToPaise(parseFloat(purchaseRateRs) || 0)
        : undefined;
      const reorder = parseFloat(reorderLevel) || 0;
      const gst = parseFloat(gstRate) || 0;

      const customValuesObj: Record<string, string> = {};
      for (const row of customFields) {
        if (row.key.trim() && row.value.trim()) {
          customValuesObj[row.key.trim()] = row.value.trim();
        }
      }

      const balancesList: Array<{ godownId: string; qty: number }> = Object.entries(
        godownQuantities
      ).map(([gId, qty]) => ({ godownId: gId, qty: Number(qty) || 0 }));

      const payload = {
        name: name.trim(),
        partNo: partNo.trim() || undefined,
        alias: alias.trim() || undefined,
        group: group.trim() || 'General',
        unit: effectiveUnit,
        rate: ratePaise,
        purchaseRate: purchaseRatePaise,
        reorderLevel: reorder,
        hsnCode: hsnCode.trim() || undefined,
        gstRate: gst,
        description: description.trim() || undefined,
        customValues: customValuesObj,
        balances: balancesList,
        companyId: resolvedCompanyId,
      };

      if (isEditMode && initialItem?.id) {
        return await api.stock.items.update(initialItem.id, payload);
      } else {
        return await api.stock.items.create(payload);
      }
    },
    onSuccess: (savedItem) => {
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-balances'] });
      if (initialItem?.id) {
        queryClient.invalidateQueries({ queryKey: ['stock-item', initialItem.id] });
      }
      showToast({
        message: isEditMode
          ? `Updated "${savedItem.name}"`
          : `Created "${savedItem.name}"`,
        variant: 'success',
      });
      onSuccess?.(savedItem);
      onOpenChange(false);
    },
    onError: (err: any) => {
      const msg = err?.message || 'Failed to save stock item';
      setFormError(msg);
      showToast({ message: msg, variant: 'danger' });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      if (!initialItem?.id) return;
      return await api.stock.items.delete(initialItem.id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-balances'] });
      showToast({ message: 'Item deleted', variant: 'neutral' });
      onDeleted?.(initialItem!.id);
      onOpenChange(false);
    },
    onError: (err: any) => {
      const msg = err?.message || 'Failed to delete item';
      setFormError(msg);
      showToast({ message: msg, variant: 'danger' });
    },
  });

  if (!open) return null;

  const activeUnitLabel = isCustomUnit ? customUnit || 'pcs' : unit;

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={isEditMode ? 'Edit Stock Item' : 'New Stock Item'}
      description={
        isEditMode
          ? 'Update item details, description, rate & stock'
          : 'Quickly add a stock item with description & opening stock'
      }
    >
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          saveMutation.mutate();
        }}
        className="flex flex-col gap-5 pt-1 pb-6"
      >
        {formError && (
          <div
            role="alert"
            className="flex items-center gap-2 p-3 rounded-xl bg-danger/10 border border-danger/30 text-danger text-footnote font-medium"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{formError}</span>
          </div>
        )}

        {/* Company selector when viewing All Companies (and not locked by parent) */}
        {!defaultCompanyId && currentCompanyId === 'all' && !isEditMode && companies.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="stock-item-company"
              className="text-caption font-semibold text-label-2"
            >
              Company
            </label>
            <select
              id="stock-item-company"
              value={resolvedCompanyId}
              onChange={(e) => setSelectedCompanyId(e.target.value)}
              className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent"
            >
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Essential Details */}
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-1.5 text-footnote font-bold uppercase tracking-wider text-label-2">
            <Layers className="w-4 h-4 text-accent" />
            <span>Item Details</span>
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="stock-item-name"
              className="text-caption font-semibold text-label-2"
            >
              Item Name <span className="text-danger">*</span>
            </label>
            <input
              id="stock-item-name"
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (formError) setFormError(null);
              }}
              placeholder="e.g. Servo Motor 550W (Direct Drive)"
              className="w-full h-11 px-3.5 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="stock-item-description"
              className="text-caption font-semibold text-label-2"
            >
              Item Description
            </label>
            <textarea
              id="stock-item-description"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Shown on challans, prints & Tally (e.g. Copper winding, 220V)"
              className="w-full p-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent resize-none"
            />
          </div>

          {/* Selling Rate & Unit & GST */}
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="stock-selling-rate"
                className="text-caption font-semibold text-label-2"
              >
                Selling Rate (₹)
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-subhead font-bold text-label-3">
                  ₹
                </span>
                <input
                  id="stock-selling-rate"
                  type="number"
                  step="0.01"
                  min="0"
                  value={sellingRateRs}
                  onChange={(e) => setSellingRateRs(e.target.value)}
                  placeholder="0.00"
                  className="w-full h-11 pl-7 pr-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label font-medium outline-none focus:border-accent"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="stock-gst-rate"
                className="text-caption font-semibold text-label-2"
              >
                GST Rate (%)
              </label>
              <select
                id="stock-gst-rate"
                value={gstRate}
                onChange={(e) => setGstRate(e.target.value)}
                className="w-full h-11 px-2.5 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent font-mono"
              >
                <option value="0">0% (Nil)</option>
                <option value="5">5%</option>
                <option value="12">12%</option>
                <option value="18">18%</option>
                <option value="28">28%</option>
              </select>
            </div>
          </div>

          {/* Unit */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="stock-unit"
              className="text-caption font-semibold text-label-2"
            >
              Unit (UOM)
            </label>
            <div className="grid grid-cols-2 gap-3">
              <select
                id="stock-unit"
                value={isCustomUnit ? 'custom' : unit}
                onChange={(e) => {
                  if (e.target.value === 'custom') {
                    setIsCustomUnit(true);
                  } else {
                    setIsCustomUnit(false);
                    setUnit(e.target.value);
                  }
                }}
                className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent"
              >
                {COMMON_UNITS.map((u) => (
                  <option key={u.value} value={u.value}>
                    {u.label}
                  </option>
                ))}
                <option value="custom">+ Custom Unit...</option>
              </select>

              {isCustomUnit && (
                <input
                  type="text"
                  aria-label="Custom unit name"
                  value={customUnit}
                  onChange={(e) => setCustomUnit(e.target.value)}
                  placeholder="e.g. pairs, bundle"
                  className="w-full h-11 px-3 bg-surface border border-accent rounded-xl text-subhead text-label placeholder:text-label-3 outline-none"
                />
              )}
            </div>
          </div>

          {/* Stock Group */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="stock-group"
              className="text-caption font-semibold text-label-2"
            >
              Stock Group
            </label>
            <input
              id="stock-group"
              type="text"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              placeholder="e.g. Motors, Spare Parts"
              className="w-full h-11 px-3.5 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent"
            />
            <div className="flex items-center gap-1.5 overflow-x-auto py-1 scrollbar-none">
              {groupChips.map((grp) => (
                <button
                  key={grp}
                  type="button"
                  onClick={() => setGroup(grp)}
                  className={`px-2.5 py-1 rounded-lg text-caption font-medium whitespace-nowrap transition-colors ${
                    group === grp
                      ? 'bg-accent text-white shadow-xs'
                      : 'bg-fill/60 text-label-2 hover:bg-fill'
                  }`}
                >
                  {grp}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Opening / Current Stock by Godown */}
        {companyGodowns.length > 0 && (
          <div className="flex flex-col gap-2.5 pt-3 border-t border-separator/50">
            <div className="flex items-center gap-1.5 text-footnote font-bold uppercase tracking-wider text-label-2">
              <Warehouse className="w-4 h-4 text-accent" />
              <span>
                {isEditMode ? 'Stock Quantities' : 'Opening Stock'} ({activeUnitLabel})
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2">
              {companyGodowns.map((g) => {
                const currentQty = godownQuantities[g.id] ?? 0;
                return (
                  <div
                    key={g.id}
                    className="flex items-center justify-between p-3 bg-surface border border-separator/50 rounded-xl"
                  >
                    <span className="text-subhead font-semibold text-label">{g.name}</span>
                    <div className="flex items-center gap-2">
                      <NumericInput
                        min={0}
                        emptyValue={0}
                        aria-label={`${g.name} quantity`}
                        value={currentQty}
                        onValueChange={(val) =>
                          setGodownQuantities((prev) => ({
                            ...prev,
                            [g.id]: val,
                          }))
                        }
                        className="w-24 h-9 px-2.5 bg-fill/30 border border-separator/60 rounded-lg text-subhead text-label font-semibold text-right outline-none focus:border-accent font-mono"
                      />
                      <span className="text-caption text-label-2 font-medium w-8">
                        {activeUnitLabel}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Collapsible More Details */}
        <div className="pt-2 border-t border-separator/50">
          <button
            type="button"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
            className="w-full flex items-center justify-between py-2 text-footnote font-semibold text-label-2 hover:text-label transition-colors"
          >
            <span>More Details (Part No, HSN, Purchase Rate, Custom Specs)</span>
            {showAdvanced ? (
              <ChevronUp className="w-4 h-4" />
            ) : (
              <ChevronDown className="w-4 h-4" />
            )}
          </button>

          {showAdvanced && (
            <div className="flex flex-col gap-4 pt-3">
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="stock-part-no" className="text-caption font-semibold text-label-2">
                    Part No / Code
                  </label>
                  <input
                    id="stock-part-no"
                    type="text"
                    value={partNo}
                    onChange={(e) => setPartNo(e.target.value)}
                    placeholder="e.g. SM-550D"
                    className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent font-mono"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="stock-alias" className="text-caption font-semibold text-label-2">
                    Alias / Barcode
                  </label>
                  <input
                    id="stock-alias"
                    type="text"
                    value={alias}
                    onChange={(e) => setAlias(e.target.value)}
                    placeholder="e.g. SM550"
                    className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="stock-purchase-rate" className="text-caption font-semibold text-label-2">
                    Purchase Rate (₹)
                  </label>
                  <input
                    id="stock-purchase-rate"
                    type="number"
                    step="0.01"
                    min="0"
                    value={purchaseRateRs}
                    onChange={(e) => setPurchaseRateRs(e.target.value)}
                    placeholder="0.00"
                    className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent font-mono"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="stock-reorder-level" className="text-caption font-semibold text-label-2">
                    Reorder Level
                  </label>
                  <input
                    id="stock-reorder-level"
                    type="number"
                    min="0"
                    value={reorderLevel}
                    onChange={(e) => setReorderLevel(e.target.value)}
                    placeholder="0"
                    className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent font-mono"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="stock-hsn-code" className="text-caption font-semibold text-label-2">
                    HSN / SAC
                  </label>
                  <input
                    id="stock-hsn-code"
                    type="text"
                    value={hsnCode}
                    onChange={(e) => setHsnCode(e.target.value)}
                    placeholder="e.g. 8452"
                    className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label outline-none focus:border-accent font-mono"
                  />
                </div>
              </div>

              {/* Custom Specs */}
              <div className="flex flex-col gap-2.5 pt-2 border-t border-separator/40">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-caption font-bold uppercase tracking-wider text-label-2">
                    <Sparkles className="w-3.5 h-3.5 text-accent" />
                    <span>Custom Specs</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAddCustomField()}
                    className="text-caption font-semibold text-accent hover:underline flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Field</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto py-1 scrollbar-none">
                  {PRESET_CUSTOM_KEYS.map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => handleAddCustomField(k)}
                      className="px-2.5 py-1 rounded-lg text-caption font-medium whitespace-nowrap bg-accent/10 text-accent hover:bg-accent/20 transition-colors flex items-center gap-1"
                    >
                      <Plus className="w-3 h-3" />
                      <span>{k}</span>
                    </button>
                  ))}
                </div>

                {customFields.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {customFields.map((field) => (
                      <div
                        key={field.id}
                        className="flex items-center gap-2 p-2 bg-fill/30 border border-separator/50 rounded-xl"
                      >
                        <input
                          type="text"
                          value={field.key}
                          onChange={(e) => handleUpdateCustomField(field.id, 'key', e.target.value)}
                          placeholder="Name (e.g. Brand)"
                          className="flex-1 h-9 px-2.5 bg-surface border border-separator/60 rounded-lg text-subhead text-label font-medium placeholder:text-label-3 outline-none focus:border-accent"
                        />
                        <input
                          type="text"
                          value={field.value}
                          onChange={(e) => handleUpdateCustomField(field.id, 'value', e.target.value)}
                          placeholder="Value"
                          className="flex-1 h-9 px-2.5 bg-surface border border-separator/60 rounded-lg text-subhead text-label placeholder:text-label-3 outline-none focus:border-accent"
                        />
                        <button
                          type="button"
                          aria-label="Remove field"
                          onClick={() => handleRemoveCustomField(field.id)}
                          className="w-8 h-8 rounded-lg text-danger hover:bg-danger/10 flex items-center justify-center shrink-0 transition-colors"
                          title="Remove field"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-col gap-3 pt-2">
          <Button
            type="submit"
            fullWidth
            disabled={saveMutation.isPending}
            className="h-12 text-subhead font-semibold"
          >
            {saveMutation.isPending ? (
              <>
                <RotateCw className="w-4 h-4 animate-spin mr-2" />
                <span>Saving Stock Item...</span>
              </>
            ) : (
              <span>{isEditMode ? 'Save & Sync Changes' : 'Create Stock Item'}</span>
            )}
          </Button>

          {isEditMode && (
            <div>
              {!showDeleteConfirm ? (
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="w-full text-center py-2 text-footnote text-danger font-medium hover:underline"
                >
                  Delete this stock item
                </button>
              ) : (
                <div className="p-3 bg-danger/10 border border-danger/30 rounded-xl flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-danger text-caption font-medium">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Are you sure you want to delete this item?</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowDeleteConfirm(false)}
                      className="px-2.5 py-1 text-caption font-semibold text-label-2 hover:bg-surface rounded-lg"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteMutation.mutate()}
                      disabled={deleteMutation.isPending}
                      className="px-2.5 py-1 text-caption font-semibold bg-danger text-white rounded-lg shadow-xs"
                    >
                      {deleteMutation.isPending ? 'Deleting...' : 'Delete'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </form>
    </Sheet>
  );
};
