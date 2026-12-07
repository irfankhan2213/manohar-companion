import { z } from 'zod';

export type Id = string;
export type Paise = number; // integer, 1 rupee = 100 paise
export type ISODate = string; // YYYY-MM-DD
export type ISODateTime = string; // ISO 8601 string

export const RoleSchema = z.enum([
  'dev',
  'owner',
  'admin',
  'accounts',
  'sales',
  'stock_keeper',
  'viewer',
]);
export type Role = z.infer<typeof RoleSchema>;

export const TenantSchema = z.object({
  id: z.string(),
  name: z.string(),
  ownerName: z.string(),
  ownerPhone: z.string(),
  status: z.enum(['active', 'inactive']).default('active'),
  plan: z.string().optional(),
  maxCompanies: z.number().int().optional(),
  maxUsers: z.number().int().optional(),
  trialEndsAt: z.string().optional(),
  isDemo: z.boolean().optional(),
  createdAt: z.string(),
});
export type Tenant = z.infer<typeof TenantSchema>;

export const CompanySchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  name: z.string(),
  tallyName: z.string(),
  financialYear: z.string(),
  gstin: z.string().optional(),
  address: z.string().optional(),
  phone: z.string().optional(),
  lastSyncedAt: z.string(),
  agentStatus: z.enum(['online', 'offline']),
});
export type Company = z.infer<typeof CompanySchema>;

export const UserSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  name: z.string(),
  phone: z.string(),
  pin: z.string().optional(),
  role: RoleSchema,
  customRoleName: z.string().optional(),
  customPermissions: z.array(z.string()).optional(),
  companyIds: z.union([z.array(z.string()), z.literal('all')]),
  active: z.boolean(),
});
export type User = z.infer<typeof UserSchema>;

export const PartySchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  companyId: z.string(),
  name: z.string(),
  city: z.string(),
  phones: z.array(z.string()),
  customPhones: z.array(z.string()).optional().default([]),
  parentGroup: z.string().optional().default('Sundry Debtors'),
  partyType: z.enum(['debtor', 'creditor']).optional().default('debtor'),
  gstin: z.string().optional(),
  creditDays: z.number().int().nonnegative(),
  collectorId: z.string().optional(),
  remindersPaused: z.boolean(),
  notes: z.string(),
  promiseToPay: z.string().optional(),
  closingBalance: z.number().int().optional(),
  billWiseTracking: z.boolean().nullable().optional(),
});
export type Party = z.input<typeof PartySchema>;

export const BillItemSchema = z.object({
  item: z.string(),
  qty: z.number(),
  rate: z.number(),
  amount: z.number(),
  unit: z.string().optional(),
  godown: z.string().optional(),
});
export type BillItem = z.infer<typeof BillItemSchema>;

export const TaxLineEntrySchema = z.object({
  ledger: z.string(),
  amount: z.number(),
  isDebit: z.boolean().optional(),
});
export type TaxLineEntry = z.infer<typeof TaxLineEntrySchema>;

export const BillSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  partyId: z.string(),
  partyName: z.string().optional(),
  billNo: z.string(),
  date: z.string(),
  dueDate: z.string().nullable(),
  dueDays: z.number().int().optional(),
  amount: z.number().int(),
  pending: z.number().int(),
  invoiceAmount: z.number().int().optional(),
  amountKnown: z.boolean().optional(),
  pendingKnown: z.boolean().optional(),
  onAccount: z.boolean().optional(),
  source: z.enum(['tally_bill', 'estimated']),
  items: z.array(BillItemSchema).optional(),
  taxEntries: z.array(TaxLineEntrySchema).optional(),
  gstAmount: z.number().int().optional(),
  narration: z.string().optional(),
  voucherType: z.string().optional(),
});
export type Bill = z.infer<typeof BillSchema>;

export const LedgerLineSchema = z.object({
  date: z.string(),
  particulars: z.string(),
  voucherType: z.string(),
  voucherNo: z.string(),
  debit: z.number().int(),
  credit: z.number().int(),
  items: z.array(BillItemSchema).optional(),
  taxEntries: z.array(TaxLineEntrySchema).optional(),
  gstAmount: z.number().int().optional(),
  narration: z.string().optional(),
});
export type LedgerLine = z.infer<typeof LedgerLineSchema>;

