import React, { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Printer,
  Share2,
  RefreshCw,
  CheckCircle2,
  Clock,
  AlertCircle,
  FileText,
  Plus,
  Camera,
  Upload,
  X,
  XCircle,
  Image as ImageIcon,
  Truck,
  Edit,
} from 'lucide-react';
import { can, formatINR, formatRate, Task, User } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { StatusText } from '../../components/ui/StatusText.js';
import { useToast } from '../../components/ui/Toast.js';
import { SAMPLE_TASK_PHOTO_1, SAMPLE_TASK_PHOTO_2 } from '../../mock/seed.js';
import { compressImageFile } from '../../utils/image.js';
import { resolveSyncStatus } from '../../utils/syncStatus.js';
import { getChallanLineAmount, getChallanTotals, isImportedChallan } from './pricing.js';

export const ChallanDetailScreen: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { currentCompanyId, currentTenant, currentUser, currentRole } = useAppStore();
  const { showToast } = useToast();

  const [taskSheetOpen, setTaskSheetOpen] = useState(false);
  const [lightboxPhoto, setLightboxPhoto] = useState<string | null>(null);

  // Task form state
  const [taskAssigneeId, setTaskAssigneeId] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskNotes, setTaskNotes] = useState('');
  const [taskPhotoUrl, setTaskPhotoUrl] = useState('');

  // Complete Task & Upload Proof state
  const [completingTask, setCompletingTask] = useState<Task | null>(null);
  const [completionPhotoUrl, setCompletionPhotoUrl] = useState('');
  const [completionNote, setCompletionNote] = useState('');

  const { data: challan, isLoading, isError, refetch } = useQuery({
    queryKey: ['challan', id],
    queryFn: () => api.challans.get(id),
    refetchInterval: (query) => {
      // Auto-poll if queued
      return query.state.data?.status === 'queued' ? 1500 : false;
    },
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });

  const { data: agentStatus } = useQuery({
    queryKey: ['agentStatus', currentTenant?.id || 'default'],
    queryFn: () => (api.agent?.status ? api.agent.status() : Promise.resolve(null)),
    enabled: Boolean(challan && (challan.status === 'queued' || challan.status === 'failed')),
    refetchInterval: 10000,
  });

  React.useEffect(() => {
    if (!lightboxPhoto) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxPhoto(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [lightboxPhoto]);

  const { data: party } = useQuery({
    queryKey: ['party', challan?.partyId],
    queryFn: async () => {
      if (!challan?.partyId) return null;
      try {
        return await api.parties.get(challan.partyId);
      } catch {
        return null;
      }
    },
    enabled: !!challan?.partyId,
  });

  const { data: godowns = [] } = useQuery({
    queryKey: ['godowns', currentCompanyId],
    queryFn: () => api.godowns.list(currentCompanyId),
  });

  const { data: stockItems = [] } = useQuery({
    queryKey: ['stock-items', challan?.companyId || currentCompanyId],
    queryFn: () => api.stock.items.list(challan?.companyId || currentCompanyId),
    enabled: !!challan,
  });

  const stockMap = React.useMemo(
    () => new Map(stockItems.map((s) => [s.id, s])),
    [stockItems]
  );

  const { data: rawTasks = [] } = useQuery({
    queryKey: ['tasks', currentCompanyId, id, currentUser?.id],
    queryFn: () =>
      api.tasks.list(currentCompanyId, {
        challanId: id,
      }),
  });

  const tasks = React.useMemo(
    () =>
      currentUser?.id
        ? rawTasks.filter(
            (t) =>
              t.assignedToUserId === currentUser.id ||
              t.assignedByUserId === currentUser.id
          )
        : rawTasks,
    [rawTasks, currentUser?.id]
  );

  const { data: users = [] } = useQuery({
    queryKey: ['users'],
    queryFn: () => api.users.list(),
  });

  React.useEffect(() => {
    if (users.length > 0 && !users.some((u) => u.id === taskAssigneeId)) {
      setTaskAssigneeId(currentUser?.id || users[0]!.id);
    }
  }, [users, taskAssigneeId, currentUser?.id]);

  const userMap = new Map<string, User>(users.map((u) => [u.id, u]));

  const retryMutation = useMutation({
    mutationFn: () => api.challans.retry(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['challan', id] });
      queryClient.invalidateQueries({ queryKey: ['challans'] });
      queryClient.invalidateQueries({ queryKey: ['outbox'] });
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-item'] });
      showToast({
        message:
          challan?.status === 'draft'
            ? 'Draft challan queued for Tally sync'
            : 'Challan sync retried',
        variant: 'success',
      });
    },
    onError: (err: Error) => {
      showToast({
        message: err.message || 'Could not queue challan for Tally sync',
        variant: 'danger',
      });
    },
  });

  const createTaskMutation = useMutation({
    mutationFn: (data: Omit<Task, 'id' | 'createdAt'>) => api.tasks.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
      showToast({
        message: 'Task assigned and notification sent to assignee',
        variant: 'success',
      });
      setTaskSheetOpen(false);
      setTaskTitle('');
      setTaskNotes('');
      setTaskPhotoUrl('');
    },
    onError: (err: Error) => {
      showToast({
        message: err.message || 'Could not assign task',
        variant: 'danger',
      });
    },
  });

  const updateTaskStatusMutation = useMutation({
    mutationFn: ({
      taskId,
      status,
      photoUrl,
      description,
    }: {
      taskId: string;
      status: Task['status'];
      photoUrl?: string;
      description?: string;
    }) => api.tasks.update(taskId, { status, photoUrl, description }),
    onSuccess: (_updated, variables) => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
      setCompletingTask(null);
      setCompletionPhotoUrl('');
      setCompletionNote('');
      showToast({
        message:
          variables.status === 'completed'
            ? 'Task marked completed and assigner notified'
            : 'Task status updated',
        variant: 'success',
      });
    },
    onError: (err: Error) => {
      showToast({
        message: err.message || 'Could not update task status',
        variant: 'danger',
      });
    },
  });

  const cancelChallanMutation = useMutation({
    mutationFn: () => (api.challans.updateStatus ? api.challans.updateStatus(id, 'cancelled') : Promise.resolve(null as any)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['challan', id] });
      queryClient.invalidateQueries({ queryKey: ['challans'] });
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-item'] });
      showToast({
        message:
          challan?.type === 'sales'
            ? 'Challan cancelled and sales stock restored to godown'
            : 'Challan marked as cancelled',
        variant: 'neutral',
      });
    },
    onError: (err: Error) => {
      showToast({
        message: err.message || 'Could not cancel challan',
        variant: 'danger',
      });
    },
  });

  const deleteChallanMutation = useMutation({
    mutationFn: () => {
      if (!api.challans.delete) throw new Error('Deleting challans is unavailable.');
      return api.challans.delete(id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['challans'] });
      queryClient.invalidateQueries({ queryKey: ['party-challans'] });
      queryClient.invalidateQueries({ queryKey: ['outbox'] });
      queryClient.invalidateQueries({ queryKey: ['stock-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-item'] });
      showToast({
        message: 'Challan deleted',
        variant: 'neutral',
      });
      navigate('/challans');
    },
    onError: (error: Error) => showToast({ message: error.message, variant: 'danger' }),
  });

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      compressImageFile(file, setTaskPhotoUrl);
    }
  };

  const handleCompletionFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      compressImageFile(file, setCompletionPhotoUrl);
    }
  };

  const handleConfirmCompleteTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!completingTask) return;
    const mergedDescription = completionNote.trim()
      ? completingTask.description
        ? `${completingTask.description} · Done Note: ${completionNote.trim()}`
        : `Done Note: ${completionNote.trim()}`
      : completingTask.description;

    updateTaskStatusMutation.mutate({
      taskId: completingTask.id,
      status: 'completed',
      photoUrl: completionPhotoUrl || completingTask.photoUrl,
      description: mergedDescription,
    });
  };

  const handleCreateTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskTitle.trim() || !challan) return;

    const resolvedCompanyId =
      challan.companyId || (currentCompanyId !== 'all' ? currentCompanyId : 'c1');

    createTaskMutation.mutate({
      companyId: resolvedCompanyId,
      title: taskTitle.trim(),
      description: taskNotes.trim() || undefined,
      assignedToUserId: taskAssigneeId,
      assignedByUserId: currentUser?.id || 'u1',
      challanId: challan.id,
      photoUrl: taskPhotoUrl || undefined,
      status: 'pending',
      priority: 'normal',
    });
  };

  if (isLoading) {
    return (
      <LargeTitleScreen title="Challan Details">
        <div className="p-8 text-center text-label-2 text-subhead">
          Loading challan details...
        </div>
      </LargeTitleScreen>
    );
  }

  if (isError || !challan) {
    return (
      <LargeTitleScreen title="Challan Details">
        <div className="p-8 text-center text-label-2 text-subhead flex flex-col items-center gap-3">
          <AlertCircle className="w-8 h-8 text-danger" />
          <span>{isError ? 'Could not load challan details' : 'Challan not found'}</span>
          <div className="flex items-center gap-2">
            {isError && (
              <Button variant="tinted" size="small" onClick={() => refetch()}>
                Retry
              </Button>
            )}
            <Button variant="tinted" size="small" onClick={() => navigate('/challans')}>
              Back to Challans
            </Button>
          </div>
        </div>
      </LargeTitleScreen>
    );
  }

  const lines = Array.isArray(challan.lines) ? challan.lines : [];
  const imported = isImportedChallan(challan);
  const challanStatus = challan.status as string;
  const isSyncedLike = challanStatus === 'synced' || challanStatus === 'delivered';
  const challanCompany = companies.find((c) => c.id === challan.companyId);
  const syncInfo = agentStatus
    ? resolveSyncStatus(agentStatus, companies, challan.companyId)
    : null;

  const getLineHsn = (line: (typeof lines)[0]) =>
    line.hsnCode || stockMap.get(line.itemId)?.hsnCode;
  const { roundOff: roundOffPaise, subtotal: subtotalPaise, gst: gstPaise, total: grandTotalPaise } = getChallanTotals(challan);
  const godownName = godowns.find((g) => g.id === challan.godownId)?.name ?? 'Unavailable';

  const handleShareWhatsApp = () => {
    const rawPhone = (party?.phones?.[0] || party?.customPhones?.[0] || '').replace(/\D/g, '');
    const phone = rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;
    const itemSummary = lines.map((l) => `${l.qty}x ${l.description}`).join(', ');
    const text = encodeURIComponent(
      `Hello ${party?.name ?? 'Customer'}, your ${challan.type.toUpperCase()} CHALLAN ${challan.number} dated ${challan.date} has been generated.` +
      (grandTotalPaise === undefined ? '' : ` Total: ${formatINR(grandTotalPaise)}.`) +
      ` Items: ${itemSummary}.` +
      (challan.vehicleNo ? ` Vehicle: ${challan.vehicleNo}.` : '') +
      ` Dispatched from ${challanCompany?.name || 'Manohar Traders'}.`
    );
    window.open(`https://wa.me/${phone}?text=${text}`, '_blank', 'noopener,noreferrer');
  };

  return (
    <LargeTitleScreen
      title={challan.number}
      headerAction={
        <button
          type="button"
          onClick={() => navigate('/challans')}
          className="text-subhead font-semibold text-accent hover:opacity-80"
        >
          Done
        </button>
      }
    >
      {/* Status Hero Card */}
      <div className="bg-surface rounded-ios-card p-4 border border-separator/50 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {isSyncedLike && (
              <CheckCircle2 className="w-5 h-5 text-ok" />
            )}
            {challanStatus === 'queued' && (
              <Clock className="w-5 h-5 text-warn animate-spin" />
            )}
            {challanStatus === 'failed' && (
              <AlertCircle className="w-5 h-5 text-danger" />
            )}
            {challanStatus === 'draft' && (
              <FileText className="w-5 h-5 text-label-2" />
            )}
            {challanStatus === 'cancelled' && (
              <XCircle className="w-5 h-5 text-label-2" />
            )}
            {!isSyncedLike &&
              challanStatus !== 'queued' &&
              challanStatus !== 'failed' &&
              challanStatus !== 'draft' &&
              challanStatus !== 'cancelled' && (
                <FileText className="w-5 h-5 text-label-2" />
              )}
            <span className="text-headline font-bold text-label capitalize">
              {challan.type} Challan
            </span>
          </div>

          <div>
            {isSyncedLike && (
              <StatusText text="Updated in Tally" variant="ok" />
            )}
            {challanStatus === 'queued' && (
              <StatusText text="Waiting for Tally" variant="warn" />
            )}
            {challanStatus === 'failed' && (
              <StatusText text="Couldn't update" variant="danger" />
            )}
            {challanStatus === 'draft' && (
              <StatusText text="Draft" variant="neutral" />
            )}
            {challanStatus === 'cancelled' && (
              <StatusText text="Cancelled" variant="neutral" />
            )}
            {!isSyncedLike &&
              challanStatus !== 'queued' &&
              challanStatus !== 'failed' &&
              challanStatus !== 'draft' &&
              challanStatus !== 'cancelled' && (
                <StatusText text={challanStatus || 'Unknown'} variant="neutral" />
              )}
          </div>
        </div>

        {challanStatus === 'draft' && (
          <div className="flex flex-col gap-2.5 bg-fill/40 p-3 rounded-xl border border-separator/40">
            <span className="text-footnote text-label-2">
              This challan is saved as a local draft and has not been sent to TallyPrime yet.
            </span>
            <Button
              size="small"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
              className="self-start flex items-center gap-1.5"
            >
              <Truck className="w-4 h-4" />
              <span>{retryMutation.isPending ? 'Queueing...' : 'Send Draft to Tally'}</span>
            </Button>
          </div>
        )}

        {challanStatus === 'queued' && (
          <div className="flex flex-col gap-2.5 bg-fill/40 p-3 rounded-xl border border-separator/40">
            <div className="flex items-center justify-between gap-2">
              <span className="text-footnote text-label-2">
                {syncInfo && syncInfo.state !== 'online'
                  ? `${syncInfo.label}: ${syncInfo.detail}`
                  : 'In offline sync queue. It will automatically import once the matching company is open in TallyPrime.'}
              </span>
              <Button
                variant="tinted"
                size="small"
                disabled={retryMutation.isPending}
                onClick={() => retryMutation.mutate()}
                className="shrink-0 flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${retryMutation.isPending ? 'animate-spin' : ''}`} />
                <span>{retryMutation.isPending ? 'Sending...' : 'Sync to Tally Now'}</span>
              </Button>
            </div>
            {challan.failureReason && (
              <span className="text-caption text-danger">
                Notice: {challan.failureReason}
              </span>
            )}
          </div>
        )}

        {challanStatus === 'failed' && (
          <div className="flex flex-col gap-2 bg-danger/10 p-3 rounded-xl">
            <span className="text-footnote font-medium text-danger">
              Sync Error: {challan.failureReason ?? 'Tally connection timeout.'}
            </span>
            {syncInfo && syncInfo.state !== 'online' && (
              <span className="text-caption text-label-2">
                {syncInfo.label}: {syncInfo.detail}
              </span>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="tinted"
                size="small"
                disabled={retryMutation.isPending}
                onClick={() => retryMutation.mutate()}
                className="self-start"
              >
                <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                <span>Retry Sync</span>
              </Button>
              {!imported && can(currentUser || currentRole, 'challan.create') && (
                <Button
                  variant="plain"
                  size="small"
                  onClick={() => navigate(`/challans/${challan.id}/edit`)}
                  className="self-start"
                >
                  <Edit className="w-3.5 h-3.5 mr-1.5" />
                  <span>Edit &amp; Fix</span>
                </Button>
              )}
            </div>
          </div>
        )}

        {isSyncedLike && (
          <span className="text-caption text-label-2">
            Verified in TallyPrime · {challan.type === 'sales' ? 'Godown stock deducted' : 'No godown stock deduction (non-sales challan)'}
          </span>
        )}
      </div>

      {/* Primary Actions: Edit, Print & Share */}
      <div className="grid grid-cols-3 gap-2">
        {!imported && can(currentUser || currentRole, 'challan.create') && (
          <Button
            variant="tinted"
            onClick={() => navigate(`/challans/${challan.id}/edit`)}
            className="h-11 flex items-center justify-center gap-1.5"
          >
            <Edit className="w-4 h-4" />
            <span>Edit</span>
          </Button>
        )}

        <Button
          variant="primary"
          onClick={() => navigate(`/print/challan/${challan.id}`)}
          className="h-11 flex items-center justify-center gap-1.5"
        >
          <Printer className="w-4 h-4" />
          <span>Print PDF</span>
        </Button>

        <Button
          variant="tinted"
          onClick={handleShareWhatsApp}
          className="h-11 flex items-center justify-center gap-1.5 text-[#1B5E20] border-[#C5E1A5] bg-[#E8F5E9]"
        >
          <Share2 className="w-4 h-4" />
          <span>WhatsApp</span>
        </Button>
      </div>

      {/* Secondary Actions: Cancel / Delete */}
      {!imported && can(currentUser || currentRole, 'challan.create') && <div className="flex flex-wrap items-center gap-2">
        {challan.status !== 'cancelled' && (
          <Button
            variant="plain"
            size="small"
            disabled={cancelChallanMutation.isPending}
            onClick={() => cancelChallanMutation.mutate()}
            className="text-caption text-label-2 hover:text-danger border border-separator/50 rounded-xl px-3 py-1.5"
          >
            <XCircle className="w-3.5 h-3.5 mr-1.5" />
            <span>
              {cancelChallanMutation.isPending
                ? 'Cancelling...'
                : challan.type === 'sales'
                  ? 'Cancel Challan & Restore Stock'
                  : 'Cancel Challan'}
            </span>
          </Button>
        )}
        <Button
          variant="plain"
          size="small"
          disabled={deleteChallanMutation.isPending}
          onClick={() => deleteChallanMutation.mutate()}
          className="text-caption text-danger/80 hover:text-danger border border-danger/20 rounded-xl px-3 py-1.5"
        >
          <X className="w-3.5 h-3.5 mr-1" />
          <span>{deleteChallanMutation.isPending ? 'Deleting...' : 'Delete Challan'}</span>
        </Button>
      </div>}

      {/* Consignee / Party Details */}
      <InsetGroup title="Consignee / Party">
        <Row
          title="Party Name"
          trailing={<span className="font-semibold text-label">{party?.name ?? '—'}</span>}
        />
        <Row
          title="City / Station"
          trailing={<span className="text-label">{party?.city ?? '—'}</span>}
        />
        <Row
          title="Phone"
          trailing={<span className="text-label">{party?.phones?.[0] ?? '—'}</span>}
        />
        {party?.gstin && (
          <Row
            title="GSTIN"
            trailing={<span className="font-mono text-label">{party.gstin}</span>}
          />
        )}
      </InsetGroup>

      {/* Dispatch & Transport */}
      <InsetGroup title="Dispatch & Transport">
        <Row
          title="Challan Date"
          trailing={<span className="font-semibold text-label">{challan.date}</span>}
        />
        <Row
          title="Source Godown"
          trailing={<span className="text-label">{godownName}</span>}
        />
        {challan.vehicleNo && (
          <Row
            title="Vehicle Number"
            trailing={
              <span className="font-mono font-bold text-label">
                {challan.vehicleNo}
              </span>
            }
          />
        )}
        {challan.lrNo && (
          <Row
            title="LR / Bilty Number"
            trailing={<span className="font-semibold text-label">{challan.lrNo}</span>}
          />
        )}
        {challan.transporter && (
          <Row
            title="Transporter"
            trailing={<span className="text-label">{challan.transporter}</span>}
          />
        )}
        {challan.narration && (
          <Row
            title="Remarks"
            subtitle={challan.narration}
          />
        )}
      </InsetGroup>

      {/* Items Breakdown */}
      <InsetGroup title={`Items Dispatched (${lines.length})`}>
        {lines.map((line, idx) => {
          const amount = getChallanLineAmount(challan, line);
          const hsn = getLineHsn(line);
          return (
          <div
            key={idx}
            className="p-3.5 flex items-center justify-between border-b last:border-b-0 border-separator/30"
          >
            <div className="flex flex-col min-w-0 pr-3">
              <span className="text-subhead font-semibold text-label">
                {line.description}
              </span>
              {line.itemDescription && (
                <span className="text-caption text-label-2 italic">
                  Note: {line.itemDescription}
                </span>
              )}
              <span className="text-caption text-label-2 tabular-nums">
                {line.qty} {line.unit}{amount === undefined ? '' : ` × ${formatRate(line.rate)}`}{hsn ? ` · HSN ${hsn}` : ''}
              </span>
            </div>
            <span className="text-subhead font-bold text-label tabular-nums">
              {amount === undefined ? 'Unavailable' : formatINR(amount)}
            </span>
          </div>
          );
        })}
        <div className="p-3.5 bg-fill/30 flex flex-col gap-1 border-t border-separator/40 text-footnote">
          <div className="flex items-center justify-between text-label-2">
            <span>Subtotal</span>
            <span className="font-mono font-semibold">{subtotalPaise === undefined ? 'Unavailable' : formatINR(subtotalPaise)}</span>
          </div>
          {gstPaise > 0 && (
            <div className="flex items-center justify-between text-label-2">
              <span>GST</span>
              <span className="font-mono font-semibold">{formatINR(gstPaise)}</span>
            </div>
          )}
          {roundOffPaise !== 0 && (
            <div className="flex items-center justify-between text-label-2">
              <span>Round Off</span>
              <span className="font-mono font-semibold">
                {roundOffPaise > 0 ? '+' : ''}{formatINR(roundOffPaise, { showDecimals: true })}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between text-subhead font-bold text-label pt-1 border-t border-separator/30">
            <span>Grand Total</span>
            <span className="font-mono text-accent">{grandTotalPaise === undefined ? 'Unavailable' : formatINR(grandTotalPaise)}</span>
          </div>
        </div>
      </InsetGroup>

      {/* Assigned Tasks & Photos Section */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2">
            <Camera className="w-4 h-4 text-accent" />
            <span className="text-subhead font-bold uppercase tracking-wider text-label-2">
              Assigned Tasks & Photos ({tasks.length})
            </span>
          </div>
          <Button
            size="small"
            variant="tinted"
            onClick={() => setTaskSheetOpen(true)}
            className="flex items-center gap-1.5 h-8 text-caption"
          >
            <Plus className="w-3.5 h-3.5 stroke-[2.2]" />
            <span>Assign Task</span>
          </Button>
        </div>

        {tasks.length === 0 ? (
          <div className="p-6 bg-surface rounded-ios-card border border-separator/40 text-center flex flex-col items-center justify-center gap-2">
            <FileText className="w-6 h-6 text-label-3" />
            <span className="text-footnote font-semibold text-label">
              No tasks assigned on this challan yet
            </span>
            <span className="text-caption text-label-2">
              Assign dispatch instructions or require photo proof (signed bilty, machine serial).
            </span>
            <Button
              variant="tinted"
              size="small"
              onClick={() => setTaskSheetOpen(true)}
              className="mt-1"
            >
              + Assign First Task
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {tasks.map((task) => {
              const assignee = userMap.get(task.assignedToUserId);
              const isDone = task.status === 'completed';

              return (
                <div
                  key={task.id}
                  className={`bg-surface rounded-ios-card p-4 border border-separator/40 shadow-sm flex flex-col gap-3 ${
                    isDone ? 'opacity-80' : ''
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-full bg-accent/15 text-accent font-bold text-caption flex items-center justify-center">
                        {assignee?.name?.charAt(0) ?? 'U'}
                      </div>
                      <div className="flex flex-col">
                        <span className="text-subhead font-semibold text-label">
                          {assignee?.name ?? 'Assigned Staff'}
                        </span>
                        <span className="text-caption text-label-3">
                          {assignee?.role ? assignee.role.replace('_', ' ').toUpperCase() : 'STAFF'}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {!isDone && (
                        <button
                          type="button"
                          onClick={() => {
                            setCompletingTask(task);
                            setCompletionPhotoUrl(task.photoUrl || '');
                            setCompletionNote('');
                          }}
                          className="px-2.5 py-1 rounded-full text-caption font-semibold bg-accent-soft text-accent hover:bg-accent hover:text-white flex items-center gap-1 transition-colors"
                          title="Upload completion photo and mark done"
                        >
                          <Camera className="w-3.5 h-3.5" />
                          <span>Complete + Photo</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          if (isDone) {
                            updateTaskStatusMutation.mutate({
                              taskId: task.id,
                              status: 'pending',
                            });
                          } else {
                            setCompletingTask(task);
                            setCompletionPhotoUrl(task.photoUrl || '');
                            setCompletionNote('');
                          }
                        }}
                        className={`px-2.5 py-1 rounded-full text-caption font-semibold flex items-center gap-1.5 transition-colors ${
                          isDone
                            ? 'bg-ok/15 text-ok'
                            : 'bg-warn/15 text-warn hover:bg-ok/15 hover:text-ok'
                        }`}
                      >
                        {isDone ? (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Done</span>
                          </>
                        ) : (
                          <>
                            <Clock className="w-3.5 h-3.5" />
                            <span>Pending</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-col gap-0.5">
                    <span className={`text-subhead font-semibold text-label ${isDone ? 'line-through text-label-2' : ''}`}>
                      {task.title}
                    </span>
                    {task.description && (
                      <p className="text-footnote text-label-2">
                        {task.description}
                      </p>
                    )}
                  </div>

                  {/* Attached Photo */}
                  {task.photoUrl && (
                    <div className="pt-1">
                      <button
                        type="button"
                        aria-label="View task attachment photo"
                        onClick={() => setLightboxPhoto(task.photoUrl!)}
                        className="relative block rounded-xl overflow-hidden border border-separator/60 w-fit max-w-[200px] h-28 bg-fill/40 group cursor-pointer shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <img
                          src={task.photoUrl}
                          alt="Task attachment"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                        />
                        <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white gap-1 text-caption font-semibold">
                          <ImageIcon className="w-3.5 h-3.5" />
                          <span>View Photo</span>
                        </div>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Complete Task & Upload Proof Modal */}
      <Sheet
        open={Boolean(completingTask)}
        onOpenChange={(open) => {
          if (!open) setCompletingTask(null);
        }}
        title="Complete Task & Upload Proof"
        description="Attach a completion photo (signed bilty or machine inspection) before marking this task done."
      >
        {completingTask && (
          <form onSubmit={handleConfirmCompleteTask} className="flex flex-col gap-4 py-2">
            <div className="p-3 bg-fill/40 rounded-xl border border-separator/40 flex flex-col gap-1">
              <span className="text-caption uppercase font-bold text-label-3">
                Task Instructions
              </span>
              <span className="text-subhead font-semibold text-label">
                {completingTask.title}
              </span>
              {completingTask.description && (
                <span className="text-footnote text-label-2">
                  {completingTask.description}
                </span>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-footnote font-semibold uppercase text-label-2">
                Completion Photo Proof (Camera / Gallery)
              </label>

              {completionPhotoUrl ? (
                <div className="relative rounded-xl overflow-hidden border border-separator/60 w-fit h-32 bg-fill/40">
                  <img
                    src={completionPhotoUrl}
                    alt="Completion proof preview"
                    className="w-full h-full object-cover"
                  />
                  <button
                    type="button"
                    aria-label="Remove completion photo"
                    onClick={() => setCompletionPhotoUrl('')}
                    className="absolute top-2 right-2 w-7 h-7 rounded-full bg-black/70 text-white flex items-center justify-center hover:bg-black"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <label className="flex items-center justify-center gap-2 p-3.5 border-2 border-dashed border-separator/60 rounded-xl cursor-pointer hover:border-accent hover:bg-fill/30 transition-colors">
                    <Upload className="w-5 h-5 text-accent" />
                    <span className="text-subhead font-semibold text-label">
                      Take Photo or Upload Proof
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      capture="environment"
                      onChange={handleCompletionFileUpload}
                      className="hidden"
                    />
                  </label>

                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-caption text-label-3">Quick preset:</span>
                    <button
                      type="button"
                      onClick={() => setCompletionPhotoUrl(SAMPLE_TASK_PHOTO_1)}
                      className="text-caption text-accent font-semibold px-2 py-1 rounded bg-accent-soft hover:underline"
                    >
                      + Machine Inspection Photo
                    </button>
                    <button
                      type="button"
                      onClick={() => setCompletionPhotoUrl(SAMPLE_TASK_PHOTO_2)}
                      className="text-caption text-accent font-semibold px-2 py-1 rounded bg-accent-soft hover:underline"
                    >
                      + Signed Bilty Photo
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-footnote font-semibold uppercase text-label-2">
                Completion Note (Optional)
              </label>
              <input
                type="text"
                placeholder="e.g. Verified machine serial & bilty signed by driver"
                value={completionNote}
                onChange={(e) => setCompletionNote(e.target.value)}
                className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 focus:outline-none focus:ring-2 focus:ring-accent/30"
              />
            </div>

            <Button
              type="submit"
              fullWidth
              disabled={updateTaskStatusMutation.isPending}
              className="h-12 mt-1 flex items-center justify-center gap-2"
            >
              <CheckCircle2 className="w-4 h-4 stroke-[2.2]" />
              <span>
                {updateTaskStatusMutation.isPending
                  ? 'Saving...'
                  : 'Mark Task Completed & Notify Assigner'}
              </span>
            </Button>
          </form>
        )}
      </Sheet>

      {/* Assign Task Modal */}
      <Sheet
        open={taskSheetOpen}
        onOpenChange={setTaskSheetOpen}
        title={`Assign Task on Challan ${challan.number}`}
        description="The assigned staff member will get a push notification and see it on this delivery challan."
      >
        <form onSubmit={handleCreateTask} className="flex flex-col gap-4 py-2">
          {/* Assign To */}
          <div className="flex flex-col gap-1.5">
            <label className="text-footnote font-semibold uppercase text-label-2">
              Assign To
            </label>
            <select
              value={taskAssigneeId}
              onChange={(e) => setTaskAssigneeId(e.target.value)}
              className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label font-semibold focus:outline-none focus:ring-2 focus:ring-accent/30"
            >
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({(u.role || 'staff').replace('_', ' ').toUpperCase()})
                </option>
              ))}
            </select>
          </div>

          {/* Task Title */}
          <div className="flex flex-col gap-1.5">
            <label className="text-footnote font-semibold uppercase text-label-2">
              Instructions (Text) *
            </label>
            <input
              type="text"
              required
              placeholder="e.g. Inspect needle plate & take photo of bilty before dispatch"
              value={taskTitle}
              onChange={(e) => setTaskTitle(e.target.value)}
              className="w-full h-11 px-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 focus:outline-none focus:ring-2 focus:ring-accent/30"
            />
          </div>

          {/* Notes */}
          <div className="flex flex-col gap-1.5">
            <label className="text-footnote font-semibold uppercase text-label-2">
              Additional Notes (Optional)
            </label>
            <textarea
              rows={2}
              placeholder="Include phone number, driver contact or extra details..."
              value={taskNotes}
              onChange={(e) => setTaskNotes(e.target.value)}
              className="w-full p-3 bg-surface border border-separator/60 rounded-xl text-subhead text-label placeholder:text-label-3 focus:outline-none focus:ring-2 focus:ring-accent/30"
            />
          </div>

          {/* Photo Attachment (Text + Photo) */}
          <div className="flex flex-col gap-2">
            <label className="text-footnote font-semibold uppercase text-label-2">
              Attach Photo Proof (Text + Photo)
            </label>

            {taskPhotoUrl ? (
              <div className="relative rounded-xl overflow-hidden border border-separator/60 w-fit h-32 bg-fill/40">
                <img
                  src={taskPhotoUrl}
                  alt="Attached preview"
                  className="w-full h-full object-cover"
                />
                <button
                  type="button"
                  aria-label="Remove attached photo"
                  onClick={() => setTaskPhotoUrl('')}
                  className="absolute top-2 right-2 w-7 h-7 rounded-full bg-black/70 text-white flex items-center justify-center hover:bg-black"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <label className="flex items-center justify-center gap-2 p-3.5 border-2 border-dashed border-separator/60 rounded-xl cursor-pointer hover:border-accent hover:bg-fill/30 transition-colors">
                  <Upload className="w-5 h-5 text-accent" />
                  <span className="text-subhead font-semibold text-label">
                    Upload Photo from Camera / Gallery
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                </label>

                <div className="flex items-center gap-2">
                  <span className="text-caption text-label-3">Quick preset:</span>
                  <button
                    type="button"
                    onClick={() => setTaskPhotoUrl(SAMPLE_TASK_PHOTO_1)}
                    className="text-caption text-accent font-semibold px-2 py-1 rounded bg-accent-soft hover:underline"
                  >
                    + Machine Inspection Photo
                  </button>
                  <button
                    type="button"
                    onClick={() => setTaskPhotoUrl(SAMPLE_TASK_PHOTO_2)}
                    className="text-caption text-accent font-semibold px-2 py-1 rounded bg-accent-soft hover:underline"
                  >
                    + Signed Bilty Photo
                  </button>
                </div>
              </div>
            )}
          </div>

          <Button
            type="submit"
            fullWidth
            disabled={!taskTitle.trim() || createTaskMutation.isPending}
            className="h-12 mt-2"
          >
            <Plus className="w-4 h-4 mr-1.5 stroke-[2.2]" />
            <span>Assign Task & Send Notification</span>
          </Button>
        </form>
      </Sheet>

      {/* Lightbox Modal */}
      {lightboxPhoto && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Attached challan task photo"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
          onClick={() => setLightboxPhoto(null)}
        >
          <div
            className="relative max-w-lg w-full bg-surface rounded-2xl overflow-hidden shadow-2xl p-2"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setLightboxPhoto(null)}
              className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/60 text-white flex items-center justify-center hover:bg-black/80 transition-colors z-10"
              aria-label="Close photo"
            >
              <X className="w-4 h-4" />
            </button>
            <img
              src={lightboxPhoto}
              alt="Enlarged preview"
              className="w-full h-auto max-h-[75vh] object-contain rounded-xl"
            />
            <div className="p-3 text-center text-subhead font-semibold text-label">
              Attached Challan Task Photo
            </div>
          </div>
        </div>
      )}
    </LargeTitleScreen>
  );
};
