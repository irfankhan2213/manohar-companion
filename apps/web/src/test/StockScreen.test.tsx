import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { StockScreen } from '../features/stock/StockScreen.js';
import { ToastProvider } from '../components/ui/Toast.js';
import { useAppStore } from '../app/store.js';
import { INITIAL_USERS } from '@saas/shared';
import '../i18n/index.js';

describe('StockScreen Component', () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const owner = INITIAL_USERS.find((u) => u.role === 'owner')!;
  useAppStore.getState().setUser(owner);

  const renderComponent = () =>
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <BrowserRouter>
            <StockScreen />
          </BrowserRouter>
        </ToastProvider>
      </QueryClientProvider>
    );

  it('renders stock items with quantities', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('Servo Motor 550W (Direct Drive)')).toBeInTheDocument();
      expect(screen.getByText('Rotary Hook Assembly (Japanese Type)')).toBeInTheDocument();
    });
  });

  it('filters stock items by low stock status', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('Servo Motor 550W (Direct Drive)')).toBeInTheDocument();
    });

    const lowStockTab = screen.getByRole('tab', { name: 'Low Stock' });
    fireEvent.click(lowStockTab);

    await waitFor(() => {
      // Rotary Hook (12 pcs <= reorder 15) is low stock
      expect(screen.getByText('Rotary Hook Assembly (Japanese Type)')).toBeInTheDocument();
    });
  });

  it('renders New Item button and allows opening streamlined create sheet with item description', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('New Item')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('New Item'));

    expect(screen.getByText('New Stock Item')).toBeInTheDocument();
    expect(screen.getByLabelText('Item Description')).toBeInTheDocument();
  });

  it('supports inline Bulk Qty editing and clearing default values via NumericInput', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('Servo Motor 550W (Direct Drive)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Bulk Qty/i }));

    const motorQtyInput = screen.getByLabelText('Quantity for Servo Motor 550W (Direct Drive)');
    // Backspace/clear should preserve empty string cleanly during focus
    fireEvent.focus(motorQtyInput);
    fireEvent.change(motorQtyInput, { target: { value: '' } });
    expect((motorQtyInput as HTMLInputElement).value).toBe('');

    fireEvent.change(motorQtyInput, { target: { value: '88' } });
    fireEvent.blur(motorQtyInput);
    expect(motorQtyInput).toHaveValue(88);

    fireEvent.click(screen.getByRole('button', { name: /Save \(1\)/i }));

    await waitFor(() => {
      expect(screen.getByText(/88 pcs/i)).toBeInTheDocument();
    });
  });
});