export const GodownSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  name: z.string(),
});
export type Godown = z.infer<typeof GodownSchema>;

export const StockItemSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  name: z.string(),
  partNo: z.string().optional(),
  unit: z.string().min(1),
  group: z.string(),
  rate: z.number().int(),
  purchaseRate: z.number().int().optional(),
  reorderLevel: z.number(),
  alias: z.string().optional(),
  hsnCode: z.string().optional(),
  gstRate: z.number().optional(),
  description: z.string().optional(),
  customValues: z.record(z.string(), z.string()).optional(),
});
export type StockItem = z.infer<typeof StockItemSchema>;

export const StockBalanceSchema = z.object({
  itemId: z.string(),
  godownId: z.string(),
  qty: z.number(),
});
export type StockBalance = z.infer<typeof StockBalanceSchema>;

export const QueueStatusSchema = z.enum(['draft', 'queued', 'synced', 'failed', 'cancelled']);
export type QueueStatus = z.infer<typeof QueueStatusSchema>;
export type ChallanStatus = QueueStatus;

export const ChallanLineSchema = z.object({
  itemId: z.string(),
  description: z.string(),
  itemDescription: z.string().optional(),
  qty: z.number(),
  unit: z.string(),
  rate: z.number().int(),
  amount: z.number().int(),
  priceKnown: z.boolean().optional(),
  hsnCode: z.string().optional(),
  gstRate: z.number().optional(),
});
export type ChallanLine = z.infer<typeof ChallanLineSchema>;

export const ChallanSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  type: z.enum(['sales', 'purchase', 'delivery']),
  number: z.string(),
  date: z.string(),
  partyId: z.string(),
  godownId: z.string().optional(),
  lines: z.array(ChallanLineSchema),
  gstAmount: z.number().int().optional().default(0),
  roundOff: z.number().int().optional().default(0),
  vehicleNo: z.string().optional(),
  lrNo: z.string().optional(),
  transporter: z.string().optional(),
  narration: z.string().optional(),
  status: QueueStatusSchema,
  failureReason: z.string().optional(),
  createdBy: z.string(),
});
export type Challan = z.input<typeof ChallanSchema>;

export const ColumnTypeSchema = z.enum([
  'text',
  'number',
  'date',
  'party',
  'item',
  'computed',
]);
export type ColumnType = z.infer<typeof ColumnTypeSchema>;

export const NotebookColumnSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  type: ColumnTypeSchema,
  decimals: z.number().optional(),
  formula: z.string().optional(),
  total: z.enum(['sum', 'avg', 'count', 'min', 'max']).nullable().optional(),
});
export type NotebookColumn = z.infer<typeof NotebookColumnSchema>;

export const CellSchema = z.object({
  raw: z.string(),
  value: z.string().optional(),
  error: z.string().optional(),
});
export type Cell = z.infer<typeof CellSchema>;

export const NotebookRowSchema = z.object({
  id: z.string(),
  cells: z.record(z.string(), CellSchema),
  linkedPartyId: z.string().optional(),
  linkedItemId: z.string().optional(),
});
export type NotebookRow = z.infer<typeof NotebookRowSchema>;

export const NotebookTableSchema = z.object({
  id: z.string(),
  title: z.string(),
  columns: z.array(NotebookColumnSchema),
  rows: z.array(NotebookRowSchema),
});
export type NotebookTable = z.infer<typeof NotebookTableSchema>;

export const NotebookSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  userId: z.string().optional(),
  title: z.string(),
  content: z.string().optional(),
  tables: z.array(NotebookTableSchema).optional(),
  columns: z.array(NotebookColumnSchema),
  rows: z.array(NotebookRowSchema),
  updatedAt: z.string(),
  updatedBy: z.string(),
});
export type Notebook = z.infer<typeof NotebookSchema>;

export const TemplateKeySchema = z.enum([
  'due_soon',
  'due_today',
  'overdue',
  'payment_received',
]);
export type TemplateKey = z.infer<typeof TemplateKeySchema>;

