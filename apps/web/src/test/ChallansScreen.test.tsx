import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, MemoryRouter, Routes, Route } from 'react-router-dom';
import { ChallansScreen } from '../features/challans/ChallansScreen.js';
import { ChallanPrintScreen } from '../features/print/ChallanPrintScreen.js';
import { ToastProvider } from '../components/ui/Toast.js';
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
    expect(screen.getAllByText('Updated in Tally').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Waiting for Tally').length).toBeGreaterThan(0);
    expect(screen.getAllByText("Couldn't update").length).toBeGreaterThan(0);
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

    const searchInput = screen.getByPlaceholderText('Search voucher #, party, vehicle...');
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
    });
  });
});
