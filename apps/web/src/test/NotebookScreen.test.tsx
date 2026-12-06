import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/index.js';
import { useAppStore } from '../app/store.js';
import { ToastProvider } from '../components/ui/Toast.js';
import { NotebookScreen } from '../features/notebook/NotebookScreen.js';
import { resetMockDB } from '../mock/db.js';
import '../i18n/index.js';

describe('NotebookScreen', () => {
  beforeEach(resetMockDB);
  afterEach(() => vi.restoreAllMocks());

  function renderNotebook() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BrowserRouter><NotebookScreen /></BrowserRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  async function visitTables() {
    await screen.findByDisplayValue('Diwali Advance Booking & Material Estimates');
    fireEvent.click(screen.getByRole('button', { name: /^Tables/ }));
  }

  it('opens saved calculation tables and edits a whole row with a live total', async () => {
    renderNotebook();
    await visitTables();
    const cell = await screen.findByRole('button', { name: /Edit Qty, row 1: 20/ });
    fireEvent.click(cell);
    const form = await screen.findByRole('dialog', { name: 'Edit row' });
    const quantity = within(form).getByLabelText('Qty');
    fireEvent.change(quantity, { target: { value: 'not a number' } });
    expect(within(form).getByRole('button', { name: 'Save row' })).toBeDisabled();
    fireEvent.change(quantity, { target: { value: '12*2' } });
    expect(within(form).getByText('1,02,000')).toBeInTheDocument();
    fireEvent.click(within(form).getByRole('button', { name: 'Save row' }));
    expect(await screen.findByRole('button', { name: /Edit Qty, row 1: 24/ })).toBeInTheDocument();
    await waitFor(async () => expect((await api.notebooks.get('nb-1'))?.rows[0]?.cells.qty).toEqual({ raw: '12*2', value: '24' }));
  });

  it('adds a blank row and can undo it', async () => {
    renderNotebook();
    await visitTables();
    fireEvent.click(await screen.findByRole('button', { name: 'Add row' }));
    const form = await screen.findByRole('dialog', { name: 'Add row' });
    expect(within(form).getByLabelText('Qty')).toHaveValue('');
    fireEvent.change(within(form).getByLabelText('Item Description'), { target: { value: 'Test motor' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save row' }));
    expect(await screen.findByText('Row added')).toBeInTheDocument();
    expect(screen.getByText('Test motor')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Undone')).toBeInTheDocument();
    expect(screen.queryByText('Test motor')).not.toBeInTheDocument();
  });

  it('lets an empty account create a blank note without saving a sample', async () => {
    vi.spyOn(api.notebooks, 'list').mockResolvedValue([]);
    const save = vi.spyOn(api.notebooks, 'save');
    renderNotebook();
    expect(await screen.findByRole('heading', { name: 'No notes yet' })).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create a note' }));
    const form = await screen.findByRole('dialog', { name: 'New note' });
    fireEvent.change(within(form).getByLabelText('Title'), { target: { value: 'Dispatch list' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create note' }));
    expect(await screen.findByDisplayValue('Dispatch list')).toBeInTheDocument();
    expect(screen.getByLabelText('Note text')).toHaveValue('');
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ columns: [], rows: [], companyId: 'c1' })));
  });

  it('keeps the newer edit visible while saves finish in order', async () => {
    const original = api.notebooks.save;
    let finishFirst!: () => void;
    const save = vi.spyOn(api.notebooks, 'save').mockImplementationOnce(note => new Promise(resolve => {
      finishFirst = () => { void original(note).then(resolve); };
    }));
    renderNotebook();
    const title = await screen.findByLabelText('Note title');
    fireEvent.change(title, { target: { value: 'First title' } });
    fireEvent.blur(title);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    fireEvent.change(title, { target: { value: 'Latest title' } });
    fireEvent.blur(title);
    expect(title).toHaveValue('Latest title');
    await act(async () => { finishFirst(); });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await screen.findByText('Saved');
    expect(title).toHaveValue('Latest title');
    expect((await api.notebooks.get('nb-1'))?.title).toBe('Latest title');
  });

  it('keeps a failed draft available for retry', async () => {
    vi.spyOn(api.notebooks, 'save').mockRejectedValueOnce(new Error('Offline'));
    renderNotebook();
    const title = await screen.findByLabelText('Note title');
    fireEvent.change(title, { target: { value: 'Retained offline draft' } });
    fireEvent.blur(title);
    expect(await screen.findByText('Changes not saved')).toBeInTheDocument();
    expect(title).toHaveValue('Retained offline draft');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Saved');
    expect((await api.notebooks.get('nb-1'))?.title).toBe('Retained offline draft');
  });

  it('shows existing content to viewers and hides editing actions', async () => {
    const user = useAppStore.getState().currentUser!;
    useAppStore.getState().setUser({ ...user, customPermissions: ['notebook.view'] });
    renderNotebook();
    expect(await screen.findByRole('heading', { name: 'Diwali Advance Booking & Material Estimates' })).toBeInTheDocument();
    expect(screen.getByText('View only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add row' })).not.toBeInTheDocument();
  });

  it('finds a note by search even when only one matches', async () => {
    renderNotebook();
    await screen.findByLabelText('Note title');
    fireEvent.click(screen.getByRole('button', { name: 'Browse notes' }));
    const picker = await screen.findByRole('dialog', { name: 'Browse notes' });
    fireEvent.change(within(picker).getByRole('searchbox'), { target: { value: 'Diwali' } });
    fireEvent.click(within(picker).getByRole('button', { name: /Diwali Advance Booking/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Browse notes' })).not.toBeInTheDocument());
    expect(screen.getByLabelText('Note title')).toHaveValue('Diwali Advance Booking & Material Estimates');
  });
});