export const ReminderRuleSchema = z.object({
  tenantId: z.string(),
  enabled: z.boolean(),
  whatsappEnabled: z.boolean().default(false),
  defaultDueDays: z.number().int().default(30),
  steps: z.array(
    z.object({
      offsetDays: z.number(),
      template: TemplateKeySchema,
      enabled: z.boolean(),
    })
  ),
  quietHours: z.object({
    from: z.string(),
    to: z.string(),
    days: z.array(z.number()),
  }),
  minAmount: z.number().int(),
  stopWhenPaid: z.literal(true),
});
export type ReminderRule = z.infer<typeof ReminderRuleSchema>;

export const ReminderMessageSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  partyId: z.string(),
  billId: z.string().optional(),
  template: TemplateKeySchema,
  sentAt: z.string(),
  status: z.enum(['queued', 'sent', 'delivered', 'read', 'failed']),
  failureReason: z.string().optional(),
});
export type ReminderMessage = z.infer<typeof ReminderMessageSchema>;

export const ReplyThreadSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  partyId: z.string(),
  unread: z.number().int(),
  lastCustomerMessageAt: z.string(),
  messages: z.array(
    z.object({
      from: z.enum(['customer', 'us']),
      text: z.string(),
      at: z.string(),
    })
  ),
});
export type ReplyThread = z.infer<typeof ReplyThreadSchema>;

export const ActivityEventSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  companyId: z.string().optional(),
  actorId: z.string(),
  action: z.string(),
  target: z.string(),
  at: z.string(),
  device: z.enum(['iPhone', 'Android', 'Desktop', 'Agent']),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

export const OutboxItemSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  kind: z.enum(['stock_journal', 'stock_item', 'party', 'ledger', 'challan', 'receipt', 'voucher']),
  refId: z.string(),
  status: QueueStatusSchema,
  attempts: z.number().int(),
  lastError: z.string().optional(),
});
export type OutboxItem = z.infer<typeof OutboxItemSchema>;

export const AgentSchema = z.object({
  version: z.string(),
  status: z.enum(['online', 'offline']),
  lastSeenAt: z.string(),
  pairingCode: z.string().optional(),
  pairingExpiresAt: z.string().optional(),
  tallyStatus: z.enum(['online', 'offline']).optional(),
  tallyError: z.string().optional(),
  tallyPort: z.number().optional(),
  openTallyCompanies: z.array(z.string()).optional(),
  agentApiKey: z.string().optional(),
});
export type Agent = z.infer<typeof AgentSchema>;

export const AgingBucketSchema = z.enum([
  'not_due',
  'd1_30',
  'd31_60',
  'd61_90',
  'd90_plus',
]);
export type AgingBucket = z.infer<typeof AgingBucketSchema>;

export const TaskSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  assignedToUserId: z.string(),
  assignedByUserId: z.string(),
  challanId: z.string().optional(),
  photoUrl: z.string().optional(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  priority: z.enum(['normal', 'high', 'urgent']).default('normal'),
  createdAt: z.string(),
  completedAt: z.string().optional(),
});
export type Task = z.infer<typeof TaskSchema>;

export const NotificationSchema = z.object({
  id: z.string(),
  userId: z.string(),
  companyId: z.string(),
  title: z.string(),
  body: z.string(),
  taskId: z.string().optional(),
  challanId: z.string().optional(),
  photoUrl: z.string().optional(),
  read: z.boolean(),
  createdAt: z.string(),
});
export type Notification = z.infer<typeof NotificationSchema>;

export interface TallyVoucherLedgerEntry {
  ledger: string;
  amount: number; // paise
  isDebit?: boolean;
}

export interface TallyVoucherInventoryEntry {
  item: string;
  qty: number;
  rate: number; // paise
  amount: number; // paise
  godown?: string;
  unit?: string;
}

export const TallyVoucherSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  voucherType: z.string(),
  voucherNumber: z.string(),
  date: z.string(),
  partyName: z.string().optional(),
  partyId: z.string().optional(),
  amount: z.number().int(),
  narration: z.string().optional(),
  alterId: z.number().int().optional(),
  masterId: z.string().optional(),
  isCancelled: z.boolean().optional(),
  isOptional: z.boolean().optional(),
  ledgerEntries: z.array(z.any()).optional().default([]),
  inventoryEntries: z.array(z.any()).optional().default([]),
  createdAt: z.string().optional(),
});
export type TallyVoucher = z.infer<typeof TallyVoucherSchema>;

