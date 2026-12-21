import React from 'react';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { Bill, Challan, Company, Party, Task } from '@saas/shared';
type AgentStatus = Awaited<ReturnType<typeof api.agent.status>>;
import {
  resolveSyncStatus,
  getISTDateRangePreset,
  formatSafeFileName,
  getDefaultFinancialYearStart,
} from '../utils/syncStatus.js';
import { httpApiClient } from '../api/http.js';
import { api } from '../api/index.js';
import { useAppStore } from '../app/store.js';
import { ToastProvider } from '../components/ui/Toast.js';
import { CompanyMenu } from '../components/ui/CompanyMenu.js';
import { SettingsScreen } from '../features/settings/SettingsScreen.js';
import { ChallansScreen } from '../features/challans/ChallansScreen.js';
import { CreateChallanScreen } from '../features/challans/CreateChallanScreen.js';
import { ChallanPrintScreen } from '../features/print/ChallanPrintScreen.js';
import { PartyDetailScreen } from '../features/collections/PartyDetailScreen.js';
import { RemindersScreen } from '../features/reminders/RemindersScreen.js';
import { TasksScreen } from '../features/tasks/TasksScreen.js';
import { BalanceSheetScreen } from '../features/reports/BalanceSheetScreen.js';
import { TrialBalanceScreen } from '../features/reports/TrialBalanceScreen.js';
import { SalesRegisterScreen } from '../features/reports/SalesRegisterScreen.js';
import '../i18n/index.js';

const ROUTER_FUTURE = {
  v7_startTransition: true,
  v7_relativeSplatPath: true,
};

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

function renderWithProviders(
  ui: React.ReactElement,
  options: { route?: string; queryClient?: QueryClient } = {}
) {
  const qc = options.queryClient ?? makeQueryClient();
  const route = options.route ?? '/';
  return {
    queryClient: qc,
    ...render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={[route]} future={ROUTER_FUTURE}>
            {ui}
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>
    ),
  };
}

const sampleCompanies: Company[] = [
  {
    id: 'c1',
    tenantId: 'tenant-1',
    name: 'Manohar Traders',
    tallyName: 'Manohar Traders  ',
    financialYear: '2026-27',
    agentStatus: 'online',
    lastSyncedAt: '2026-04-12T10:00:00.000Z',
    gstin: '03AABCM1234K1Z5',
  },
  {
    id: 'c2',
    tenantId: 'tenant-1',
    name: 'Manohar International',
    tallyName: 'Manohar International',
    financialYear: '2025-26',
    agentStatus: 'offline',
    lastSyncedAt: '2026-04-11T10:00:00.000Z',
  },
];

