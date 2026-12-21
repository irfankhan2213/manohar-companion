import { Paise } from '@saas/shared';

export interface TallyCompanyInfo {
  name: string;
  tallyName?: string;
  financialYearFrom: string;
  booksFrom: string;
  guid?: string;
}

export interface TallyLedger {
  name: string;
  parent: string;
  openingBalance: Paise;
  closingBalance: Paise;
  billWiseTracking?: boolean;
  phone?: string;
  email?: string;
  gstin?: string;
  creditDays?: number;
  alterId: number;
  isSundryDebtor: boolean;
  isSundryCreditor: boolean;
}

export interface TallyBill {
  partyName: string;
  billNo: string;
  billDate: string;
  dueDate: string;
  openingAmount?: Paise;
  pendingAmount?: Paise;
  isOverdue: boolean;
  daysOverdue: number;
}

export interface TallyStockItem {
  name: string;
  parent?: string;
  partNo?: string;
  closingQty: number;
  baseUnits: string;
  closingRate: Paise;
  closingValue: Paise;
  alterId: number;
}

export interface TallyChallanLine {
  priceKnown?: boolean;
  itemName: string;
  description?: string;
  qty: number;
  unit: string;
  rate: Paise;
  amount: Paise;
}

export interface TallyChallanSync {
  number: string;
  date: string;
  partyName: string;
  type: 'sales' | 'purchase';
  status?: string;
  lines: TallyChallanLine[];
  notes?: string;
  vehicleNo?: string;
  roundOff?: number;
  masterId?: string;
  alterId?: number;
  guid?: string;
}

export interface VoucherManifestItem {
  masterId: string;
  alterId: number;
  voucherNumber: string;
  voucherTypeName?: string;
  date?: string;
  guid?: string;
}

export interface TallySyncVoucher {
  id: string;
  voucherType: string;
  voucherNumber: string;
  date: string;
  partyName?: string;
  amount: number; // paise
  narration?: string;
  alterId?: number;
  masterId?: string;
  isCancelled?: boolean;
  isOptional?: boolean;
  ledgerEntries?: Array<{
    ledger: string;
    amount: number;
    isDebit?: boolean;
    billAllocations?: Array<{ billRef: string; billType: string; amount: number }>;
  }>;
  inventoryEntries?: Array<{ item: string; qty: number; rate: number; amount: number; priceKnown?: boolean; godown?: string; unit?: string }>;
}

export interface TallyGroup {
  name: string;
  parent?: string;
  isAddable?: boolean;
}

export interface TallySyncPayload {
  company: TallyCompanyInfo;
  ledgers: TallyLedger[];
  bills: TallyBill[];
  stockItems: TallyStockItem[];
  challans?: TallyChallanSync[];
  vouchers?: TallySyncVoucher[];
  groups?: TallyGroup[];
  deletedVoucherMasterIds?: string[];
  maxAlterId: number;
  syncedAt: string;
  durationMs: number;
}

export interface CompanySyncConfig {
  companyId: string;
  companyName: string;
  tallyName?: string;
  lastAlterId?: number;
  lastSyncedAt?: string;
  activeVoucherMasterIds?: string[];
  voucherCheckpointPeriod?: string;
}

export interface AgentConfig {
  tallyUrl: string; // e.g. "http://127.0.0.1:9000"
  cloudUrl?: string; // e.g. "https://manohar.evolveexpert.com"
  companyId?: string; // e.g. "c-1793000752410"
  agentSecretKey?: string; // e.g. "dev-agent-secret-key"
  stateFilePath?: string;
  pollIntervalMs?: number;
  mockMode?: boolean;
}

export interface AgentState {
  tallyUrl?: string;
  cloudUrl?: string;
  companyId?: string;
  agentSecretKey?: string;
  tenantId?: string;
  companyName?: string;
  companies?: CompanySyncConfig[];
  pairingKey?: string;
  lastAlterId: number;
  lastSyncedAt?: string;
  status: 'online' | 'offline';
  tallyPort?: number;
  pollIntervalMs?: number;
  openTallyCompanies?: string[];
  bundleSha256?: string;
  cloudStatus?: 'connected' | 'disconnected' | 'error';
  lastCloudSyncAt?: string;
  lastSyncStats?: {
    partiesUpdated: number;
    billsUpdated: number;
    stockUpdated: number;
  };
  activeVoucherMasterIds?: string[];
  voucherCheckpointPeriod?: string;
}

export interface VoucherImportResult {
  success: boolean;
  created: number;
  altered: number;
  errors: number;
  message?: string;
}
