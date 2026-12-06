import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Notebook } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';

type Draft = { note: Notebook; status: 'saving' | 'error' };

export function useNotebookDrafts(companyId: string, userId: string | undefined, tenantId: string | undefined) {
  const queryClient = useQueryClient();
  const queryKey = ['notebooks', tenantId, companyId, userId] as const;
  const pending = useRef(new Map<string, Draft>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());

  const { mutate } = useMutation({
    scope: { id: `notebook-saves:${userId}` },
    mutationFn: async (note: Notebook) => {
      const { currentUser, currentTenant } = useAppStore.getState();
      if (currentUser?.id !== userId || currentTenant?.id !== tenantId) {
        throw new Error('The notebook session changed');
      }
      return api.notebooks.save(note);
    },
    onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
    onSuccess: (saved, sent) => {
      queryClient.setQueryData<Notebook[]>(queryKey, (existing = []) => [
        saved, ...existing.filter(note => note.id !== saved.id),
      ]);
      if (pending.current.get(sent.id)?.note === sent) {
        pending.current.delete(sent.id);
        setDrafts(new Map(pending.current));
      }
    },
    onError: (_error, sent) => {
      if (pending.current.get(sent.id)?.note === sent) {
        pending.current.set(sent.id, { note: sent, status: 'error' });
        setDrafts(new Map(pending.current));
      }
    },
  });

  const flush = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    timers.current.delete(id);
    const draft = pending.current.get(id);
    if (draft) mutate(draft.note);
  }, [mutate]);

  useEffect(() => {
    const pendingTimers = timers.current;
    return () => { for (const id of pendingTimers.keys()) flush(id); };
  }, [flush]);

  const save = (note: Notebook, debounce = false) => {
    clearTimeout(timers.current.get(note.id));
    timers.current.delete(note.id);
    pending.current.set(note.id, { note, status: 'saving' });
    setDrafts(new Map(pending.current));
    if (debounce) timers.current.set(note.id, setTimeout(() => flush(note.id), 500));
    else mutate(note);
  };

  const removeDraft = (id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    pending.current.delete(id);
    setDrafts(new Map(pending.current));
  };

  return { queryKey, drafts, save, flush, removeDraft };
}
