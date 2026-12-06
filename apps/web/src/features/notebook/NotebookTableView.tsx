import React from 'react';
import { ChevronRight, Columns3, Plus, Table2 } from 'lucide-react';
import { computeColumnTotal, type NotebookTable } from '@saas/shared';
import { Button } from '../../components/ui/Button.js';

type Props = {
  table: NotebookTable;
  canEdit: boolean;
  onAddRow: () => void;
  onOpenRow: (id: string, column?: string) => void;
  onColumns: () => void;
};

export function displayNotebookNumber(value: string, decimals = 2) {
  const number = Number(value.replace(/,/g, ''));
  return value && Number.isFinite(number) ? number.toLocaleString('en-IN', { maximumFractionDigits: decimals }) : value;
}

export function NotebookTableView({ table, canEdit, onAddRow, onOpenRow, onColumns }: Props) {
  const primary = table.id === 'primary';
  const columns = table.columns;
  const totals = columns.flatMap(column => {
    const value = computeColumnTotal(column, table.rows);
    return value === null ? [] : [{ column, value }];
  });
  const minimumWidths = columns.map(column => column.type === 'text' || column.type === 'party' || column.type === 'item' ? 9 : 5.5);
  const gridStyle = {
    '--notebook-grid': minimumWidths.map(width => `minmax(${width}rem, ${width === 9 ? 1.65 : 1}fr)`).join(' '),
    '--notebook-grid-min': `${minimumWidths.reduce((total, width) => total + width, 0)}rem`,
  } as React.CSSProperties;

  return (
    <section aria-labelledby={`title-${table.id}`} className="workspace-panel min-w-0 overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-separator px-4 py-3 sm:px-5">
        <h2 id={`title-${table.id}`} className="flex min-w-0 items-center gap-2 text-headline font-semibold">
          <Table2 aria-hidden="true" className="h-[18px] w-[18px] shrink-0 text-accent" />
          <span className="[overflow-wrap:anywhere]">{table.title}</span>
        </h2>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button variant="tinted" size="small" className="min-h-10 gap-1.5" onClick={onColumns}
              aria-label={primary ? 'Columns' : `Columns for ${table.title}`}>
              <Columns3 aria-hidden="true" className="h-4 w-4" /> Columns
            </Button>
            <Button size="small" className="min-h-10 gap-1.5" onClick={onAddRow}
              aria-label={primary ? 'Add row' : `Add row to ${table.title}`}>
              <Plus aria-hidden="true" className="h-4 w-4" /> Add row
            </Button>
          </div>
        )}
      </header>

      {table.rows.length === 0 ? (
        <p className="px-5 py-9 text-center text-subhead text-label-2">No rows yet.</p>
      ) : (
        <div className="overflow-x-auto" style={gridStyle}>
          <div className="xl:min-w-[var(--notebook-grid-min)]">
            <div aria-hidden="true" className="hidden bg-bg text-footnote font-semibold text-label-2 xl:grid xl:grid-cols-[var(--notebook-grid)]">
              {columns.map(column => <span className={`min-w-0 border-r border-separator/60 px-3 py-2.5 [overflow-wrap:anywhere] last:border-r-0 ${column.type === 'number' || column.type === 'computed' ? 'text-right' : ''}`} key={column.id}>{column.title}</span>)}
            </div>
            <ul aria-label={`${table.title} rows`} className="divide-y divide-separator/70">
              {table.rows.map((row, index) => (
                <li key={row.id} className="relative grid grid-cols-2 gap-x-3 gap-y-1 px-4 py-2.5 even:bg-bg/55 xl:grid-cols-[var(--notebook-grid)] xl:gap-0 xl:p-0">
                  {columns.map((column, columnIndex) => {
                    const cell = row.cells[column.key];
                    const calculated = column.type === 'computed';
                    const numeric = calculated || column.type === 'number';
                    const raw = cell?.value || (!calculated ? cell?.raw : '') || '—';
                    const value = numeric ? displayNotebookNumber(raw, column.decimals) : raw;
                    const className = `flex min-w-0 flex-col gap-0.5 rounded-md p-1.5 text-left xl:min-h-12 xl:justify-center xl:rounded-none xl:border-r xl:border-separator/60 xl:px-3 xl:py-2 xl:last:border-0 ${columnIndex === 0 ? 'col-span-2 font-semibold xl:col-span-1' : ''} ${numeric ? 'tabular-nums xl:items-end xl:text-right' : ''} ${calculated ? 'bg-accent-soft/40' : ''}`;
                    const content = <>
                      <span className="text-caption font-medium text-label-2 xl:sr-only">{column.title}</span>
                      <span className={`break-words text-subhead [overflow-wrap:anywhere] ${cell?.error ? 'text-danger' : ''}`}>
                        {cell?.error ? 'Check formula' : value}
                      </span>
                    </>;
                    return canEdit && !calculated ? (
                      <button key={column.id} type="button" aria-label={`Edit ${column.title}, row ${index + 1}: ${value}`}
                        className={`${className} min-h-11 transition-colors hover:bg-fill focus-visible:-outline-offset-2 ${columnIndex === 0 ? 'pr-8 xl:pr-3' : ''}`}
                        onClick={() => onOpenRow(row.id, column.key)}>
                        {content}
                        {columnIndex === 0 && <ChevronRight aria-hidden="true" className="absolute right-5 top-5 h-4 w-4 text-label-3 xl:hidden" />}
                      </button>
                    ) : <div key={column.id} className={className}>{content}</div>;
                  })}
                  {canEdit && columns.every(column => column.type === 'computed') && (
                    <button type="button" className="min-h-10 text-left text-footnote font-semibold text-accent" onClick={() => onOpenRow(row.id)}>
                      Edit row {index + 1}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {totals.length > 0 && (
        <dl className="flex flex-wrap gap-x-5 gap-y-2 border-t border-separator bg-accent-soft/55 px-5 py-3">
          {totals.map(({ column, value }) => (
            <div key={column.id} className="min-w-0">
              <dt className="text-footnote text-label-2">{column.total === 'sum' ? 'Total' : ({ avg: 'Average', count: 'Count', min: 'Min', max: 'Max' }[column.total || 'avg'])} · {column.title}</dt>
              <dd className="font-semibold text-accent tabular-nums [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