describe('Sync Status & Utility Helpers', () => {
  it('distinguishes PC Agent offline vs TallyPrime offline vs Company not open vs Online', () => {
    // 1. PC Agent offline overrides stale company.agentStatus === 'online'
    const agentOffline: AgentStatus = {
      status: 'offline',
      tallyStatus: 'offline',
      lastSeenAt: '2026-04-12T09:00:00.000Z',
      tallyPort: 25853,
      version: '1.5.0',
      openTallyCompanies: [],
    };
    const r1 = resolveSyncStatus(agentOffline, sampleCompanies, 'c1');
    expect(r1.state).toBe('agent_offline');
    expect(r1.label).toBe('PC Agent Offline');
    expect(r1.pcAgentOnline).toBe(false);
    expect(r1.tallyOnline).toBe(false);

    // 2. PC Agent online, TallyPrime offline with diagnostic error
    const tallyOffline: AgentStatus = {
      ...agentOffline,
      status: 'online',
      tallyStatus: 'offline',
      tallyError: 'Connection refused on port 25853',
    };
    const r2 = resolveSyncStatus(tallyOffline, sampleCompanies, 'c1');
    expect(r2.state).toBe('tally_offline');
    expect(r2.label).toBe('TallyPrime Offline');
    expect(r2.pcAgentOnline).toBe(true);
    expect(r2.tallyOnline).toBe(false);
    expect(r2.detail).toContain('25853');

    // 3. PC Agent & Tally online, selected company not open in Tally
    const notOpen: AgentStatus = {
      ...tallyOffline,
      tallyStatus: 'online',
      tallyError: undefined,
      openTallyCompanies: ['Manohar International'],
    };
    const r3 = resolveSyncStatus(notOpen, sampleCompanies, 'c1');
    expect(r3.state).toBe('company_not_open');
    expect(r3.label).toBe('Not Open in Tally');
    expect(r3.companyOpenInTally).toBe(false);

    // 4. Online when company matches after whitespace normalization
    const online: AgentStatus = {
      ...notOpen,
      openTallyCompanies: ['Manohar Traders'],
    };
    const r4 = resolveSyncStatus(online, sampleCompanies, 'c1');
    expect(r4.state).toBe('online');
    expect(r4.label).toBe('Tally Online');
    expect(r4.companyOpenInTally).toBe(true);
  });

  it('computes IST date presets, safe filenames, and default FY start cleanly', () => {
    const todayPreset = getISTDateRangePreset('today');
    expect(todayPreset.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(todayPreset.startDate).toBe(todayPreset.endDate);

    const monthPreset = getISTDateRangePreset('this_month');
    expect(monthPreset.startDate.endsWith('-01')).toBe(true);
    expect(monthPreset.endDate >= monthPreset.startDate).toBe(true);

    const last30 = getISTDateRangePreset('last_30_days');
    expect(last30.startDate < last30.endDate).toBe(true);

    expect(formatSafeFileName('Statement: M/S. Gupta & Co. / 2026', 'Fallback')).toBe(
      'Statement-M-S-Gupta-Co-2026'
    );
    expect(formatSafeFileName('///', 'Document')).toBe('Document');

    expect(getDefaultFinancialYearStart('2025-26')).toBe('2025');
    expect(getDefaultFinancialYearStart('FY 2026-27')).toBe('2026');
  });
});

describe('HTTP Client Error & 204 Handling', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('extracts structured JSON error message and handles 204 No Content cleanly', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Challan already synced to Tally' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(httpApiClient.challans.retry('ch-1')).rejects.toThrow(
      'Challan already synced to Tally'
    );

    global.fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(httpApiClient.notifications.markAllAsRead('u1')).resolves.toBeUndefined();
  });
});

