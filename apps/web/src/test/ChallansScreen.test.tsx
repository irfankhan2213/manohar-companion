import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, MemoryRouter, Routes, Route } from 'react-router-dom';
import { ChallansScreen } from '../features/challans/ChallansScreen.js';
import { CreateChallanScreen } from '../features/challans/CreateChallanScreen.js';
import { ChallanPrintScreen } from '../features/print/ChallanPrintScreen.js';
import { ToastProvider } from '../components/ui/Toast.js';
import { useAppStore } from '../app/store.js';
import { mockApiClient } from '../mock/db.js';
import '../i18n/index.js';

describe('ChallansScreen Component', () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const renderComponent = () =>
    render(
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <ChallansScreen />
        </BrowserRouter>
      </QueryClientProvider>
    );

  it('renders seeded challans with voucher numbers and queue statuses', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('DC/042/26-27')).toBeInTheDocument();
      expect(screen.getByText('SC/014/26-27')).toBeInTheDocument();
      expect(screen.getByText('PC/008/26-27')).toBeInTheDocument();
    });

    // Check status badges
    expect(screen.getAllByText('Synced').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Queued').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Sync failed').length).toBeGreaterThan(0);
  });

  it('filters challans by type when tab is clicked', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('DC/042/26-27')).toBeInTheDocument();
    });

    // Switch to Sales tab
    const salesTab = screen.getByRole('tab', { name: 'Sales' });
    fireEvent.click(salesTab);

    await waitFor(() => {
      expect(screen.getByText('SC/014/26-27')).toBeInTheDocument();
      expect(screen.queryByText('DC/042/26-27')).not.toBeInTheDocument();
      expect(screen.queryByText('PC/008/26-27')).not.toBeInTheDocument();
    });
  });

  it('filters challans via search query', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('DC/042/26-27')).toBeInTheDocument();
    });

    const searchInput = screen.getByRole('searchbox', { name: 'Search challans' });
    fireEvent.change(searchInput, { target: { value: 'Bharat' } });

    await waitFor(() => {
      // Bharat Textiles challan
      expect(screen.getByText('SC/014/26-27')).toBeInTheDocument();
      expect(screen.queryByText('PC/008/26-27')).not.toBeInTheDocument();
    });
  });

  it('renders line itemDescription on ChallanPrintScreen', async () => {
    const created = await mockApiClient.challans.create({
      companyId: 'c1',
      partyId: 'p1',
      type: 'delivery',
      number: 'DC/TEST-DESC/1',
      status: 'queued',
      date: '2026-12-01',
      createdBy: 'u1',
      lines: [
        {
          itemId: 'item-1',
          description: 'Servo Motor 550W',
          itemDescription: 'Grade-A Copper Winding',
          qty: 2,
          unit: 'pcs',
          rate: 420000,
          amount: 840000,
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <MemoryRouter initialEntries={[`/print/challan/${created.id}`]}>
            <Routes>
              <Route path="/print/challan/:id" element={<ChallanPrintScreen />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Grade-A Copper Winding')).toBeInTheDocument();
      expect(screen.queryByText(/CGST \(/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/SGST \(/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/GST 18%/i)).not.toBeInTheDocument();
    });
  });

  it('prints quantities with unavailable totals when a Tally line has no price', async () => {
    const created = await mockApiClient.challans.create({
      companyId: 'c1', partyId: 'p1', type: 'delivery', number: 'DC/QTY-ONLY/1',
      status: 'synced', date: '2026-12-01', createdBy: 'tally_sync',
      lines: [{ itemId: 'item-1', description: 'Dispatch item', qty: 2, unit: 'pcs', rate: 0, amount: 0, priceKnown: false }],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <MemoryRouter initialEntries={[`/print/challan/${created.id}`]}>
            <Routes><Route path="/print/challan/:id" element={<ChallanPrintScreen />} /></Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText('Dispatch item')).toBeInTheDocument();
    expect(screen.getByText('Grand Total:').parentElement).toHaveTextContent('Unavailable');
  });

  it('shows only stock items belonging to the selected company in CreateChallanScreen', async () => {
    const companies = await mockApiClient.companies.list();
    expect(companies.length).toBeGreaterThanOrEqual(2);
    const compA = companies[0]!.id;
    const compB = companies[1]!.id;
    const partiesA = await mockApiClient.parties.list(compA);
    expect(partiesA.length).toBeGreaterThan(0);

    await mockApiClient.stock.items.create({
      companyId: compA,
      name: 'Only-Company-A-Widget',
      unit: 'pcs',
      group: 'General',
      rate: 10000,
    });
    await mockApiClient.stock.items.create({
      companyId: compB,
      name: 'Foreign-Company-B-Widget',
      unit: 'pcs',
      group: 'General',
      rate: 20000,
    });

    const prevComp = useAppStore.getState().currentCompanyId;
    useAppStore.getState().setCompanyId(compA);
    const freshClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      render(
        <QueryClientProvider client={freshClient}>
          <ToastProvider>
            <MemoryRouter initialEntries={['/challans/new']}>
              <Routes>
                <Route path="/challans/new" element={<CreateChallanScreen />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>
      );

      await waitFor(() => {
        expect(screen.getByText(partiesA[0]!.name)).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText(partiesA[0]!.name));
      fireEvent.click(screen.getByRole('button', { name: 'Continue to Items' }));

      const searchBox = await screen.findByLabelText('Search stock item');
      fireEvent.focus(searchBox);

      await waitFor(() => {
        expect(screen.getByText('Only-Company-A-Widget')).toBeInTheDocument();
      });
      expect(screen.queryByText('Foreign-Company-B-Widget')).not.toBeInTheDocument();
    } finally {
      useAppStore.getState().setCompanyId(prevComp);
    }
  });
});
