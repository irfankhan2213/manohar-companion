import React, { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen, Calculator, ChevronDown, Download, FileText, MoreHorizontal,
  Plus, Redo2, Search, Table2, Trash2, Undo2,
} from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  can, computeRowCells, evaluateExpression, exportNotebookToCSV,
  type Notebook, type NotebookColumn, type NotebookRow, type NotebookTable,
} from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { Button } from '../../components/ui/Button.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { useToast } from '../../components/ui/Toast.js';
import { displayNotebookNumber, NotebookTableView } from './NotebookTableView.js';
import { useNotebookDrafts } from './useNotebookDrafts.js';

const field = 'min-h-11 w-full min-w-0 rounded-lg border border-separator bg-surface px-3 text-base text-label';
const menuItem = 'flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-3 text-subhead font-medium text-label outline-none data-[highlighted]:bg-fill';
const editTypes = [
  ['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['party', 'Customer'],
  ['item', 'Stock item'], ['computed', 'Formula'],
] as const;

function defaultColumns(): NotebookColumn[] {
  return [
    { id: 'desc', key: 'desc', title: 'Description', type: 'text' },
    { id: 'qty', key: 'qty', title: 'Qty', type: 'number', total: 'sum' },
    { id: 'rate', key: 'rate', title: 'Rate (₹)', type: 'number' },
    { id: 'total', key: 'total', title: 'Total (₹)', type: 'computed', formula: '{qty} * {rate}', total: 'sum' },
  ];
}

function noteTables(note: Notebook): NotebookTable[] {
  return [
    ...(note.columns.length ? [{ id: 'primary', title: 'Calculation table', columns: note.columns, rows: note.rows }] : []),
    ...(note.tables ?? []),
  ];
}

function insertLine(content: string, line: string) {
  return content ? `${content.trimEnd()}\n${line}` : line;
}

export function NotebookScreen() {
  const { currentCompanyId, currentUser, currentTenant, currentRole } = useAppStore();
  return <NotebookWorkspace
    key={JSON.stringify([currentTenant?.id, currentUser?.id, currentCompanyId])}
    companyId={currentCompanyId}
    tenantId={currentTenant?.id}
    userId={currentUser?.id}
    canEdit={can(currentUser || currentRole, 'notebook.edit')}
  />;
}

type WorkspaceProps = { companyId: string; tenantId?: string; userId?: string; canEdit: boolean };
type RowDraft = { tableId: string; rowId?: string; focusKey?: string; values: Record<string, string> };
type ColumnDraft = { tableId: string; column?: NotebookColumn; title: string; type: NotebookColumn['type']; formula: string; total: NotebookColumn['total'] };

function NotebookWorkspace({ companyId, tenantId, userId, canEdit }: WorkspaceProps) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const { queryKey, drafts, save, flush, removeDraft } = useNotebookDrafts(companyId, userId, tenantId);
  const notesQuery = useQuery({ queryKey, queryFn: () => api.notebooks.list(companyId) });
  const { data: companies = [] } = useQuery({ queryKey: ['companies'], queryFn: api.companies.list });
  const companyNames = new Map(companies.map(company => [company.id, company.name]));

  const [selectedId, setSelectedId] = useState('');
  const [search, setSearch] = useState('');
  const [browse, setBrowse] = useState(false);
  const [view, setView] = useState<'notes' | 'tables' | null>(null);
  const typing = useRef(false);
  const [history, setHistory] = useState<Notebook[]>([]);
  const [future, setFuture] = useState<Notebook[]>([]);
  const [newNote, setNewNote] = useState<{ title: string; withTable: boolean; companyId: string }>();
  const [rowDraft, setRowDraft] = useState<RowDraft>();
  const [tableSettings, setTableSettings] = useState('');
  const [columnDraft, setColumnDraft] = useState<ColumnDraft>();
  const [calculator, setCalculator] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [expression, setExpression] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Notebook>();

  const notes = new Map((notesQuery.data ?? []).map(note => [note.id, note]));
  for (const [id, draft] of drafts) notes.set(id, draft.note);
  const list = [...notes.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const note = notes.get(selectedId) ?? list[0];
  const tables = note ? noteTables(note) : [];
  const activeView = view ?? (tables.length > 0 && !note?.content ? 'tables' : 'notes');
  const draft = note && drafts.get(note.id);
  const filtered = list.filter(item => `${item.title}\n${item.content ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  const rowTable = tables.find(table => table.id === rowDraft?.tableId);
  const settingsTable = tables.find(table => table.id === tableSettings);
  const columnTable = tables.find(table => table.id === columnDraft?.tableId);
  const result = expression.trim() ? evaluateExpression(expression.replace(/,/g, ''), { decimals: 2 }) : null;
  const cashResult = result?.ok ? Number(result.value).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '';

  const deleteMutation = useMutation({
    scope: { id: `notebook-saves:${userId}` },
    mutationFn: async (id: string) => {
      const session = useAppStore.getState();
      if (session.currentUser?.id !== userId || session.currentTenant?.id !== tenantId || !api.notebooks.delete) {
        throw new Error('The notebook session changed');
      }
      return api.notebooks.delete(id);
    },
    onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
    onSuccess: (_response, id) => {
      queryClient.setQueryData<Notebook[]>(queryKey, old => (old ?? []).filter(item => item.id !== id));
      removeDraft(id);
      setConfirmDelete(undefined);
      setSelectedId('');
      setView(null);
      setHistory([]);
      setFuture([]);
      showToast({ message: 'Note deleted' });
    },
    onError: () => showToast({ message: 'Could not delete the note', variant: 'danger' }),
  });

  function selectNote(next: Notebook) {
    if (note) flush(note.id);
    typing.current = false;
    setSelectedId(next.id);
    setView(null);
    setHistory([]);
    setFuture([]);
    setBrowse(false);
  }

  function update(next: Notebook, options: { typing?: boolean } = {}) {
    if (!canEdit || !note) return;
    setSelectedId(note.id);
    if (!options.typing || !typing.current) {
      setHistory(old => [...old.slice(-19), note]);
      setFuture([]);
    }
    typing.current = Boolean(options.typing);
    save({ ...next, updatedAt: new Date().toISOString() }, options.typing);
  }

  function finishTyping(id: string) {
    typing.current = false;
    flush(id);
  }

  function restore(direction: 'undo' | 'redo') {
    const next = (direction === 'undo' ? history : future).at(-1);
    if (!note || !next || next.id !== note.id) return;
    if (direction === 'undo') {
      setHistory(old => old.slice(0, -1));
      setFuture(old => [...old, note]);
    } else {
      setFuture(old => old.slice(0, -1));
      setHistory(old => [...old, note]);
    }
    save({ ...next, updatedAt: new Date().toISOString() });
    showToast({ message: direction === 'undo' ? 'Undone' : 'Redone' });
  }

  function startNote() {
    const target = companyId === 'all' ? (note?.companyId ?? companies[0]?.id ?? '') : companyId;
    setNewNote({ title: '', withTable: false, companyId: target });
  }

  function createNote() {
    if (!newNote?.title.trim() || !newNote.companyId || !userId) return;
    const next: Notebook = {
      id: `nb-${crypto.randomUUID()}`, companyId: newNote.companyId, userId,
      title: newNote.title.trim(), content: '', tables: [],
      columns: newNote.withTable ? defaultColumns() : [], rows: [],
      updatedAt: new Date().toISOString(), updatedBy: userId,
    };
    selectNote(next);
    setView(newNote.withTable ? 'tables' : 'notes');
    save(next);
    setNewNote(undefined);
  }

  function updateTable(table: NotebookTable) {
    if (!note) return;
    update(table.id === 'primary' ? { ...note, columns: table.columns, rows: table.rows } :
      { ...note, tables: (note.tables ?? []).map(existing => existing.id === table.id ? table : existing) });
  }

  function addTable() {
    if (!note) return;
    const columns = defaultColumns();
    if (!note.columns.length) update({ ...note, columns, rows: [] });
    else update({
      ...note, tables: [...(note.tables ?? []), {
        id: crypto.randomUUID(), title: `Calculation table ${tables.length + 1}`, columns, rows: [],
      }],
    });
    setView('tables');
  }

  function openRow(table: NotebookTable, row?: NotebookRow, column?: string) {
    setRowDraft({
      tableId: table.id, rowId: row?.id,
      focusKey: column ?? table.columns.find(col => col.type !== 'computed')?.key,
      values: Object.fromEntries(table.columns.filter(col => col.type !== 'computed').map(col => [col.key, row?.cells[col.key]?.raw ?? ''])),
    });
  }

  function buildRow(table: NotebookTable, current: RowDraft) {
    const existing = table.rows.find(row => row.id === current.rowId);
    const row = { ...existing, id: existing?.id ?? '', cells: { ...existing?.cells } };
    const errors: Record<string, string> = {};
    for (const column of table.columns) {
      if (column.type === 'computed') continue;
      const raw = (current.values[column.key] ?? '').trim();
      const evaluated = column.type === 'number' && raw ? evaluateExpression(raw, { decimals: column.decimals ?? 2 }) : null;
      if (evaluated && !evaluated.ok) errors[column.key] = 'Enter a number or a calculation such as 12 × 450.';
      row.cells[column.key] = { raw, value: evaluated?.ok ? evaluated.value : raw };
    }
    return { row: computeRowCells(table.columns, row), errors };
  }

  const rowPreview = rowTable && rowDraft ? buildRow(rowTable, rowDraft) : null;

  function saveRow(event: React.FormEvent) {
    event.preventDefault();
    if (!rowTable || !rowDraft || !rowPreview || Object.keys(rowPreview.errors).length) return;
    const row = { ...rowPreview.row, id: rowDraft.rowId ?? crypto.randomUUID() };
    updateTable({ ...rowTable, rows: rowDraft.rowId
      ? rowTable.rows.map(existing => existing.id === row.id ? row : existing)
      : [...rowTable.rows, row] });
    setRowDraft(undefined);
    showToast({ message: rowDraft.rowId ? 'Row updated' : 'Row added' });
  }

  function openColumn(table: NotebookTable, column?: NotebookColumn) {
    setTableSettings('');
    setColumnDraft({
      tableId: table.id, column, title: column?.title ?? '', type: column?.type ?? 'number',
      formula: column?.formula ?? '', total: column?.total ?? null,
    });
  }

  function saveColumn(event: React.FormEvent) {
    event.preventDefault();
    if (!columnDraft || !columnTable || !columnDraft.title.trim() || (columnDraft.type === 'computed' && !columnDraft.formula.trim())) return;
    const oldColumn = columnDraft.column;
    const keys = new Set(columnTable.columns.map(column => column.key));
    const base = columnDraft.title.toLowerCase().replace(/[^a-z0-9]/g, '') || 'column';
    let key = base;
    for (let suffix = 2; keys.has(key); suffix++) key = `${base}_${suffix}`;
    const next = {
      ...oldColumn, id: oldColumn?.id ?? crypto.randomUUID(), key: oldColumn?.key ?? key,
      title: columnDraft.title.trim(), type: columnDraft.type, total: columnDraft.total,
      formula: columnDraft.type === 'computed' ? columnDraft.formula.trim() : undefined,
    };
    const columns = oldColumn ? columnTable.columns.map(column => column.id === next.id ? next : column) : [...columnTable.columns, next];
    updateTable({ ...columnTable, columns, rows: columnTable.rows.map(row => computeRowCells(columns, row)) });
    setColumnDraft(undefined);
    setTableSettings(columnTable.id);
  }

  function insertIntoNote(line: string) {
    if (!note) return;
    update({ ...note, content: insertLine(note.content ?? '', line) });
    setView('notes');
  }

  function calculateNote() {
    if (!note) return;
    const content = (note.content ?? '').split('\n').map(line => {
      const match = line.match(/^(.+?)([\d\s.,()+*×÷/-]+)=\s*$/) ?? line.match(/^()([\d\s.,()+*×÷/-]+)\s*=?\s*$/);
      const expr = match?.[2]?.trim();
      if (!expr || !/[+*×÷/-]/.test(expr)) return line;
      const evaluated = evaluateExpression(expr.replace(/,/g, ''), { decimals: 2 });
      return evaluated.ok ? `${match?.[1] ?? ''}${expr} = ${evaluated.value}` : line;
    }).join('\n');
    if (content === (note.content ?? '')) {
      showToast({ message: 'Try a line such as 12 × 450 =' });
      return;
    }
    update({ ...note, content });
  }

  function exportCSV(table: NotebookTable) {
    if (!note) return;
    const url = URL.createObjectURL(new Blob([exportNotebookToCSV({ ...note, columns: table.columns, rows: table.rows })], { type: 'text/csv;charset=utf-8;' }));
    const link = document.createElement('a');
    link.href = url;
    const name = table.id === 'primary' ? note.title : table.title;
    link.download = `${name.trim().replace(/\s+/g, '_') || 'Notebook'}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setExportOpen(false);
    showToast({ message: 'Exported CSV' });
  }

  function renderLibrary() {
    return (
      <div className="min-w-0">
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-label-3" />
          <input className={`${field} pl-9`} type="search" aria-label="Search notes" placeholder="Search notes"
            value={search} onChange={event => setSearch(event.target.value)} />
        </div>
        <div className="mt-3 grid gap-1">
          {notesQuery.isLoading && !list.length ? (
            <p role="status" className="px-2 py-3 text-footnote text-label-2">Loading notes…</p>
          ) : filtered.length ? filtered.map(item => {
            const hasTable = item.columns.length || (item.tables?.length ?? 0);
            const Icon = hasTable ? Table2 : FileText;
            return (
              <button key={item.id} type="button" onClick={() => selectNote(item)} aria-current={item.id === note?.id || undefined}
                className={`flex min-h-12 min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${item.id === note?.id ? 'bg-accent-soft text-accent' : 'text-label hover:bg-fill'}`}>
                <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                <span className="min-w-0">
                  <span className="line-clamp-2 text-subhead font-semibold [overflow-wrap:anywhere]">{item.title || 'Untitled note'}</span>
                  {companyId === 'all' && companyNames.get(item.companyId) && (
                    <span className="block truncate text-footnote text-label-2">{companyNames.get(item.companyId)}</span>
                  )}
                  {companyId !== 'all' && item.content && <span className="block truncate text-footnote text-label-2">{item.content}</span>}
                  {drafts.get(item.id)?.status === 'error' && <span className="block text-footnote text-danger">Unsaved changes</span>}
                </span>
              </button>
            );
          }) : <p className="px-2 py-3 text-footnote text-label-2">{search.trim() ? 'No matching notes.' : 'No notes yet.'}</p>}
        </div>
      </div>
    );
  }

  return (
    <LargeTitleScreen title="Notebook" contentClassName="max-w-[90rem]" headerAction={canEdit && (
      <Button size="small" type="button" onClick={startNote} className="min-h-10 gap-1.5">
        <Plus aria-hidden="true" className="h-4 w-4" /> New note
      </Button>
    )}>
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(12rem,16.5rem)_minmax(0,1fr)]">
        <aside aria-label="Notes" className="workspace-panel hidden min-w-0 p-3 lg:block">
          <h2 className="mb-3 px-1 text-headline font-semibold">Notes</h2>
          {renderLibrary()}
        </aside>
        <div className="grid min-w-0 gap-4">
          <Button variant="tinted" onClick={() => setBrowse(true)} type="button"
            className="min-h-11 w-full justify-between gap-2 lg:hidden">
            <span className="flex min-w-0 items-center gap-2"><BookOpen aria-hidden="true" className="h-4 w-4 shrink-0" /> Browse notes</span>
            <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0" />
          </Button>

          {notesQuery.isError && !note ? (
            <div role="alert" className="workspace-panel p-6 text-center text-subhead">
              <p>Could not load notes.</p>
              <Button variant="tinted" size="small" className="mt-3" onClick={() => void notesQuery.refetch()}>Try again</Button>
            </div>
          ) : !note ? (
            <div className="workspace-panel grid justify-items-center gap-3 px-5 py-16 text-center">
              <BookOpen aria-hidden="true" className="h-6 w-6 text-accent" />
              <h2 className="text-title font-semibold">{notesQuery.isLoading ? 'Loading notes…' : 'No notes yet'}</h2>
              {!notesQuery.isLoading && canEdit && <Button onClick={startNote}>Create a note</Button>}
            </div>
          ) : (
            <>
              <div className="workspace-panel min-w-0 px-4 pt-4 sm:px-5">
                <div className="flex min-w-0 items-start justify-between gap-2">
                  {canEdit ? (
                    <input type="text" aria-label="Note title" value={note.title} placeholder="Untitled note"
                      onChange={event => update({ ...note, title: event.target.value }, { typing: true })}
                      onBlur={() => finishTyping(note.id)}
                      className="min-h-11 min-w-0 flex-1 rounded-md bg-transparent px-0.5 text-[1.35rem] font-semibold tracking-tight text-label" />
                  ) : <h2 className="min-w-0 py-2 text-title font-semibold [overflow-wrap:anywhere]">{note.title}</h2>}
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button type="button" aria-label="Note actions" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-label-2 hover:bg-fill">
                        <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content align="end" sideOffset={6} className="workspace-panel z-50 min-w-44 p-1">
                        <DropdownMenu.Item onSelect={() => tables.length === 1 && tables[0] ? exportCSV(tables[0]) : setExportOpen(true)} disabled={tables.length === 0} className={`${menuItem} data-[disabled]:opacity-40`}>
                          <Download aria-hidden="true" className="h-4 w-4" /> Export CSV
                        </DropdownMenu.Item>
                        {canEdit && api.notebooks.delete && (
                          <DropdownMenu.Item disabled={draft?.status === 'saving'} onSelect={() => setConfirmDelete(note)} className={`${menuItem} text-danger data-[disabled]:opacity-40`}>
                            <Trash2 aria-hidden="true" className="h-4 w-4" /> Delete note
                          </DropdownMenu.Item>
                        )}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
                <div className="mb-2 flex min-h-6 items-center text-footnote text-label-2">
                  <div className="flex items-center gap-2" role="status">
                    {canEdit ? <span className={draft?.status === 'error' ? 'text-danger' : ''}>
                      {draft?.status === 'error' ? 'Changes not saved' : draft ? 'Saving…' : 'Saved'}
                    </span> : <span>View only</span>}
                    {draft?.status === 'error' && <button type="button" className="font-semibold text-accent underline" onClick={() => save(draft.note)}>Retry</button>}
                  </div>
                </div>
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 border-t border-separator">
                  <div role="group" aria-label="Note view" className="flex min-w-0 gap-4">
                    {([['notes', 'Note'], ['tables', 'Tables']] as const).map(([id, label]) => (
                      <button key={id} type="button" onClick={() => setView(id)} aria-pressed={activeView === id}
                        className={`min-h-11 border-b-2 px-1 text-subhead font-semibold transition-colors ${activeView === id ? 'border-accent text-accent' : 'border-transparent text-label-2 hover:text-label'}`}>
                        {label}{id === 'tables' && tables.length > 0 && <span className="ml-1.5 text-footnote font-medium">{tables.length}</span>}
                      </button>
                    ))}
                  </div>
                  {canEdit && (
                    <div className="flex">
                      <button type="button" aria-label="Undo" disabled={!history.length} onClick={() => restore('undo')}
                        className="grid h-11 w-11 place-items-center rounded-lg hover:bg-fill disabled:opacity-30"><Undo2 className="h-4 w-4" /></button>
                      <button type="button" aria-label="Redo" disabled={!future.length} onClick={() => restore('redo')}
                        className="grid h-11 w-11 place-items-center rounded-lg hover:bg-fill disabled:opacity-30"><Redo2 className="h-4 w-4" /></button>
                    </div>
                  )}
                </div>
              </div>

              {activeView === 'notes' ? (
                <section aria-label="Note content" className="workspace-panel min-w-0">
                  {canEdit ? (
                    <>
                      <textarea aria-label="Note text" value={note.content ?? ''} placeholder="Write a note…"
                        onChange={event => update({ ...note, content: event.target.value }, { typing: true })}
                        onBlur={() => finishTyping(note.id)}
                        className="block min-h-52 w-full resize-y rounded-t-[14px] bg-transparent px-4 py-4 text-base leading-relaxed text-label sm:px-5" />
                      <div className="flex flex-wrap items-center gap-2 border-t border-separator px-4 py-3 sm:px-5">
                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger asChild>
                            <Button variant="tinted" size="small" type="button" className="min-h-10 gap-1.5">
                              Insert <ChevronDown aria-hidden="true" className="h-4 w-4" />
                            </Button>
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Portal>
                            <DropdownMenu.Content align="start" sideOffset={6} className="workspace-panel z-50 min-w-40 p-1">
                              <DropdownMenu.Item className={menuItem} onSelect={() => insertIntoNote('• ')}>Bullet</DropdownMenu.Item>
                              <DropdownMenu.Item className={menuItem} onSelect={() => insertIntoNote('☐ ')}>Checklist</DropdownMenu.Item>
                              <DropdownMenu.Item className={menuItem} onSelect={() => insertIntoNote(new Date().toLocaleDateString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }))}>Today’s date</DropdownMenu.Item>
                              <DropdownMenu.Item className={menuItem} onSelect={calculateNote}>Calculate expressions in note</DropdownMenu.Item>
                            </DropdownMenu.Content>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                        <Button variant="tinted" size="small" type="button" className="min-h-10 gap-1.5" onClick={() => setCalculator(true)}>
                          <Calculator aria-hidden="true" className="h-4 w-4" /> Calculator
                        </Button>
                      </div>
                    </>
                  ) : <p className="whitespace-pre-wrap break-words p-5 text-base">{note.content || 'No text in this note.'}</p>}
                </section>
              ) : (
                <div className="grid min-w-0 gap-4">
                  {!tables.length && <div className="workspace-panel px-5 py-9 text-center text-subhead text-label-2">No tables yet.</div>}
                  {tables.map(table => (
                    <NotebookTableView key={table.id} table={table} canEdit={canEdit}
                      onAddRow={() => openRow(table)} onColumns={() => setTableSettings(table.id)}
                      onOpenRow={(id, col) => openRow(table, table.rows.find(row => row.id === id), col)} />
                  ))}
                  {canEdit && (
                    <Button type="button" variant="tinted" onClick={addTable} className="justify-self-start gap-1.5">
                      <Plus aria-hidden="true" className="h-4 w-4" /> Add table
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <Sheet open={browse} onOpenChange={setBrowse} title="Browse notes">
        {renderLibrary()}
      </Sheet>

      <Sheet open={Boolean(newNote)} onOpenChange={open => { if (!open) setNewNote(undefined); }} title="New note">
        {newNote && <form className="grid gap-4" onSubmit={event => { event.preventDefault(); createNote(); }}>
          <label className="grid gap-1 text-subhead font-medium">Title
            <input className={field} autoFocus value={newNote.title} onChange={event => setNewNote({ ...newNote, title: event.target.value })} placeholder="e.g. December orders" />
          </label>
          {companyId === 'all' && (
            <label className="grid gap-1 text-subhead font-medium">Company
              <select className={field} value={newNote.companyId} onChange={event => setNewNote({ ...newNote, companyId: event.target.value })}>
                <option value="" disabled>Choose a company</option>
                {companies.map(company => <option key={company.id} value={company.id}>{company.name}</option>)}
              </select>
            </label>
          )}
          <fieldset className="grid grid-cols-2 gap-2">
            <legend className="mb-2 text-subhead font-medium">Start with</legend>
            {([['Blank note', false], ['Qty × Rate table', true]] as const).map(([label, withTable]) => (
              <label key={label} className={`flex min-h-12 items-center gap-2 rounded-lg border p-2.5 text-subhead ${newNote.withTable === withTable ? 'border-accent bg-accent-soft' : 'border-separator'}`}>
                <input type="radio" name="note-format" className="accent-accent" checked={newNote.withTable === withTable}
                  onChange={() => setNewNote({ ...newNote, withTable })} /> {label}
              </label>
            ))}
          </fieldset>
          <Button type="submit" disabled={!newNote.title.trim() || !newNote.companyId}>Create note</Button>
        </form>}
      </Sheet>

      <Sheet open={Boolean(rowDraft)} onOpenChange={open => { if (!open) setRowDraft(undefined); }}
        title={rowDraft?.rowId ? 'Edit row' : 'Add row'} description={rowTable?.title}>
        {rowDraft && rowTable && rowPreview && (
          <form onSubmit={saveRow} className="grid gap-3">
            {rowTable.columns.filter(column => column.type !== 'computed').map(column => (
              <label key={column.id} className="grid gap-1 text-subhead font-medium">
                {column.title}
                <input className={`${field} ${column.type === 'date' ? 'appearance-none' : ''}`} autoFocus={column.key === rowDraft.focusKey} spellCheck={column.type !== 'number'}
                  type={column.type === 'date' && /^\d{4}-\d{2}-\d{2}$|^$/.test(rowDraft.values[column.key] ?? '') ? 'date' : 'text'}
                  value={rowDraft.values[column.key] ?? ''} aria-invalid={Boolean(rowPreview.errors[column.key])}
                  placeholder={column.type === 'number' ? 'e.g. 12 × 450' : undefined}
                  onFocus={event => { if (event.currentTarget.type === 'text') event.currentTarget.select(); }}
                  onChange={event => setRowDraft({ ...rowDraft, values: { ...rowDraft.values, [column.key]: event.target.value } })} />
                {rowPreview.errors[column.key] && <span className="text-footnote text-danger">{rowPreview.errors[column.key]}</span>}
              </label>
            ))}
            {rowTable.columns.some(column => column.type === 'computed') && (
              <dl className="divide-y divide-separator rounded-lg bg-accent-soft px-3">
                {rowTable.columns.filter(column => column.type === 'computed').map(column => {
                  const result = rowPreview.row.cells[column.key];
                  return <div key={column.id} className="flex justify-between gap-3 py-2 text-subhead">
                    <dt className="min-w-0 [overflow-wrap:anywhere]">{column.title}</dt>
                    <dd className="min-w-0 text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{result?.error ? 'Check formula' : displayNotebookNumber(result?.value || '—', column.decimals)}</dd>
                  </div>;
                })}
              </dl>
            )}
            <Button type="submit" disabled={Object.keys(rowPreview.errors).length > 0}>Save row</Button>
            {rowDraft.rowId && (
              <button type="button" className="min-h-10 justify-self-center text-subhead font-medium text-danger" onClick={() => {
                updateTable({ ...rowTable, rows: rowTable.rows.filter(row => row.id !== rowDraft.rowId) });
                setRowDraft(undefined);
                showToast({ message: 'Row removed' });
              }}>Remove row</button>
            )}
          </form>
        )}
      </Sheet>

      <Sheet open={Boolean(settingsTable)} onOpenChange={open => { if (!open) setTableSettings(''); }}
        title="Table settings">
        {settingsTable && <div className="grid gap-4">
          {settingsTable.id !== 'primary' && <label className="grid gap-1 text-subhead font-medium">Table name
            <input className={field} defaultValue={settingsTable.title} onBlur={event => {
              const title = event.currentTarget.value.trim();
              if (title && title !== settingsTable.title) updateTable({ ...settingsTable, title });
            }} />
          </label>}
          <div className="grid gap-1">
            {settingsTable.columns.map(column => <button type="button" key={column.id}
              className="flex min-h-11 flex-wrap items-center justify-between gap-1 rounded-lg border border-separator px-3 text-left text-subhead hover:bg-fill"
              onClick={() => openColumn(settingsTable, column)}>
              <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{column.title}</span>
              <span className="text-footnote text-label-2">{editTypes.find(([id]) => id === column.type)?.[1]}</span>
            </button>)}
          </div>
          <Button type="button" variant="tinted" onClick={() => openColumn(settingsTable)}>Add column</Button>
          <button type="button" className="min-h-10 justify-self-center text-subhead font-medium text-danger" onClick={() => {
            if (!note) return;
            update(settingsTable.id === 'primary' ? { ...note, columns: [], rows: [] } :
              { ...note, tables: (note.tables ?? []).filter(table => table.id !== settingsTable.id) });
            setTableSettings('');
            showToast({ message: 'Table removed' });
          }}>Remove table</button>
        </div>}
      </Sheet>

      <Sheet open={Boolean(columnDraft)} onOpenChange={open => { if (!open) {
        setColumnDraft(undefined);
        setTableSettings(columnDraft?.tableId ?? '');
      } }} title={columnDraft?.column ? 'Edit column' : 'Add column'}>
        {columnDraft && columnTable && <form className="grid gap-3" onSubmit={saveColumn}>
          <label className="grid gap-1 text-subhead font-medium">Name
            <input className={field} autoFocus value={columnDraft.title} onChange={event => setColumnDraft({ ...columnDraft, title: event.target.value })} />
          </label>
          <label className="grid gap-1 text-subhead font-medium">Type
            <select className={field} value={columnDraft.type} onChange={event => setColumnDraft({ ...columnDraft, type: event.target.value as NotebookColumn['type'] })}>
              {editTypes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {columnDraft.type === 'computed' && <div className="grid gap-2">
            <label className="grid gap-1 text-subhead font-medium">Formula
              <input className={field} value={columnDraft.formula} onChange={event => setColumnDraft({ ...columnDraft, formula: event.target.value })}
                placeholder="{qty} * {rate}" />
            </label>
            <div className="flex flex-wrap gap-1.5">
              {columnTable.columns.filter(column => column.id !== columnDraft.column?.id).map(column => (
                <Button type="button" size="small" variant="tinted" key={column.id}
                  onClick={() => setColumnDraft({ ...columnDraft, formula: columnDraft.formula + `{${column.key}}` })}>{column.title}</Button>
              ))}
            </div>
          </div>}
          <label className="grid gap-1 text-subhead font-medium">Summary
            <select className={field} value={columnDraft.total ?? ''} onChange={event => setColumnDraft({ ...columnDraft, total: (event.target.value || null) as NotebookColumn['total'] })}>
              <option value="">None</option><option value="sum">Total</option><option value="avg">Average</option>
              <option value="count">Count</option><option value="min">Minimum</option><option value="max">Maximum</option>
            </select>
          </label>
          <Button type="submit" disabled={!columnDraft.title.trim() || (columnDraft.type === 'computed' && !columnDraft.formula.trim())}>Save column</Button>
          {columnDraft.column && columnTable.columns.length > 1 && (
            <button type="button" className="min-h-10 justify-self-center text-subhead font-medium text-danger" onClick={() => {
              const removed = columnDraft.column!;
              const columns = columnTable.columns.filter(column => column.id !== removed.id);
              updateTable({ ...columnTable, columns, rows: columnTable.rows.map(row => {
                const cells = { ...row.cells };
                delete cells[removed.key];
                return computeRowCells(columns, { ...row, cells });
              }) });
              setColumnDraft(undefined);
              setTableSettings(columnTable.id);
            }}>Remove column</button>
          )}
        </form>}
      </Sheet>

      <Sheet open={exportOpen} onOpenChange={setExportOpen} title="Export table as CSV">
        <div className="grid gap-2">
          {tables.map(table => (
            <Button variant="tinted" key={table.id} onClick={() => exportCSV(table)}>{table.title}</Button>
          ))}
        </div>
      </Sheet>

      <Sheet open={calculator} onOpenChange={setCalculator} title="Calculator">
        <div className="grid gap-3">
          <label className="grid gap-1 text-subhead font-medium">Expression
            <input autoFocus className={field} value={expression} onChange={event => setExpression(event.target.value)} placeholder="e.g. 12 × 450" />
          </label>
          <output className="rounded-lg bg-accent-soft p-3 text-title font-semibold text-accent tabular-nums">{cashResult || '—'}</output>
          <Button type="button" disabled={!cashResult} onClick={() => {
            insertIntoNote(`${expression.trim()} = ${cashResult}`);
            setCalculator(false);
            setExpression('');
          }}>Insert result</Button>
        </div>
      </Sheet>

      <Sheet open={Boolean(confirmDelete)} onOpenChange={open => { if (!open && !deleteMutation.isPending) setConfirmDelete(undefined); }}
        title="Delete note?" description={confirmDelete?.title}>
        {confirmDelete && <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="tinted" disabled={deleteMutation.isPending} onClick={() => setConfirmDelete(undefined)}>Cancel</Button>
          <Button type="button" disabled={deleteMutation.isPending} className="!bg-danger" onClick={() => deleteMutation.mutate(confirmDelete.id)}>
            {deleteMutation.isPending ? 'Deleting…' : 'Delete note'}
          </Button>
        </div>}
      </Sheet>
    </LargeTitleScreen>
  );
}