describe('Frontend Screen Regression Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.getState().setLanguage('en');
    useAppStore.getState().setCompanyId('c1');
    useAppStore.getState().setRole('owner');
    useAppStore.getState().setUser({
      id: 'u1',
      name: 'Rajesh Manohar',
      phone: '+91 98140 11111',
      role: 'owner',
      companyIds: ['c1', 'c2'],
      active: true,
      tenantId: 'tenant-1',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('SettingsScreen separates PC Agent vs TallyPrime status, shows dynamic version, and enforces RBAC on backups', async () => {
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.agent, 'status').mockResolvedValue({
      status: 'online',
      tallyStatus: 'offline',
      tallyError: 'Tally XML Server not responding on port 25853',
      lastSeenAt: '2026-04-12T10:00:00.000Z',
      tallyPort: 25853,
      version: '1.5.0',
      openTallyCompanies: [],
    });

    const { unmount } = renderWithProviders(<SettingsScreen />, { route: '/settings' });

    await waitFor(() => {
      expect(screen.getAllByText('TallyPrime Offline').length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText(/v1\.5\.0/).length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText(/v1\.4\.2/)).not.toBeInTheDocument();
      expect(
        screen.getByText(/Tally XML Server not responding on port 25853/)
      ).toBeInTheDocument();
    });

    // Owner sees JSON export but NOT raw SQLite database backup (dev-only)
    expect(screen.getByText('Download Data Export (JSON)')).toBeInTheDocument();
    expect(screen.queryByText('Download Database Backup (SQLite)')).not.toBeInTheDocument();
    unmount();

    // Non-admin sales role sees neither backup row
    useAppStore.getState().setRole('sales');
    useAppStore.getState().setUser({
      id: 'u2',
      name: 'Sales Staff',
      phone: '+91 98140 22222',
      role: 'sales',
      companyIds: ['c1'],
      active: true,
      tenantId: 'tenant-1',
    });

    renderWithProviders(<SettingsScreen />, { route: '/settings' });
    await waitFor(() => {
      expect(screen.getAllByText('TallyPrime Offline').length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText('Download Data Export (JSON)')).not.toBeInTheDocument();
    expect(screen.queryByText('Download Database Backup (SQLite)')).not.toBeInTheDocument();
  });

  it('CompanyMenu displays accurate Tally offline state and deduplicates selecting current company', async () => {
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.agent, 'status').mockResolvedValue({
      status: 'online',
      tallyStatus: 'offline',
      lastSeenAt: '2026-04-12T10:00:00.000Z',
      tallyPort: 25853,
      version: '1.5.0',
      openTallyCompanies: [],
    });
    const triggerSyncSpy = vi
      .spyOn(api.agent, 'triggerSync')
      .mockResolvedValue({ synced: true } as any);

    renderWithProviders(<CompanyMenu />);

    await waitFor(() => {
      expect(screen.getByText('TallyPrime Offline')).toBeInTheDocument();
    });

    expect(triggerSyncSpy).not.toHaveBeenCalled();
  });

  it('ChallanPrintScreen formats round-off paise accurately and shows error recovery when load fails', async () => {
    const challanWithRoundOff: Challan = {
      id: 'ch-round',
      companyId: 'c1',
      type: 'sales',
      number: 'SC/2026/01',
      date: '2026-04-12',
      partyId: 'p1',
      godownId: 'g1',
      lines: [
        {
          itemId: 'i1',
          description: 'Servo Motor',
          qty: 1,
          unit: 'pcs',
          rate: 10045,
          amount: 10045,
          hsnCode: '8452',
          gstRate: 0,
        },
      ],
      gstAmount: 0,
      roundOff: -45,
      status: 'synced',
      createdBy: 'u1',
    };

    vi.spyOn(api.challans, 'get').mockResolvedValueOnce(challanWithRoundOff);
    vi.spyOn(api.parties, 'get').mockResolvedValueOnce({
      id: 'p1',
      tenantId: 'tenant-1',
      companyId: 'c1',
      name: 'Gupta Garments',
      city: 'Ludhiana',
      phones: ['+91 98140 12345'],
      creditDays: 30,
      remindersPaused: false,
      notes: '',
    });
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.stock.items, 'list').mockResolvedValue([]);

    const { unmount } = renderWithProviders(
      <Routes>
        <Route path="/print/challan/:id" element={<ChallanPrintScreen />} />
      </Routes>,
      { route: '/print/challan/ch-round' }
    );

    await waitFor(() => {
      expect(screen.getByText('(-) ₹0.45')).toBeInTheDocument();
      expect(screen.getByText('₹100.45')).toBeInTheDocument();
      expect(screen.getByText('₹100')).toBeInTheDocument();
    });
    unmount();

    // Error state renders recovery actions instead of infinite Loading
    vi.spyOn(api.challans, 'get').mockRejectedValueOnce(new Error('Network down'));
    renderWithProviders(
      <Routes>
        <Route path="/print/challan/:id" element={<ChallanPrintScreen />} />
      </Routes>,
      { route: '/print/challan/ch-missing' }
    );

    await waitFor(() => {
      expect(screen.getByText('Could not load printable challan.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back to Challans' })).toBeInTheDocument();
    });
  });

  it('ChallansScreen handles legacy delivered status and displays failureReason on failed challans', async () => {
    const challansList: Challan[] = [
      {
        id: 'ch-legacy',
        companyId: 'c1',
        type: 'delivery',
        number: 'DC/147',
        date: '2026-04-10',
        partyId: 'p1',
        godownId: 'g1',
        lines: [
          {
            itemId: 'i1',
            description: 'TAI Machine',
            qty: 2,
            unit: 'pcs',
            rate: 100000,
            amount: 200000,
            hsnCode: '8452',
            gstRate: 0,
          },
        ],
        status: 'delivered' as any,
        createdBy: 'u1',
      },
      {
        id: 'ch-failed',
        companyId: 'c1',
        type: 'sales',
        number: 'SC/148',
        date: '2026-04-11',
        partyId: 'p1',
        godownId: 'g1',
        lines: [
          {
            itemId: 'i1',
            description: 'SV Machine',
            qty: 1,
            unit: 'pcs',
            rate: 150000,
            amount: 150000,
            hsnCode: '8452',
            gstRate: 0,
          },
        ],
        status: 'failed',
        failureReason: 'Stock item SV Machine missing in Tally',
        createdBy: 'u1',
      },
    ];

    vi.spyOn(api.challans, 'list').mockResolvedValue(challansList);
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.parties, 'list').mockResolvedValue([
      {
        id: 'p1',
        tenantId: 'tenant-1',
        companyId: 'c1',
        name: 'Gupta Garments',
        city: 'Ludhiana',
        phones: [],
        creditDays: 30,
        remindersPaused: false,
        notes: '',
      },
    ]);
    vi.spyOn(api.stock.items, 'list').mockResolvedValue([]);
    vi.spyOn(api.tasks, 'list').mockResolvedValue([]);

    renderWithProviders(<ChallansScreen />, { route: '/challans' });

    await waitFor(() => {
      expect(screen.getByText('DC/147')).toBeInTheDocument();
      expect(screen.getByText('Synced')).toBeInTheDocument();
      expect(screen.getByText('Sync failed')).toBeInTheDocument();
      expect(
        screen.getByText('Stock item SV Machine missing in Tally')
      ).toBeInTheDocument();
    });
  });

  it('CreateChallanScreen preserves remaining line state when removing first line and blocks empty line descriptions', async () => {
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.parties, 'list').mockResolvedValue([
      {
        id: 'p1',
        tenantId: 'tenant-1',
        companyId: 'c1',
        name: 'Gupta Garments',
        city: 'Ludhiana',
        phones: ['+91 98140 12345'],
        creditDays: 30,
        remindersPaused: false,
        notes: '',
      },
    ]);
    vi.spyOn(api.godowns, 'list').mockResolvedValue([
      { id: 'g1', companyId: 'c1', name: 'Main Godown' },
    ]);
    vi.spyOn(api.stock.items, 'list').mockResolvedValue([
      {
        id: 'i1',
        companyId: 'c1',
        name: 'First Machine',
        group: 'Machines',
        unit: 'pcs',
        rate: 50000,
        reorderLevel: 2,
      },
      {
        id: 'i2',
        companyId: 'c1',
        name: 'Second Motor',
        group: 'Motors',
        unit: 'pcs',
        rate: 120000,
        reorderLevel: 2,
      },
    ]);

    renderWithProviders(<CreateChallanScreen />, { route: '/challans/new' });

    // Select party on Step 1
    await waitFor(() => {
      expect(screen.getByText('Gupta Garments')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Gupta Garments'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Items' }));

    // Add two items on Step 2
    const searchInput = await screen.findByLabelText('Search stock item');
    fireEvent.focus(searchInput);
    fireEvent.click(await screen.findByText('First Machine'));

    fireEvent.focus(searchInput);
    fireEvent.click(await screen.findByText('Second Motor'));

    // Set second item qty to 5, then remove first line
    const qtyInputs = screen.getAllByLabelText('Quantity') as HTMLInputElement[];
    expect(qtyInputs).toHaveLength(2);
    fireEvent.change(qtyInputs[1]!, { target: { value: '5' } });
    fireEvent.blur(qtyInputs[1]!);

    const removeButtons = screen.getAllByRole('button', { name: 'Remove line' });
    fireEvent.click(removeButtons[0]!);

    // Remaining row should still have Second Motor and qty 5 (not desynced to 1)
    const remainingNameInput = screen.getByLabelText('Item name') as HTMLInputElement;
    const remainingQtyInput = screen.getByLabelText('Quantity') as HTMLInputElement;
    expect(remainingNameInput.value).toBe('Second Motor');
    expect(remainingQtyInput.value).toBe('5');

    // Clearing description blocks proceeding to Step 3
    fireEvent.change(remainingNameInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Review' }));

    await waitFor(() => {
      expect(
        screen.getByText('Each item line must have a description')
      ).toBeInTheDocument();
    });
    // Still on Step 2
    expect(screen.getByRole('button', { name: 'Continue to Review' })).toBeInTheDocument();
  });

  it('PartyDetailScreen does not fire bogus Reminders resumed toast on adding local phone and URL-encodes bill numbers', async () => {
    const sampleParty: Party = {
      id: 'p-1',
      tenantId: 'tenant-1',
      companyId: 'c1',
      name: 'Gupta Garments',
      city: 'Ludhiana',
      phones: ['+91 98140 12345'],
      customPhones: [],
      creditDays: 30,
      remindersPaused: false,
      notes: '',
    };
    const sampleBills: Bill[] = [
      {
        id: 'b-1',
        companyId: 'c1',
        partyId: 'p-1',
        billNo: 'INV/26-27/01&A',
        date: '2026-03-01',
        dueDate: '2026-03-31',
        amount: 500000,
        pending: 500000,
        source: 'tally_bill',
      },
    ];

    vi.spyOn(api.parties, 'get').mockResolvedValue(sampleParty);
    vi.spyOn(api.parties, 'update').mockImplementation(async (_id, updates) => ({
      ...sampleParty,
      ...updates,
    }));
    vi.spyOn(api.bills, 'list').mockResolvedValue(sampleBills);
    vi.spyOn(api.challans, 'list').mockResolvedValue([]);
    vi.spyOn(api.ledger, 'get').mockResolvedValue([]);
    vi.spyOn(api.reminders.replies, 'list').mockResolvedValue([]);
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);

    const LocationProbe: React.FC = () => {
      const loc = useLocation();
      return <div data-testid="loc">{`${loc.pathname}${loc.search}`}</div>;
    };

    renderWithProviders(
      <Routes>
        <Route path="/collections/:partyId" element={<PartyDetailScreen />} />
        <Route path="/print/statement/:partyId" element={<LocationProbe />} />
      </Routes>,
      { route: '/collections/p-1' }
    );

    await waitFor(() => {
      expect(screen.getByText('Gupta Garments')).toBeInTheDocument();
    });

    // Open Details sheet and add a local phone number
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    fireEvent.click(await screen.findByRole('button', { name: /Add Number/i }));
    const phoneInput = screen.getByLabelText('New local contact number');
    fireEvent.change(phoneInput, { target: { value: '+91 98765 00001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(
        screen.getByText('Local contact number added successfully')
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('Reminders resumed')).not.toBeInTheDocument();

    // Close Details sheet via Escape and test Select Bills PDF URL encoding
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /Select Bills PDF/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Generate PDF \(1 Bill\)/i }));

    await waitFor(() => {
      expect(screen.getByTestId('loc').textContent).toBe(
        '/print/statement/p-1?bills=INV%2F26-27%2F01%26A'
      );
    });
  });

  it('RemindersScreen excludes creditors, supports customPhones, and shows accurate overdue Paused count', async () => {
    const partiesList: Party[] = [
      {
        id: 'p-debtor-local',
        tenantId: 'tenant-1',
        companyId: 'c1',
        name: 'Karan Knitwear',
        city: 'Ludhiana',
        partyType: 'debtor',
        phones: [],
        customPhones: ['+91 98140 77777'],
        creditDays: 30,
        remindersPaused: false,
        notes: '',
      },
      {
        id: 'p-creditor',
        tenantId: 'tenant-1',
        companyId: 'c1',
        name: 'Steel Supplier Co',
        city: 'Delhi',
        partyType: 'creditor',
        phones: ['+91 98111 22222'],
        creditDays: 30,
        remindersPaused: false,
        notes: '',
      },
      {
        id: 'p-paused-no-overdue',
        tenantId: 'tenant-1',
        companyId: 'c1',
        name: 'Paused Settled Customer',
        city: 'Amritsar',
        partyType: 'debtor',
        phones: ['+91 98140 33333'],
        creditDays: 30,
        remindersPaused: true,
        notes: '',
      },
    ];
    const billsList: Bill[] = [
      {
        id: 'b-1',
        companyId: 'c1',
        partyId: 'p-debtor-local',
        billNo: 'GST/101',
        date: '2026-01-01',
        dueDate: '2026-01-31',
        amount: 250000,
        pending: 250000,
        source: 'tally_bill',
      },
      {
        id: 'b-creditor',
        companyId: 'c1',
        partyId: 'p-creditor',
        billNo: 'SUP/99',
        date: '2026-01-01',
        dueDate: '2026-01-31',
        amount: 900000,
        pending: 900000,
        source: 'tally_bill',
      },
    ];

    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);
    vi.spyOn(api.parties, 'list').mockResolvedValue(partiesList);
    vi.spyOn(api.bills, 'list').mockResolvedValue(billsList);
    vi.spyOn(api.reminders.replies, 'list').mockResolvedValue([]);
    vi.spyOn(api.reminders.rules, 'get').mockResolvedValue({
      tenantId: 'tenant-1',
      enabled: true,
      whatsappEnabled: true,
      defaultDueDays: 30,
      minAmount: 100000,
      stopWhenPaid: true,
      quietHours: { from: '20:00', to: '09:00', days: [0] },
      steps: [
        { offsetDays: -3, enabled: true, template: 'due_soon' },
        { offsetDays: 0, enabled: true, template: 'due_today' },
      ],
    });
    vi.spyOn(api.users, 'list').mockResolvedValue([]);

    renderWithProviders(<RemindersScreen />, { route: '/reminders' });

    await waitFor(() => {
      expect(screen.getByText('Karan Knitwear')).toBeInTheDocument();
      // Custom local phone is shown when Tally phones is empty
      expect(screen.getByText('+91 98140 77777')).toBeInTheDocument();
    });

    // Creditor must NOT appear in overdue customer reminders
    expect(screen.queryByText('Steel Supplier Co')).not.toBeInTheDocument();
    // Paused tab count should reflect overdue paused accounts (0), not non-overdue paused parties (1)
    expect(screen.getByText('Paused (0)')).toBeInTheDocument();
  });

  it('TasksScreen allows clicking Assigned to Me (0) without snapping back to Assigned by Me', async () => {
    const delegatedTask: Task = {
      id: 't-delegated',
      companyId: 'c1',
      title: 'Inspect dispatch lot',
      assignedToUserId: 'u2',
      assignedByUserId: 'u1',
      status: 'pending',
      priority: 'normal',
      createdAt: '2026-04-12T10:00:00.000Z',
    };

    vi.spyOn(api.tasks, 'list').mockImplementation(async (_cid, filters) => {
      if (filters?.assignedToUserId === 'u1') return [];
      if (filters?.assignedByUserId === 'u1') return [delegatedTask];
      return [];
    });
    vi.spyOn(api.users, 'list').mockResolvedValue([
      {
        id: 'u1',
        tenantId: 'tenant-1',
        name: 'Rajesh Manohar',
        phone: '+91 98140 11111',
        role: 'owner',
        companyIds: ['c1'],
        active: true,
      },
      {
        id: 'u2',
        tenantId: 'tenant-1',
        name: 'Suresh Sales',
        phone: '+91 98140 22222',
        role: 'sales',
        companyIds: ['c1'],
        active: true,
      },
    ]);
    vi.spyOn(api.challans, 'list').mockResolvedValue([]);
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);

    renderWithProviders(<TasksScreen />, { route: '/tasks' });

    // Initial load auto-switches once to Assigned by Me (1)
    await waitFor(() => {
      expect(screen.getByText('Inspect dispatch lot')).toBeInTheDocument();
    });

    // Clicking Assigned to Me (0) must stay there instead of snapping back
    fireEvent.click(screen.getByRole('button', { name: /Assigned to Me \(0\)/i }));

    await waitFor(() => {
      expect(screen.getByText('No tasks assigned to you')).toBeInTheDocument();
    });
    expect(screen.queryByText('Inspect dispatch lot')).not.toBeInTheDocument();
  });

  it('Report screens expose error recovery, aria-expanded, and financial year selector inside LargeTitleScreen', async () => {
    vi.spyOn(api.companies, 'list').mockResolvedValue(sampleCompanies);

    // 1. BalanceSheetScreen error state + Retry
    const bsSpy = vi
      .spyOn(api.reports!, 'balanceSheet')
      .mockRejectedValueOnce(new Error('Server error'));

    const { unmount: unmountBs } = renderWithProviders(<BalanceSheetScreen />, {
      route: '/reports/balance-sheet',
    });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load Balance Sheet.');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
    expect(bsSpy).toHaveBeenCalledTimes(1);
    unmountBs();

    // 2. TrialBalanceScreen aria-expanded group toggle
    vi.spyOn(api.reports!, 'trialBalance').mockResolvedValue({
      companyName: 'Manohar Traders',
      asOfDate: '2026-04-12',
      grandTotalDebit: 100000,
      grandTotalCredit: 100000,
      groups: [
        {
          groupName: 'Sundry Debtors',
          totalDebit: 100000,
          totalCredit: 0,
          ledgers: [{ id: 'l1', name: 'Gupta Garments', debit: 100000, credit: 0 }],
        },
      ],
    } as any);

    const { unmount: unmountTb } = renderWithProviders(<TrialBalanceScreen />, {
      route: '/reports/trial-balance',
    });

    const groupBtn = await screen.findByRole('button', { name: /Sundry Debtors/i });
    expect(groupBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(groupBtn);
    expect(groupBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Gupta Garments')).toBeInTheDocument();
    unmountTb();

    // 3. SalesRegisterScreen FY selector updates query year
    const srSpy = vi.spyOn(api.reports!, 'salesRegister').mockResolvedValue({
      financialYear: '2025-26',
      grandTotal: 500000,
      months: [{ key: '2025-04', label: 'Apr 2025', count: 2, total: 500000 }],
    } as any);

    renderWithProviders(<SalesRegisterScreen />, { route: '/reports/sales-register' });

    const fySelect = await screen.findByLabelText('Financial year');
    fireEvent.change(fySelect, { target: { value: '2025' } });

    await waitFor(() => {
      expect(srSpy).toHaveBeenCalledWith('c1', '2025');
    });
  });
});
