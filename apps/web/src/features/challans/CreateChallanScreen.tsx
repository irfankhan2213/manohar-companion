import React, { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Plus,
  Trash2,
  Truck,
  UserCheck,
  Search,
  X,
  Package,
} from 'lucide-react';
import {
  ChallanLine,
  formatINR,
  formatRate,
  paiseToRupees,
  rupeesToPaise,
  calculateRoundOff,
  StockItem,
} from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { Button } from '../../components/ui/Button.js';
import { NumericInput } from '../../components/ui/NumericInput.js';
import { useToast } from '../../components/ui/Toast.js';
import { StockItemEditorSheet } from '../stock/StockItemEditorSheet.js';

export const CreateChallanScreen: React.FC = () => {
  const { id: editChallanId } = useParams<{ id?: string }>();
  const isEditMode = Boolean(editChallanId);

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { currentCompanyId, currentUser } = useAppStore();
  const { showToast } = useToast();

  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1: Details
  const [selectedCompanyId, setSelectedCompanyId] = useState<string>(() =>
    currentCompanyId && currentCompanyId !== 'all' ? currentCompanyId : ''
  );
  const [challanType, setChallanType] = useState<'sales' | 'purchase' | 'delivery'>('delivery');
  const [date, setDate] = useState<string>(() => new Date().toISOString().split('T')[0] ?? '');
  const [selectedGodownId, setSelectedGodownId] = useState('');
  const [selectedPartyId, setSelectedPartyId] = useState('');
  const [partySearch, setPartySearch] = useState('');

  // Step 2: Items & Searchable Typeahead
  const [lines, setLines] = useState<ChallanLine[]>([]);
  const [itemSearchQuery, setItemSearchQuery] = useState('');
  const [isItemDropdownOpen, setIsItemDropdownOpen] = useState(false);
  const [createItemSheetOpen, setCreateItemSheetOpen] = useState(false);

  // Step 3: Transport & Review & Round-Off & GST
  const [vehicleNo, setVehicleNo] = useState('');
  const [lrNo, setLrNo] = useState('');
  const [transporter, setTransporter] = useState('');
  const [narration, setNarration] = useState('');
  const [roundOffMode, setRoundOffMode] = useState<'auto' | 'manual'>('auto');
  const [manualRoundOffRupees, setManualRoundOffRupees] = useState<number>(0);
  const [gstEditMode, setGstEditMode] = useState<'rates' | 'amount'>('rates');
  const [manualGstRupees, setManualGstRupees] = useState<number>(0);

  // Fetch companies
  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });

  // Fetch existing challan if editing
  const { data: existingChallan } = useQuery({
    queryKey: ['challan', editChallanId],
    queryFn: () => (editChallanId ? api.challans.get(editChallanId) : null),
    enabled: isEditMode,
  });

  // Keep selectedCompanyId synced with header when a specific company is active (unless editing)
  const prevHeaderCompanyRef = React.useRef<string>(currentCompanyId);
  React.useEffect(() => {
    if (!isEditMode && currentCompanyId && currentCompanyId !== 'all') {
      if (prevHeaderCompanyRef.current !== currentCompanyId) {
        setSelectedCompanyId(currentCompanyId);
        setSelectedPartyId('');
        setSelectedGodownId('');
        setPartySearch('');
        setItemSearchQuery('');
        setLines([]);
      } else {
        setSelectedCompanyId((prev) => prev || currentCompanyId);
      }
    }
    prevHeaderCompanyRef.current = currentCompanyId;
  }, [currentCompanyId, isEditMode]);

  const challanCompanyId =
    (isEditMode && existingChallan?.companyId) ||
    selectedCompanyId ||
    (currentCompanyId && currentCompanyId !== 'all'
      ? currentCompanyId
      : companies[0]?.id || '');

  const selectedCompany = companies.find((c) => c.id === challanCompanyId);
  const canQueryCompanyData = Boolean(
    challanCompanyId && challanCompanyId !== 'all' && (!isEditMode || Boolean(existingChallan))
  );

  // Fetch parties, stock items, and godowns scoped strictly to the selected challan company
  const { data: parties = [] } = useQuery({
    queryKey: ['parties', challanCompanyId],
    queryFn: () => api.parties.list(challanCompanyId),
    enabled: canQueryCompanyData,
  });

  const { data: stockItems = [] } = useQuery({
    queryKey: ['stock-items', challanCompanyId],
    queryFn: () => api.stock.items.list(challanCompanyId),
    enabled: canQueryCompanyData,
  });

  const { data: godowns = [] } = useQuery({
    queryKey: ['godowns', challanCompanyId],
    queryFn: () => api.godowns.list(challanCompanyId),
    enabled: canQueryCompanyData,
  });

  // Prepopulate form if in edit mode
  React.useEffect(() => {
    if (existingChallan) {
      if (existingChallan.companyId) {
        setSelectedCompanyId(existingChallan.companyId);
      }
      setChallanType(existingChallan.type);
      setDate(existingChallan.date);
      if (existingChallan.godownId) {
        setSelectedGodownId(existingChallan.godownId);
      }
      setSelectedPartyId(existingChallan.partyId);
      setLines(existingChallan.lines || []);
      setVehicleNo(existingChallan.vehicleNo || '');
      setLrNo(existingChallan.lrNo || '');
      setTransporter(existingChallan.transporter || '');
      setNarration(existingChallan.narration || '');
      if (typeof existingChallan.roundOff === 'number' && existingChallan.roundOff !== 0) {
        setRoundOffMode('manual');
        setManualRoundOffRupees(paiseToRupees(existingChallan.roundOff));
      }
    }
  }, [existingChallan]);

  React.useEffect(() => {
    if (!selectedGodownId && godowns.length > 0 && godowns[0]) {
      setSelectedGodownId(godowns[0].id);
    }
  }, [godowns, selectedGodownId]);

  const selectedParty = parties.find((p) => p.id === selectedPartyId);

  const stockMap = React.useMemo(
    () => new Map(stockItems.map((s) => [s.id, s])),
    [stockItems]
  );

  // Filter stock items for searchable typeahead combobox (strictly scoped to challanCompanyId)
  const scopedStockItems = React.useMemo(() => {
    if (!challanCompanyId || challanCompanyId === 'all') return [];
    return stockItems.filter((item) => item.companyId === challanCompanyId);
  }, [stockItems, challanCompanyId]);

  const filteredStockItems = React.useMemo(() => {
    if (!itemSearchQuery.trim()) return scopedStockItems;
    const q = itemSearchQuery.toLowerCase();
    return scopedStockItems.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.partNo?.toLowerCase().includes(q) ?? false) ||
        (item.alias?.toLowerCase().includes(q) ?? false) ||
        (item.group?.toLowerCase().includes(q) ?? false) ||
        (item.hsnCode?.toLowerCase().includes(q) ?? false) ||
        (item.description?.toLowerCase().includes(q) ?? false)
    );
  }, [scopedStockItems, itemSearchQuery]);

  // Auto-Add line item when selected from searchable combobox
  const handleAutoAddStockItem = (item: StockItem) => {
    // When challanType === 'purchase', default to purchaseRate (falling back to rate)
    const defaultRate =
      challanType === 'purchase' && typeof item.purchaseRate === 'number'
        ? item.purchaseRate
        : item.rate;

    const newLine: ChallanLine = {
      itemId: item.id,
      description: item.name,
      itemDescription: item.description || '',
      qty: 1,
      unit: item.unit || 'pcs',
      rate: defaultRate,
      amount: defaultRate * 1,
      hsnCode: item.hsnCode || '8452',
      gstRate: item.gstRate ?? 18,
    };

    setLines((prev) => [...prev, newLine]);
    setItemSearchQuery('');
    setIsItemDropdownOpen(false);
    showToast({ message: `Added ${item.name}`, variant: 'success' });
  };

  // Add custom blank row
  const handleAddBlankRow = () => {
    const newLine: ChallanLine = {
      itemId: '',
      description: 'Custom Item',
      itemDescription: '',
      qty: 1,
      unit: 'pcs',
      rate: 0,
      amount: 0,
      hsnCode: '8452',
      gstRate: 18,
    };
    setLines((prev) => [...prev, newLine]);
  };

  // Update specific line field
  const handleUpdateLine = (idx: number, updates: Partial<ChallanLine>) => {
    if (updates.qty !== undefined || updates.rate !== undefined || updates.gstRate !== undefined) {
      setGstEditMode('rates');
    }
    setLines((prev) =>
      prev.map((l, i) => {
        if (i !== idx) return l;
        const updated = { ...l, ...updates };
        if (updates.qty !== undefined || updates.rate !== undefined) {
          const qty = updated.qty ?? 0;
          const rate = updated.rate ?? 0;
          updated.amount = Math.round(qty * rate);
        }
        return updated;
      })
    );
  };

  const handleRemoveLine = (idx: number) => {
    setGstEditMode('rates');
    setLines((prev) => prev.filter((_, i) => i !== idx));
  };

  // Financial calculations including GST & Round-Off
  const subtotalPaise = lines.reduce((acc, l) => acc + l.amount, 0);
  const lineGstPaise = lines.reduce((acc, l) => {
    const itemGstRate = l.gstRate ?? stockMap.get(l.itemId)?.gstRate ?? 18;
    return acc + Math.round(l.amount * (itemGstRate / 100));
  }, 0);
  const gstPaise =
    gstEditMode === 'amount' ? rupeesToPaise(manualGstRupees) : lineGstPaise;
  const rawTotalPaise = subtotalPaise + gstPaise;
  const autoRoundOffResult = calculateRoundOff(subtotalPaise, gstPaise);
  const effectiveRoundOffPaise =
    roundOffMode === 'auto'
      ? autoRoundOffResult.roundOffPaise
      : rupeesToPaise(manualRoundOffRupees);
  const grandTotalPaise = rawTotalPaise + effectiveRoundOffPaise;

  const applyGstSlabToAllLines = (pct: number) => {
    setGstEditMode('rates');
    setLines((prev) => prev.map((l) => ({ ...l, gstRate: pct })));
  };

  const saveMutation = useMutation({
    mutationFn: async (status: 'draft' | 'queued') => {
      const targetCompanyId = challanCompanyId || selectedParty?.companyId || companies[0]?.id || 'c1';

      // When user entered a manual total GST ₹ amount, convert to equivalent % across taxable lines so print/detail stay consistent
      let finalLines = lines;
      if (gstEditMode === 'amount' && subtotalPaise > 0) {
        const effectiveRate = Number(((gstPaise / subtotalPaise) * 100).toFixed(4));
        finalLines = lines.map((l) => ({ ...l, gstRate: effectiveRate }));
      } else if (gstEditMode === 'amount') {
        finalLines = lines.map((l) => ({ ...l, gstRate: 0 }));
      }

      const payload = {
        companyId: targetCompanyId,
        type: challanType,
        number: existingChallan?.number || '',
        date,
        partyId: selectedPartyId,
        godownId: selectedGodownId,
        lines: finalLines,
        roundOff: effectiveRoundOffPaise,
        vehicleNo: vehicleNo.trim() ? vehicleNo.trim().toUpperCase() : undefined,
        lrNo: lrNo.trim() ? lrNo.trim() : undefined,
        transporter: transporter.trim() ? transporter.trim() : undefined,
        narration: narration.trim() ? narration.trim() : undefined,
        status,
        createdBy: currentUser?.id || 'staff',
      };

      if (isEditMode && editChallanId && api.challans.update) {
        return api.challans.update(editChallanId, payload);
      } else {
        return api.challans.create(payload);
      }
    },
    onSuccess: (savedChallan) => {
      queryClient.invalidateQueries({ queryKey: ['challans'] });
      queryClient.invalidateQueries({ queryKey: ['challan', savedChallan.id] });
      queryClient.invalidateQueries({ queryKey: ['outbox'] });
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-item'] });

      if (isEditMode) {
        showToast({ message: 'Challan updated successfully', variant: 'success' });
        navigate(`/challans/${savedChallan.id}`);
      } else if (savedChallan.status === 'queued') {
        showToast({ message: 'Challan queued for Tally sync', variant: 'success' });
        navigate(`/challans/${savedChallan.id}`);
      } else {
        showToast({ message: 'Challan saved as draft', variant: 'neutral' });
        navigate('/challans');
      }
    },
  });

  const filteredParties = React.useMemo(() => {
    if (!challanCompanyId || challanCompanyId === 'all') return [];
    const q = partySearch.toLowerCase();
    return parties.filter(
      (p) =>
        p.companyId === challanCompanyId &&
        (p.name.toLowerCase().includes(q) || p.city.toLowerCase().includes(q))
    );
  }, [parties, challanCompanyId, partySearch]);

  return (
    <LargeTitleScreen
      title={isEditMode ? 'Edit Challan' : 'New Challan'}
      headerAction={
        <button
          type="button"
          onClick={() => navigate(isEditMode && editChallanId ? `/challans/${editChallanId}` : '/challans')}
          className="text-subhead font-semibold text-accent hover:opacity-80"
        >
          Cancel
        </button>
      }
    >
      {/* 3-Step Progress Indicator */}
      <div className="flex items-center justify-between px-2 py-1 mb-2">
        <div className="flex items-center gap-2">
          <div
            className={`w-7 h-7 rounded-full flex items-center justify-center text-footnote font-bold ${
              step >= 1 ? 'bg-accent text-white' : 'bg-fill text-label-3'
            }`}
          >
            1
          </div>
          <span
            className={`text-footnote font-semibold ${
              step === 1 ? 'text-label' : 'text-label-2'
            }`}
          >
            Party & Type
          </span>
        </div>
        <div className="h-0.5 w-6 bg-separator" />
        <div className="flex items-center gap-2">
          <div
            className={`w-7 h-7 rounded-full flex items-center justify-center text-footnote font-bold ${
              step >= 2 ? 'bg-accent text-white' : 'bg-fill text-label-3'
            }`}
          >
            2
          </div>
          <span
            className={`text-footnote font-semibold ${
              step === 2 ? 'text-label' : 'text-label-2'
            }`}
          >
            Items
          </span>
        </div>
        <div className="h-0.5 w-6 bg-separator" />
        <div className="flex items-center gap-2">
          <div
            className={`w-7 h-7 rounded-full flex items-center justify-center text-footnote font-bold ${
              step >= 3 ? 'bg-accent text-white' : 'bg-fill text-label-3'
            }`}
          >
            3
          </div>
          <span
            className={`text-footnote font-semibold ${
              step === 3 ? 'text-label' : 'text-label-2'
            }`}
          >
            Review
          </span>
        </div>
      </div>

      {/* STEP 1: PARTY & TYPE */}
      {step === 1 && (
        <div className="flex flex-col gap-4 pb-12">
          <InsetGroup title="Challan Classification">
            <div className="p-3">
              <SegmentedControl
                options={[
                  { value: 'delivery', label: 'Delivery' },
                  { value: 'sales', label: 'Sales' },
                  { value: 'purchase', label: 'Purchase' },
                ]}
                value={challanType}
                onChange={(val) => setChallanType(val as typeof challanType)}
              />
            </div>
          </InsetGroup>

          <InsetGroup title="Company, Date & Source Godown">
            {companies.length > 1 && (
              <Row
                title="Company"
                trailing={
                  <select
                    aria-label="Challan Company"
                    disabled={isEditMode}
                    value={challanCompanyId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      if (nextId !== challanCompanyId) {
                        setSelectedCompanyId(nextId);
                        setSelectedPartyId('');
                        setSelectedGodownId('');
                        if (lines.length > 0) {
                          setLines([]);
                          showToast({
                            message: 'Switched company — cleared previous lines',
                            variant: 'neutral',
                          });
                        }
                      }
                    }}
                    className="bg-transparent text-label font-semibold text-subhead text-right focus:outline-none cursor-pointer max-w-[200px] truncate"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                }
              />
            )}
            <Row
              title="Challan Date"
              trailing={
                <input
                  type="date"
                  aria-label="Challan Date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="bg-transparent text-label font-semibold text-subhead text-right focus:outline-none"
                />
              }
            />
            <Row
              title="Godown"
              trailing={
                <select
                  aria-label="Godown"
                  value={selectedGodownId}
                  onChange={(e) => setSelectedGodownId(e.target.value)}
                  className="bg-transparent text-label font-semibold text-subhead text-right focus:outline-none cursor-pointer"
                >
                  {godowns.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              }
            />
          </InsetGroup>

          <InsetGroup title="Select Customer / Vendor">
            <div className="p-3 border-b border-separator/40">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-label-2" />
                <input
                  type="text"
                  aria-label="Search party by name or city"
                  placeholder="Search party by name or city..."
                  value={partySearch}
                  onChange={(e) => setPartySearch(e.target.value)}
                  className="w-full h-10 pl-9 pr-3 bg-fill/40 rounded-xl text-subhead text-label placeholder:text-label-3 focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
            </div>

            <div className="max-h-60 overflow-y-auto divide-y divide-separator/30">
              {filteredParties.map((p) => {
                const isSelected = selectedPartyId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedPartyId(p.id)}
                    className="w-full flex items-center justify-between p-3.5 text-left hover:bg-fill/30 active:bg-fill/50 transition-colors"
                  >
                    <div className="flex flex-col">
                      <span className="text-subhead font-semibold text-label">
                        {p.name}
                      </span>
                      <span className="text-caption text-label-2">
                        {p.city ? `${p.city} · ` : ''}{p.phones?.[0] || 'No phone'}
                      </span>
                    </div>
                    {isSelected && (
                      <Check className="w-5 h-5 text-accent stroke-[2.5]" />
                    )}
                  </button>
                );
              })}
            </div>
          </InsetGroup>

          {selectedParty && (
            <div className="p-3.5 bg-accent-soft/40 border border-accent/20 rounded-xl flex items-center gap-3">
              <UserCheck className="w-5 h-5 text-accent shrink-0" />
              <div className="flex flex-col">
                <span className="text-subhead font-semibold text-label">
                  Selected: {selectedParty.name}
                </span>
                <span className="text-caption text-label-2">
                  Credit Terms: {selectedParty.creditDays} days
                </span>
              </div>
            </div>
          )}

          <Button
            fullWidth
            disabled={!selectedPartyId}
            onClick={() => setStep(2)}
            className="h-12 mt-2"
          >
            Continue to Items
          </Button>
        </div>
      )}

      {/* STEP 2: ITEMS */}
      {step === 2 && (
        <div className="flex flex-col gap-4 pb-12">
          <div className="p-3 bg-fill/40 border border-separator/40 rounded-xl flex items-center justify-between gap-2 flex-wrap text-footnote">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-label capitalize">
                {challanType} Challan
              </span>
              {selectedCompany && (
                <span className="px-2 py-0.5 rounded-md bg-accent/10 text-accent font-semibold text-caption">
                  {selectedCompany.name}
                </span>
              )}
            </div>
            <span className="text-label-2">
              {challanType === 'sales'
                ? 'Deducts stock items from selected godown'
                : 'Showing items from selected company'}
            </span>
          </div>

          {/* Searchable Stock Item Selector / Typeahead Combobox */}
          <InsetGroup title="Search & Add Inventory Items">
            <div className="p-3 flex flex-col gap-2.5">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-label-2" />
                <input
                  type="text"
                  aria-label="Search stock item"
                  placeholder="Search item by name, part #, description, or HSN..."
                  value={itemSearchQuery}
                  onChange={(e) => {
                    setItemSearchQuery(e.target.value);
                    setIsItemDropdownOpen(true);
                  }}
                  onFocus={() => setIsItemDropdownOpen(true)}
                  className="w-full h-11 pl-9 pr-9 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 focus:outline-none focus:ring-2 focus:ring-accent/30"
                />
                {itemSearchQuery && (
                  <button
                    type="button"
                    aria-label="Clear item search"
                    onClick={() => {
                      setItemSearchQuery('');
                      setIsItemDropdownOpen(false);
                    }}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-label-3 hover:text-label"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {/* Typeahead Suggestions Menu */}
              {isItemDropdownOpen && (
                <div className="max-h-64 overflow-y-auto divide-y divide-separator/30 bg-surface rounded-xl border border-separator/50 shadow-md">
                  {filteredStockItems.length === 0 ? (
                    <div className="p-4 text-center flex flex-col items-center gap-2">
                      <span className="text-footnote text-label-2">
                        No stock items found matching &quot;{itemSearchQuery}&quot;
                      </span>
                      <Button
                        type="button"
                        variant="tinted"
                        size="small"
                        onClick={() => {
                          setIsItemDropdownOpen(false);
                          setCreateItemSheetOpen(true);
                        }}
                      >
                        <Plus className="w-3.5 h-3.5 mr-1" />
                        <span>
                          {itemSearchQuery.trim()
                            ? `Create "${itemSearchQuery.trim()}"`
                            : '+ Create New Stock Item'}
                        </span>
                      </Button>
                    </div>
                  ) : (
                    filteredStockItems.map((item) => {
                      const displayRate =
                        challanType === 'purchase' && typeof item.purchaseRate === 'number'
                          ? item.purchaseRate
                          : item.rate;

                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleAutoAddStockItem(item)}
                          className="w-full flex items-center justify-between p-3 text-left hover:bg-fill/40 active:bg-fill/60 transition-colors"
                        >
                          <div className="flex flex-col min-w-0 pr-2">
                            <span className="text-subhead font-semibold text-label truncate">
                              {item.name}
                            </span>
                            {item.description && (
                              <span className="text-caption text-label-2 truncate">
                                {item.description}
                              </span>
                            )}
                            <span className="text-caption text-label-3">
                              {item.group} {item.partNo ? `· Part: ${item.partNo}` : ''} {item.hsnCode ? `· HSN ${item.hsnCode}` : ''}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-footnote font-mono font-semibold text-accent">
                              {formatRate(displayRate)} / {item.unit}
                            </span>
                            <span className="text-caption bg-accent-soft text-accent px-2 py-0.5 rounded-md font-semibold">
                              + Add
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                <Button
                  type="button"
                  variant="plain"
                  size="small"
                  onClick={() => {
                    setIsItemDropdownOpen(false);
                    setCreateItemSheetOpen(true);
                  }}
                  className="text-caption font-semibold text-accent hover:underline flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Create New Stock Item</span>
                </Button>
                <Button
                  type="button"
                  variant="plain"
                  size="small"
                  onClick={handleAddBlankRow}
                  className="text-caption font-semibold text-label-2 hover:underline flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Add Blank Row</span>
                </Button>
              </div>
            </div>
          </InsetGroup>

          {/* Current Lines Added with Editable Qty, Rate, and itemDescription */}
          <InsetGroup title={`Lines Added (${lines.length})`}>
            {lines.length === 0 ? (
              <div className="p-8 text-center text-label-2 text-subhead flex flex-col items-center gap-2">
                <Package className="w-8 h-8 text-label-3" />
                <span>No items added yet. Search and select an item above.</span>
              </div>
            ) : (
              lines.map((line, idx) => (
                <div
                  key={idx}
                  className="p-3.5 border-b last:border-b-0 border-separator/30 flex flex-col gap-2.5"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex flex-col min-w-0 pr-2">
                      <input
                        type="text"
                        aria-label="Item name"
                        value={line.description}
                        onChange={(e) => handleUpdateLine(idx, { description: e.target.value })}
                        className="text-subhead font-semibold text-label bg-transparent focus:outline-none focus:underline"
                        placeholder="Item Description"
                      />
                      <span className="text-caption text-label-2">
                        HSN: {line.hsnCode || '8452'} · GST: {line.gstRate ?? 18}%
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-label="Remove line"
                      onClick={() => handleRemoveLine(idx)}
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-label-3 hover:text-danger hover:bg-danger/10 transition-colors"
                      title="Remove line"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Line Item Notes / Description input */}
                  <input
                    type="text"
                    aria-label="Line item description"
                    placeholder="Line description / notes (optional, e.g. serial #, batch, grade)"
                    value={line.itemDescription || ''}
                    onChange={(e) => handleUpdateLine(idx, { itemDescription: e.target.value })}
                    className="w-full h-8 px-2.5 bg-fill/40 rounded-lg text-footnote text-label placeholder:text-label-3 focus:outline-none focus:ring-1 focus:ring-accent"
                  />

                  {/* Inline Qty, Rate, GST % & Line Total */}
                  <div className="grid grid-cols-4 gap-2 items-center pt-1">
                    <div>
                      <label className="text-[11px] font-semibold text-label-2 block mb-0.5">
                        Qty ({line.unit || 'pcs'})
                      </label>
                      <NumericInput
                        min={0.01}
                        emptyValue={1}
                        aria-label="Quantity"
                        value={line.qty}
                        onValueChange={(val) => handleUpdateLine(idx, { qty: val })}
                        className="w-full h-9 px-2 bg-surface border border-separator/60 rounded-lg text-subhead font-semibold text-label focus:outline-none focus:ring-1 focus:ring-accent"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-label-2 block mb-0.5">
                        Rate (₹)
                      </label>
                      <NumericInput
                        min={0}
                        emptyValue={0}
                        aria-label="Rate"
                        value={paiseToRupees(line.rate)}
                        onValueChange={(val) => handleUpdateLine(idx, { rate: rupeesToPaise(val) })}
                        className="w-full h-9 px-2 bg-surface border border-separator/60 rounded-lg text-subhead font-semibold text-label focus:outline-none focus:ring-1 focus:ring-accent"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-label-2 block mb-0.5">
                        GST (%)
                      </label>
                      <NumericInput
                        min={0}
                        max={100}
                        emptyValue={0}
                        aria-label="Line GST rate"
                        value={line.gstRate ?? stockMap.get(line.itemId)?.gstRate ?? 18}
                        onValueChange={(val) => handleUpdateLine(idx, { gstRate: val })}
                        className="w-full h-9 px-2 bg-surface border border-separator/60 rounded-lg text-subhead font-semibold text-label focus:outline-none focus:ring-1 focus:ring-accent"
                      />
                    </div>
                    <div className="text-right">
                      <label className="text-[11px] font-semibold text-label-2 block mb-0.5">
                        Line Total
                      </label>
                      <span className="text-subhead font-bold text-label tabular-nums">
                        {formatINR(line.amount)}
                      </span>
                    </div>
                  </div>

                  {/* Quick GST Slab Chips & Editable HSN */}
                  <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
                    <div className="flex items-center gap-1 flex-wrap">
                      {[0, 5, 12, 18, 28].map((pct) => {
                        const activePct = line.gstRate ?? stockMap.get(line.itemId)?.gstRate ?? 18;
                        return (
                          <button
                            key={pct}
                            type="button"
                            onClick={() => handleUpdateLine(idx, { gstRate: pct })}
                            className={`px-2 py-0.5 rounded-md text-[11px] font-semibold transition-colors ${
                              activePct === pct
                                ? 'bg-accent text-white'
                                : 'bg-fill/60 text-label-2 hover:bg-fill'
                            }`}
                          >
                            {pct}%
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-[11px] text-label-3">HSN</span>
                      <input
                        type="text"
                        aria-label="HSN code"
                        value={line.hsnCode || ''}
                        onChange={(e) => handleUpdateLine(idx, { hsnCode: e.target.value })}
                        placeholder="8452"
                        className="w-16 h-7 px-1.5 bg-surface border border-separator/50 rounded-md text-[11px] font-mono text-label text-center focus:outline-none focus:ring-1 focus:ring-accent"
                      />
                    </div>
                  </div>
                </div>
              ))
            )}
          </InsetGroup>

          {lines.length > 0 && (
            <div className="p-4 bg-surface rounded-xl border border-separator/50 flex items-center justify-between">
              <span className="text-subhead font-semibold text-label">
                Subtotal ({lines.reduce((a, b) => a + b.qty, 0)} items)
              </span>
              <span className="text-headline font-bold text-label tabular-nums">
                {formatINR(subtotalPaise)}
              </span>
            </div>
          )}

          <div className="flex gap-3 mt-2">
            <Button
              variant="tinted"
              onClick={() => setStep(1)}
              className="flex-1 h-12"
            >
              Back
            </Button>
            <Button
              disabled={lines.length === 0}
              onClick={() => {
                setLines((prev) =>
                  prev.map((l) => (l.qty > 0 ? l : { ...l, qty: 1, amount: l.rate }))
                );
                setStep(3);
              }}
              className="flex-1 h-12"
            >
              Continue to Review
            </Button>
          </div>
        </div>
      )}

      {/* STEP 3: TRANSPORT & REVIEW */}
      {step === 3 && (
        <div className="flex flex-col gap-4 pb-12">
          <InsetGroup title="Transport & Dispatch Details">
            <Row
              title="Vehicle Number"
              trailing={
                <input
                  type="text"
                  aria-label="Vehicle Number"
                  placeholder="e.g. PB-10-CZ-8821"
                  value={vehicleNo}
                  onChange={(e) => setVehicleNo(e.target.value)}
                  className="bg-transparent text-label font-semibold text-subhead text-right uppercase focus:outline-none placeholder:normal-case placeholder:text-label-3"
                />
              }
            />
            <Row
              title="LR / Bilty Number"
              trailing={
                <input
                  type="text"
                  aria-label="LR or Bilty Number"
                  placeholder="e.g. LR-99214"
                  value={lrNo}
                  onChange={(e) => setLrNo(e.target.value)}
                  className="bg-transparent text-label font-semibold text-subhead text-right focus:outline-none placeholder:text-label-3"
                />
              }
            />
            <Row
              title="Transporter Name"
              trailing={
                <input
                  type="text"
                  aria-label="Transporter Name"
                  placeholder="e.g. Golden Goods"
                  value={transporter}
                  onChange={(e) => setTransporter(e.target.value)}
                  className="bg-transparent text-label font-semibold text-subhead text-right focus:outline-none placeholder:text-label-3"
                />
              }
            />
            <Row
              title="Remarks / Narration"
              trailing={
                <input
                  type="text"
                  aria-label="Remarks or Narration"
                  placeholder="Optional note"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="bg-transparent text-label text-subhead text-right focus:outline-none placeholder:text-label-3"
                />
              }
            />
          </InsetGroup>

          <InsetGroup title="Challan Summary & Financials">
            <Row
              title="Party"
              trailing={<span className="font-semibold text-label">{selectedParty?.name}</span>}
              subtitle={selectedParty?.city}
            />
            <Row
              title="Challan Type"
              trailing={<span className="font-semibold capitalize text-accent">{challanType} Challan</span>}
            />
            <Row
              title="Items Count"
              trailing={<span className="tabular-nums font-semibold text-label">{lines.length} lines</span>}
            />
            <Row
              title="Taxable Subtotal"
              trailing={<span className="tabular-nums font-mono font-semibold text-label">{formatINR(subtotalPaise)}</span>}
            />
            {/* Editable GST Controls */}
            <div className="p-3.5 border-b border-separator/30 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-col">
                  <span className="text-subhead font-semibold text-label">Calculated GST</span>
                  <span className="text-caption text-label-2">
                    {gstEditMode === 'amount'
                      ? 'Manual GST amount override'
                      : 'Tap a GST % slab or enter custom ₹'}
                  </span>
                </div>
                <span className="tabular-nums font-mono font-semibold text-label">
                  {formatINR(gstPaise)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
                <div className="flex items-center gap-1 flex-wrap">
                  {[0, 5, 12, 18, 28].map((pct) => {
                    const allMatch =
                      gstEditMode === 'rates' &&
                      lines.length > 0 &&
                      lines.every((l) => (l.gstRate ?? stockMap.get(l.itemId)?.gstRate ?? 18) === pct);
                    return (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => applyGstSlabToAllLines(pct)}
                        className={`px-2 py-0.5 rounded-md text-caption font-semibold transition-colors ${
                          allMatch
                            ? 'bg-accent text-white'
                            : 'bg-fill/60 text-label-2 hover:bg-fill'
                        }`}
                      >
                        {pct}%
                      </button>
                    );
                  })}
                </div>

                {gstEditMode === 'amount' ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-caption text-label-2">GST ₹:</span>
                    <NumericInput
                      min={0}
                      emptyValue={0}
                      aria-label="Manual GST amount"
                      value={manualGstRupees}
                      onValueChange={(val) => setManualGstRupees(val)}
                      className="w-24 h-8 px-2 bg-surface border border-separator/60 rounded-lg text-subhead font-mono text-right focus:outline-none focus:ring-1 focus:ring-accent"
                    />
                    <button
                      type="button"
                      onClick={() => setGstEditMode('rates')}
                      className="text-caption font-semibold text-accent hover:underline ml-1"
                    >
                      Auto %
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setManualGstRupees(paiseToRupees(lineGstPaise));
                      setGstEditMode('amount');
                    }}
                    className="text-caption font-semibold text-accent hover:underline"
                  >
                    Enter Custom ₹
                  </button>
                )}
              </div>
            </div>

            {/* Round-Off Adjustment Controls */}
            <div className="p-3.5 border-b border-separator/30 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <div className="flex flex-col">
                  <span className="text-subhead font-semibold text-label">Round-Off Adjustment</span>
                  <span className="text-caption text-label-2">
                    {roundOffMode === 'auto'
                      ? 'Automatic nearest-rupee rounding'
                      : 'Manual rupee adjustment'}
                  </span>
                </div>
                <SegmentedControl
                  options={[
                    { value: 'auto', label: 'Auto' },
                    { value: 'manual', label: 'Manual' },
                  ]}
                  value={roundOffMode}
                  onChange={(val) => {
                    setRoundOffMode(val as 'auto' | 'manual');
                    if (val === 'manual') {
                      setManualRoundOffRupees(paiseToRupees(autoRoundOffResult.roundOffPaise));
                    }
                  }}
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                {roundOffMode === 'manual' ? (
                  <div className="flex items-center gap-2">
                    <span className="text-footnote text-label-2">Adjust ₹:</span>
                    <NumericInput
                      step="0.01"
                      emptyValue={0}
                      aria-label="Manual round-off adjustment"
                      value={manualRoundOffRupees}
                      onValueChange={(val) => setManualRoundOffRupees(val)}
                      className="w-24 h-8 px-2 bg-surface border border-separator/60 rounded-lg text-subhead font-mono text-right focus:outline-none focus:ring-1 focus:ring-accent"
                    />
                  </div>
                ) : (
                  <span className="text-footnote text-label-3">Nearest Rupee Rounding</span>
                )}
                <span className="font-mono font-bold text-subhead text-label tabular-nums">
                  {effectiveRoundOffPaise > 0 ? '+' : ''}{formatINR(effectiveRoundOffPaise, { showDecimals: true })}
                </span>
              </div>
            </div>

            <Row
              title="Grand Total"
              trailing={
                <span className="tabular-nums text-headline font-bold text-accent font-mono">
                  {formatINR(grandTotalPaise)}
                </span>
              }
            />
          </InsetGroup>

          <div className="flex flex-col gap-2.5 mt-2">
            <Button
              fullWidth
              disabled={saveMutation.isPending}
              onClick={() => saveMutation.mutate('queued')}
              className="h-12 flex items-center justify-center gap-2"
            >
              <Truck className="w-5 h-5 stroke-[2.2]" />
              <span>
                {isEditMode
                  ? 'Update & Queue for Tally Sync'
                  : 'Send to Tally (Queue Sync)'}
              </span>
            </Button>

            <div className="flex gap-3">
              <Button
                variant="tinted"
                onClick={() => setStep(2)}
                className="flex-1 h-11"
              >
                Back to Items
              </Button>
              <Button
                variant="tinted"
                disabled={saveMutation.isPending}
                onClick={() => saveMutation.mutate('draft')}
                className="flex-1 h-11"
              >
                {isEditMode ? 'Save Changes as Draft' : 'Save as Draft'}
              </Button>
            </div>
          </div>
        </div>
      )}

      <StockItemEditorSheet
        open={createItemSheetOpen}
        onOpenChange={setCreateItemSheetOpen}
        defaultName={itemSearchQuery.trim()}
        defaultCompanyId={challanCompanyId}
        onSuccess={(createdItem) => {
          handleAutoAddStockItem(createdItem);
        }}
      />
    </LargeTitleScreen>
  );
};
