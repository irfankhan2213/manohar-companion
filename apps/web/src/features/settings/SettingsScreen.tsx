import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  Monitor,
  Check,
  Copy,
  RefreshCw,
  Globe,
  Building,
  Trash2,
  KeyRound,
  CheckCircle2,
  Database,
  Edit3,
  ShieldCheck,
  Lock,
  Download,
  Smartphone,
  LogOut,
} from 'lucide-react';
import {
  User,
  Role,
  PERMISSION_KEYS,
  PermissionKey,
  ROLE_PERMISSIONS,
  OPERATIONAL_PERMISSION_KEYS,
  can,
  setCustomPermissions,
} from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { useToast } from '../../components/ui/Toast.js';
import { Badge } from '../../components/ui/badge.js';
import { formatSafeFileName, resolveSyncStatus } from '../../utils/syncStatus.js';

export const SettingsScreen: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const {
    currentCompanyId,
    setCompanyId,
    language,
    setLanguage,
    currentRole,
    currentUser,
    currentTenant,
    logout,
  } = useAppStore();
  const isDevUser = currentUser?.role === 'dev' || currentRole === 'dev';
  const isOwnerUser = currentUser?.role === 'owner' || currentRole === 'owner' || isDevUser;
  const canManageUsers = isOwnerUser || can(currentUser || currentRole, 'users.manage');
  const isAdminOrOwner = isOwnerUser || currentRole === 'admin';

  const handleSignOut = async () => {
    try {
      await api.auth.logout();
    } catch {}
    queryClient.clear();
    logout();
    showToast({ message: 'Signed out successfully' });
    navigate('/login');
  };

  // Queries
  const { data: agent } = useQuery({
    queryKey: ['agentStatus', currentTenant?.id || 'default'],
    queryFn: () => api.agent.status(),
  });

  const { data: users = [] } = useQuery({
    queryKey: ['users', currentTenant?.id || 'default'],
    queryFn: () => api.users.list(),
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies', currentTenant?.id || 'default'],
    queryFn: () => api.companies.list(),
  });

  const activeCompany =
    companies.find((c) => c.id === currentCompanyId) ||
    companies[0] ||
    ({
      id: (currentCompanyId as string) || '',
      name: currentTenant?.name || 'Primary Company',
      tallyName: currentTenant?.name || 'Primary Company',
      financialYear: '2026-27',
      agentStatus: 'offline',
    } as any);

  const syncInfo = resolveSyncStatus(
    agent,
    companies,
    currentCompanyId === 'all' ? (activeCompany?.id || 'all') : currentCompanyId
  );

  // Company management state
  const [editCompanyOpen, setEditCompanyOpen] = useState(false);
  const [addCompanyOpen, setAddCompanyOpen] = useState(false);
  const [companyName, setCompanyName] = useState('');
  const [tallyName, setTallyName] = useState('');
  const [financialYear, setFinancialYear] = useState('2026-27');
  const [gstin, setGstin] = useState('');

  const permStorageKey = `manohar_custom_permissions_${currentTenant?.id || 'default'}`;

  // Role permissions matrix state
  const [permissionsModalOpen, setPermissionsModalOpen] = useState(false);
  const [selectedRoleForPerms, setSelectedRoleForPerms] = useState<Role>('sales');
  const [rolePermissions, setRolePermissions] = useState<Record<Role, Record<string, boolean>>>(() => {
    const stored = localStorage.getItem(permStorageKey) || localStorage.getItem('manohar_custom_permissions');
    if (stored) {
      try {
        return JSON.parse(stored);
      } catch {}
    }
    return ROLE_PERMISSIONS;
  });

  // Sync rolePermissions from server / tenant storage on tenant switch
  React.useEffect(() => {
    let cancelled = false;
    const stored = localStorage.getItem(permStorageKey) || localStorage.getItem('manohar_custom_permissions');
    if (stored) {
      try {
        setRolePermissions(JSON.parse(stored));
      } catch {
        setRolePermissions(ROLE_PERMISSIONS);
      }
    } else {
      setRolePermissions(ROLE_PERMISSIONS);
    }
    api.permissions
      ?.get()
      .then((perms) => {
        if (!cancelled && perms) {
          setRolePermissions(perms);
          setCustomPermissions(perms as any);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [permStorageKey]);
  // PWA install state
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [isStandalone, setIsStandalone] = useState(false);
  const [installHelpOpen, setInstallHelpOpen] = useState(false);

  React.useEffect(() => {
    const checkStandalone =
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
      (typeof window !== 'undefined' && (window.navigator as any)?.standalone === true);
    setIsStandalone(Boolean(checkStandalone));

    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeinstallprompt', handleBeforeInstall);
      return () => window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
    }
  }, []);

  const handleInstallClick = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choiceResult = await deferredPrompt.userChoice;
      if (choiceResult.outcome === 'accepted') {
        showToast({ message: 'App install accepted! Adding to home screen...', variant: 'success' });
      }
      setDeferredPrompt(null);
    } else {
      setInstallHelpOpen(true);
    }
  };

  const handleOpenEditCompany = () => {
    if (!activeCompany) return;
    setCompanyName(activeCompany.name);
    setTallyName(activeCompany.tallyName || activeCompany.name);
    setFinancialYear(activeCompany.financialYear || '2026-27');
    setGstin(activeCompany.gstin || '');
    setEditCompanyOpen(true);
  };

  const handleSaveCompany = async () => {
    if (!activeCompany || !companyName.trim()) return;
    try {
      if (api.companies.update) {
        await api.companies.update(activeCompany.id, {
          name: companyName,
          tallyName: tallyName || companyName,
          financialYear,
          gstin,
        });
      }
      queryClient.invalidateQueries({ queryKey: ['companies'] });
      showToast({ message: `Updated organization: ${companyName}` });
      setEditCompanyOpen(false);
    } catch (err: any) {
      showToast({ message: 'Failed to update company: ' + err.message });
    }
  };

  const handleCreateCompany = async () => {
    if (!companyName.trim()) return;
    try {
      if (api.companies.create) {
        const created = await api.companies.create({
          name: companyName,
          tallyName: tallyName || companyName,
          financialYear,
          gstin,
        });
        setCompanyId(created.id);
      }
      queryClient.invalidateQueries({ queryKey: ['companies'] });
      showToast({ message: `Created new organization: ${companyName}` });
      setAddCompanyOpen(false);
      setCompanyName('');
      setTallyName('');
      setGstin('');
    } catch (err: any) {
      showToast({ message: 'Failed to create company: ' + err.message });
    }
  };

  const handleTogglePermission = async (role: Role, perm: PermissionKey) => {
    const previous = rolePermissions;
    const currentVal = rolePermissions[role]?.[perm] ?? false;
    const updated = {
      ...rolePermissions,
      [role]: {
        ...rolePermissions[role],
        [perm]: !currentVal,
      },
    };
    setRolePermissions(updated);
    setCustomPermissions(updated as any);
    try {
      localStorage.setItem(permStorageKey, JSON.stringify(updated));
    } catch {}
    try {
      if (api.permissions?.update) {
        await api.permissions.update(updated as any);
      }
      showToast({ message: `Updated permission for ${role}` });
    } catch (err: any) {
      setRolePermissions(previous);
      setCustomPermissions(previous as any);
      showToast({ message: err?.message || `Failed to update permission for ${role}`, variant: 'danger' });
    }
  };

  // Pairing code state (hydrates from live agent status when available)
  const [pairingCode, setPairingCode] = useState<string>('839201');
  const [copiedCode, setCopiedCode] = useState(false);
  const copyTimersRef = React.useRef<ReturnType<typeof setTimeout>[]>([]);

  React.useEffect(() => {
    if (agent?.pairingCode) {
      setPairingCode(agent.pairingCode);
    }
  }, [agent?.pairingCode]);

  React.useEffect(() => {
    const timers = copyTimersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);

  // Inspector & Edit staff sheet state
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [editStaffName, setEditStaffName] = useState('');
  const [editStaffPhone, setEditStaffPhone] = useState('');
  const [editStaffPin, setEditStaffPin] = useState('');
  const [editStaffCompanyIds, setEditStaffCompanyIds] = useState<string[] | 'all'>('all');
  const [editStaffRole, setEditStaffRole] = useState<Role>('sales');
  const [editStaffCustomRoleName, setEditStaffCustomRoleName] = useState('');
  const [editStaffPermissions, setEditStaffPermissions] = useState<string[]>([]);
  const [isUpdatingStaff, setIsUpdatingStaff] = useState(false);
  const [isDeletingStaff, setIsDeletingStaff] = useState(false);

  // Add staff sheet state
  const [addStaffOpen, setAddStaffOpen] = useState(false);
  const [newStaffName, setNewStaffName] = useState('');
  const [newStaffPhone, setNewStaffPhone] = useState('');
  const [newStaffPin, setNewStaffPin] = useState('1234');
  const [newStaffCompanyIds, setNewStaffCompanyIds] = useState<string[] | 'all'>('all');
  const [newStaffRole, setNewStaffRole] = useState<Role>('sales');
  const [newStaffCustomRoleName, setNewStaffCustomRoleName] = useState('');
  const [newStaffPermissions, setNewStaffPermissions] = useState<string[]>(() =>
    PERMISSION_KEYS.filter((k) => ROLE_PERMISSIONS.sales[k])
  );
  const [isCreatingStaff, setIsCreatingStaff] = useState(false);

  const [serverStatus, setServerStatus] = useState<'checking' | 'online' | 'offline'>('checking');

  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/health')
      .then((r) => {
        if (!cancelled) setServerStatus(r.ok ? 'online' : 'offline');
      })
      .catch(() => {
        if (!cancelled) setServerStatus('offline');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Trigger sync mutation
  const syncMutation = useMutation({
    mutationFn: () => api.agent.triggerSync(currentCompanyId !== 'all' ? orgCompanyId : undefined),
    onSuccess: (data) => {
      queryClient.invalidateQueries();
      showToast({
        message: data.queued
          ? `Tally sync complete — prioritized sync queued for ${activeCompany?.name || 'selected company'}`
          : t('settings.syncSuccess', 'Tally sync complete ({{vouchers}} vouchers updated)', {
              vouchers: data.vouchersCount,
            }),
      });
    },
    onError: (err: any) => {
      showToast({ message: err?.message || 'Failed to sync with Tally', variant: 'danger' });
    },
  });

  // Regenerate pairing code mutation
  const pairingMutation = useMutation({
    mutationFn: () => api.agent.createPairingCode(orgCompanyId),
    onSuccess: (data) => {
      setPairingCode(data.code);
      showToast({ message: `New pairing code generated for ${activeCompany?.name || 'organization'}` });
    },
    onError: (err: any) => {
      showToast({ message: err?.message || 'Failed to generate pairing code', variant: 'danger' });
    },
  });

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(pairingCode);
      setCopiedCode(true);
      showToast({ message: t('settings.codeCopied', 'Pairing code copied to clipboard') });
      copyTimersRef.current.push(setTimeout(() => setCopiedCode(false), 2000));
    } catch {
      showToast({ message: 'Code copied: ' + pairingCode });
    }
  };

  const [copiedAgentCmd, setCopiedAgentCmd] = useState(false);
  const [copiedPairCmd, setCopiedPairCmd] = useState(false);
  const orgCompanyId = activeCompany?.id || (currentCompanyId !== 'all' ? currentCompanyId : 'c1');

  // Remote AlterID Reset mutation
  const resetAlterIdMutation = useMutation({
    mutationFn: () => api.agent.resetAlterId(orgCompanyId),
    onSuccess: () => {
      queryClient.invalidateQueries();
      showToast({
        message: 'AlterID reset queued! Windows Agent will perform a full fresh re-sync.',
        variant: 'success',
      });
    },
    onError: (err: any) => {
      showToast({ message: err?.message || 'Failed to queue remote AlterID reset', variant: 'danger' });
    },
  });

  const handleCopyPairCmd = async () => {
    try {
      await navigator.clipboard.writeText(`run-agent.bat pair ${pairingCode}`);
      setCopiedPairCmd(true);
      showToast({ message: 'Pairing command copied! Run it on the Tally PC.' });
      copyTimersRef.current.push(setTimeout(() => setCopiedPairCmd(false), 2000));
    } catch {
      showToast({ message: `Cmd: run-agent.bat pair ${pairingCode}` });
    }
  };

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const buildAuthHeaders = (): Record<string, string> => {
    const { authToken: token, currentTenant: tenant } = useAppStore.getState();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (tenant?.id && tenant.id !== 'platform') {
      headers['X-Tenant-Id'] = tenant.id;
    }
    return headers;
  };

  const handleDownloadPrePairedZip = async () => {
    try {
      const res = await fetch(`/api/agent/download-zip?companyId=${encodeURIComponent(orgCompanyId)}&includeNode=1`, {
        headers: buildAuthHeaders(),
      });
      if (!res.ok) throw new Error('Failed to generate pre-paired agent zip');
      const blob = await res.blob();
      const safeSlug = formatSafeFileName(activeCompany?.name || 'manohar', 'manohar').toLowerCase();
      triggerBlobDownload(blob, `tally-agent-${safeSlug}.zip`);
      showToast({
        message: `Downloaded pre-paired Windows Agent (.ZIP) for ${activeCompany?.name || 'organization'}!`,
        variant: 'success',
      });
    } catch {
      window.open('/tally-agent-windows.zip', '_blank', 'noopener,noreferrer');
    }
  };

  const handleDownloadAgentConfig = async () => {
    try {
      const res = await fetch(`/api/agent/config-file?companyId=${encodeURIComponent(orgCompanyId)}`, {
        headers: buildAuthHeaders(),
      });
      if (!res.ok) throw new Error('Failed to generate agent config');
      const blob = await res.blob();
      triggerBlobDownload(blob, 'agent-state.json');
      showToast({ message: `Downloaded agent-state.json for ${activeCompany?.name || 'organization'}`, variant: 'success' });
    } catch (err: any) {
      showToast({ message: err.message || 'Error downloading agent config', variant: 'danger' });
    }
  };

  const handleCopyAgentCmd = async () => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://manohar.evolveexpert.com';
    const cmd = `run-agent.bat config --company=${orgCompanyId} --cloud=${origin}`;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedAgentCmd(true);
      copyTimersRef.current.push(setTimeout(() => setCopiedAgentCmd(false), 2000));
      showToast({ message: 'Agent configuration command copied!', variant: 'success' });
    } catch {
      showToast({ message: `Cmd: ${cmd}` });
    }
  };

  const handleClearCache = async () => {
    localStorage.removeItem('mock-db-v6');
    localStorage.removeItem('mock-db-v5');
    localStorage.removeItem('mock-db-v4');
    localStorage.removeItem('mock-db-v3');
    if ('caches' in window) {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      } catch {}
    }
    if ('serviceWorker' in navigator) {
      try {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const registration of registrations) {
          await registration.unregister();
        }
      } catch {}
    }
    showToast({
      message: t('settings.cacheCleared', 'Local cache cleared. Fresh data reloaded.'),
    });
    setTimeout(() => {
      window.location.reload();
    }, 400);
  };

  const handleDownloadBackup = async (format: 'sqlite' | 'json') => {
    try {
      showToast({ message: `Preparing ${format.toUpperCase()} database backup...` });
      const res = await fetch(`/api/backup/${format}`, {
        headers: buildAuthHeaders(),
      });
      if (!res.ok) {
        let msg = `Backup download failed (${res.status})`;
        try {
          const body = await res.json();
          if (body?.error) msg = body.error;
        } catch {}
        throw new Error(msg);
      }
      const blob = await res.blob();
      const dateStr = new Date().toISOString().slice(0, 10);
      const ext = format === 'sqlite' ? 'sqlite' : 'json';
      triggerBlobDownload(blob, `manohar-backup-${dateStr}.${ext}`);
      showToast({ message: `Downloaded ${format.toUpperCase()} backup`, variant: 'success' });
    } catch (err: any) {
      showToast({ message: err?.message || `Failed to download ${format.toUpperCase()} backup`, variant: 'danger' });
    }
  };

  const handleOpenAddStaff = () => {
    setNewStaffName('');
    setNewStaffPhone('');
    setNewStaffPin('1234');
    setNewStaffCompanyIds('all');
    setNewStaffRole('sales');
    setNewStaffCustomRoleName('');
    setNewStaffPermissions(PERMISSION_KEYS.filter((k) => ROLE_PERMISSIONS.sales[k]));
    setAddStaffOpen(true);
  };

  const handleOpenStaffDetails = (u: User) => {
    setSelectedUser(u);
    setEditStaffName(u.name);
    setEditStaffPhone(u.phone || '');
    setEditStaffPin('');
    setEditStaffCompanyIds(
      Array.isArray(u.companyIds) ? [...u.companyIds] : 'all'
    );
    setEditStaffRole(u.role);
    setEditStaffCustomRoleName(u.customRoleName || '');
    if (Array.isArray(u.customPermissions)) {
      setEditStaffPermissions([...u.customPermissions]);
    } else {
      const perms = ROLE_PERMISSIONS[u.role] || ROLE_PERMISSIONS.viewer;
      setEditStaffPermissions(PERMISSION_KEYS.filter((k) => perms[k]));
    }
  };

  const handleAddStaff = async () => {
    if (!newStaffName.trim() || !newStaffPhone.trim() || isCreatingStaff) return;
    const normalizedCompanyIds =
      Array.isArray(newStaffCompanyIds) && newStaffCompanyIds.length === 0
        ? 'all'
        : newStaffCompanyIds;
    try {
      setIsCreatingStaff(true);
      if (api.users.create) {
        await api.users.create({
          tenantId: currentTenant?.id || 't1',
          name: newStaffName.trim(),
          phone: newStaffPhone.trim(),
          pin: newStaffPin.trim() || '1234',
          role: newStaffRole,
          customRoleName: newStaffCustomRoleName.trim() || undefined,
          customPermissions: newStaffPermissions,
          companyIds: normalizedCompanyIds,
          active: true,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ['users'] });
      showToast({ message: `Staff member ${newStaffName} created with custom role` });
      setAddStaffOpen(false);
      setNewStaffName('');
      setNewStaffPhone('');
      setNewStaffPin('1234');
      setNewStaffCompanyIds('all');
      setNewStaffCustomRoleName('');
      setNewStaffRole('sales');
      setNewStaffPermissions(PERMISSION_KEYS.filter((k) => ROLE_PERMISSIONS.sales[k]));
    } catch (err: any) {
      showToast({ message: err?.message || 'Failed to create staff' });
    } finally {
      setIsCreatingStaff(false);
    }
  };

  const handleSaveStaff = async () => {
    if (!selectedUser || isUpdatingStaff) return;
    const normalizedCompanyIds =
      Array.isArray(editStaffCompanyIds) && editStaffCompanyIds.length === 0
        ? 'all'
        : editStaffCompanyIds;
    try {
      setIsUpdatingStaff(true);
      if (api.users.update) {
        await api.users.update(selectedUser.id, {
          name: editStaffName.trim(),
          phone: editStaffPhone.trim() || selectedUser.phone,
          ...(editStaffPin.trim() ? { pin: editStaffPin.trim() } : {}),
          companyIds: normalizedCompanyIds,
          role: editStaffRole,
          customRoleName: editStaffCustomRoleName.trim() || undefined,
          customPermissions: editStaffPermissions,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ['users'] });
      showToast({
        message: editStaffPin.trim()
          ? `Updated profile and reset login PIN for ${editStaffName}`
          : `Staff profile updated for ${editStaffName}`,
      });
      setSelectedUser(null);
      setEditStaffPin('');
    } catch (err: any) {
      showToast({ message: err?.message || 'Failed to update staff' });
    } finally {
      setIsUpdatingStaff(false);
    }
  };

  const handleDeleteStaff = async () => {
    if (!selectedUser || isDeletingStaff) return;
    if (selectedUser.id === currentUser?.id) {
      showToast({ message: 'Cannot remove your own owner account' });
      return;
    }
    const confirmDelete = window.confirm(`Remove staff member ${selectedUser.name}? Their login access will be revoked.`);
    if (!confirmDelete) return;

    try {
      setIsDeletingStaff(true);
      if (api.users.delete) {
        await api.users.delete(selectedUser.id);
      }
      await queryClient.invalidateQueries({ queryKey: ['users'] });
      showToast({ message: `Staff member ${selectedUser.name} removed` });
      setSelectedUser(null);
    } catch (err: any) {
      showToast({ message: err?.message || 'Failed to remove staff' });
    } finally {
      setIsDeletingStaff(false);
    }
  };

  const PERMISSION_GROUPS: Array<{
    name: string;
    keys: PermissionKey[];
  }> = [
    {
      name: 'Financial & Ledgers',
      keys: ['dashboard.view', 'ledgers.view', 'party.edit'],
    },
    {
      name: 'Payment Reminders',
      keys: ['reminders.view', 'reminders.send', 'reminders.configure'],
    },
    {
      name: 'Inventory & Godowns',
      keys: ['stock.view', 'stock.adjust'],
    },
    {
      name: 'Delivery Challans',
      keys: ['challan.view', 'challan.create'],
    },
    {
      name: 'Notes & Audits',
      keys: ['notebook.view', 'notebook.edit', 'activity.view'],
    },
    {
      name: 'Tally Synchronization',
      keys: ['tally.write', 'tally.write.stock'],
    },
    {
      name: 'Administration & Setup',
      keys: ['settings.manage', 'users.manage', 'clients.manage'],
    },
  ];

  const visiblePermissionGroups = PERMISSION_GROUPS.map((g) => {
    if (g.name === 'Administration & Setup') {
      return {
        ...g,
        keys: g.keys.filter((k) => {
          if (k === 'clients.manage') return isDevUser;
          if (k === 'users.manage' || k === 'settings.manage') return isOwnerUser;
          return true;
        }),
      };
    }
    return g;
  }).filter((g) => g.keys.length > 0);

  const formatPermissionLabel = (key: PermissionKey): string => {
    const map: Record<PermissionKey, string> = {
      'dashboard.view': 'View Executive Dashboard',
      'ledgers.view': 'View Customer & Vendor Ledgers',
      'reminders.view': 'View Payment Reminders & History',
      'reminders.send': 'Send WhatsApp Payment Reminders',
      'reminders.configure': 'Configure Auto-Reminder Rules',
      'party.edit': 'Update Party Terms & Credit Limits',
      'stock.view': 'View Stock Items & Balances',
      'stock.adjust': 'Create Stock Adjustments (Physical Variance)',
      'challan.view': 'View Delivery & Sales Challans',
      'challan.create': 'Create & Dispatch New Challans',
      'notebook.view': 'View Calculation Notebooks',
      'notebook.edit': 'Edit Calculation Spreadsheets & Math',
      'activity.view': 'View System Audit Activity Log',
      'tally.write': 'Write Back Vouchers into Tally ERP',
      'tally.write.stock': 'Post Stock Journals to TallyPrime',
      'settings.manage': 'Manage Office PC & Global Settings',
      'users.manage': 'Manage Staff Accounts & Security Roles',
      'clients.manage': 'Manage Platform Clients & Tenancy',
    };
    return map[key] || key;
  };

  return (
    <LargeTitleScreen title={t('settings.title', 'Settings')}>
      {/* 0. Signed In User Profile */}
      <InsetGroup title="Account & Organization">
        <div className="p-4 sm:p-5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-full bg-accent text-white flex items-center justify-center font-bold text-headline shadow-xs shrink-0">
              {currentUser?.name?.charAt(0) || 'U'}
            </div>
            <div className="flex flex-col">
              <div className="flex items-center gap-2">
                <span className="text-headline font-bold text-label">
                  {currentUser?.name || 'Staff User'}
                </span>
                <Badge variant="secondary" size="sm" className="uppercase font-bold tracking-wide">
                  {currentUser?.role || currentRole}
                </Badge>
              </div>
              <span className="text-caption text-label-2">
                {currentUser?.phone} · {currentTenant?.name || 'Organization'}
              </span>
            </div>
          </div>

          <Button
            variant="tinted"
            size="small"
            onClick={handleSignOut}
            className="flex items-center gap-1.5 text-danger border border-danger/30 hover:bg-danger/10"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </Button>
        </div>
      </InsetGroup>

      {/* 1. Office PC & Tally Sync Connection */}
      <InsetGroup title={t('settings.officePcSection', 'Office PC & Tally Sync')}>
        <div className="p-4 sm:p-5 flex flex-col gap-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                <Monitor className="w-5 h-5 stroke-[2.2]" />
              </div>
              <div className="flex flex-col">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-headline font-bold text-label">
                    Office PC (Windows Agent)
                  </span>
                  <Badge
                    variant={syncInfo.pcAgentOnline ? 'success' : 'muted'}
                    size="sm"
                    className="gap-1 font-bold"
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        syncInfo.pcAgentOnline ? 'bg-ok animate-pulse' : 'bg-label-3'
                      }`}
                    />
                    <span>
                      {syncInfo.pcAgentOnline
                        ? t('settings.online', 'Online')
                        : t('settings.offline', 'Offline')}
                    </span>
                  </Badge>
                  {syncInfo.pcAgentOnline && (
                    <Badge
                      variant={syncInfo.state === 'online' ? 'success' : 'warning'}
                      size="sm"
                      className="gap-1 font-bold"
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${syncInfo.dotClass}`} />
                      <span>{syncInfo.label}</span>
                    </Badge>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-separator/40 text-footnote">
            <span className="text-label-2">
              {t('settings.lastSynced', 'Last synced')}:{' '}
              <strong className="text-label tabular-nums">
                {activeCompany?.lastSyncedAt
                  ? new Date(activeCompany.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  : 'Never'}
              </strong>
            </span>
            <Button
              variant="tinted"
              size="small"
              onClick={() => syncMutation.mutate()}
              disabled={syncMutation.isPending}
              className="flex items-center gap-1.5 h-8 px-3 whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${syncMutation.isPending ? 'animate-spin' : ''}`}
              />
              <span>
                {syncMutation.isPending
                  ? t('settings.syncing', 'Syncing...')
                  : t('settings.syncNow', 'Sync Tally Now')}
              </span>
            </Button>
          </div>

          {/* Live Tally Diagnostic Telemetry */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-separator/40 text-caption">
            <div className="p-2.5 rounded-xl bg-fill/30 border border-separator/30 flex flex-col">
              <span className="text-label-3 font-medium">Tally Port</span>
              <span className="font-mono font-bold text-label tabular-nums">
                127.0.0.1:{agent?.tallyPort || 25853} (Auto-Scan)
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-fill/30 border border-separator/30 flex flex-col">
              <span className="text-label-3 font-medium">Active Tally Co.</span>
              <span className="font-semibold text-label truncate">
                {(() => {
                  const openList = agent?.openTallyCompanies || [];
                  if (activeCompany) {
                    const matched = openList.find(
                      (n) =>
                        n.toLowerCase().trim() === (activeCompany.tallyName || '').toLowerCase().trim() ||
                        n.toLowerCase().trim() === (activeCompany.name || '').toLowerCase().trim()
                    );
                    if (matched) return matched;
                  }
                  return openList.length > 0
                    ? openList.join(', ')
                    : (activeCompany?.tallyName || activeCompany?.name || 'Auto-Detect');
                })()}
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-fill/30 border border-separator/30 flex flex-col col-span-2 sm:col-span-1">
              <span className="text-label-3 font-medium">Agent OTA Engine</span>
              <span className="font-mono font-semibold text-ok tabular-nums">
                v{agent?.version || '1.5.0'} · Auto-Update
              </span>
            </div>
          </div>

          {syncInfo.state !== 'online' && syncInfo.detail && (
            <div
              role="status"
              className={`p-3 rounded-xl border text-caption font-medium ${
                syncInfo.tone === 'warn'
                  ? 'bg-warn/10 border-warn/20 text-warn'
                  : 'bg-fill/50 border-separator/40 text-label-2'
              }`}
            >
              <strong>Tally Diagnostic:</strong> {syncInfo.detail}
            </div>
          )}

          {/* Remote AlterID Recovery Action */}
          <div className="pt-2 border-t border-separator/40 flex items-center justify-between text-footnote">
            <div className="flex flex-col pr-2">
              <span className="font-semibold text-label">Remote AlterID Reset</span>
              <span className="text-caption text-label-2">
                Forces a complete re-sync from scratch if Tally was repaired or split.
              </span>
            </div>
            <Button
              variant="tinted"
              size="small"
              onClick={() => resetAlterIdMutation.mutate()}
              disabled={resetAlterIdMutation.isPending}
              className="flex items-center gap-1.5 h-8 px-3 whitespace-nowrap shrink-0 text-warn"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${resetAlterIdMutation.isPending ? 'animate-spin' : ''}`}
              />
              <span>
                {resetAlterIdMutation.isPending ? 'Queueing...' : 'Reset AlterID'}
              </span>
            </Button>
          </div>

          <div className="pt-2 border-t border-separator/40 flex flex-col gap-2">
            <button
              type="button"
              onClick={handleDownloadPrePairedZip}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 bg-accent text-white font-semibold rounded-xl text-subhead hover:bg-accent/90 active:scale-[0.98] transition-all shadow-xs"
            >
              <Download className="w-4 h-4" /> Download Pre-Paired Windows Agent (.ZIP)
            </button>
            <Button
              variant="tinted"
              onClick={handleDownloadAgentConfig}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 text-subhead"
            >
              <Download className="w-4 h-4" /> Download agent-state.json ({activeCompany?.name || 'This Org'})
            </Button>
          </div>
        </div>

        {/* Pairing Code Inset */}
        <div className="p-4 sm:p-5 bg-fill/20 border-t border-separator/40 flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-accent" />
              <span className="text-subhead font-semibold text-label">
                {t('settings.pairingCodeTitle', 'Pairing Code')}
              </span>
              <span className="text-caption text-label-2 font-normal">
                ({activeCompany?.name || 'This Organization'})
              </span>
            </div>
            <button
              type="button"
              onClick={() => pairingMutation.mutate()}
              className="text-caption font-semibold text-accent hover:underline active:opacity-70"
            >
              {t('settings.regenerateCode', 'Generate New')}
            </button>
          </div>

          <div className="flex items-center justify-between bg-surface p-3.5 rounded-xl border border-separator/40 shadow-xs">
            <div className="flex items-center gap-3">
              <span className="font-mono text-title font-bold tracking-widest text-label tabular-nums">
                {pairingCode}
              </span>
              <span className="text-caption text-label-3">Expires in 10m</span>
            </div>

            <Button
              size="small"
              variant="tinted"
              onClick={handleCopyCode}
              className="flex items-center gap-1.5 h-8 px-2.5 whitespace-nowrap shrink-0"
            >
              {copiedCode ? (
                <>
                  <Check className="w-3.5 h-3.5 text-ok" />
                  <span className="text-ok">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>{t('settings.copyCode', 'Copy Code')}</span>
                </>
              )}
            </Button>
          </div>

          {/* Quick Pairing Command */}
          <div className="flex items-center justify-between bg-surface/80 px-3 py-2 rounded-xl border border-separator/30 text-footnote">
            <div className="flex items-center gap-2 overflow-hidden">
              <span className="text-label-3 text-caption shrink-0">Command:</span>
              <code className="font-mono text-label text-caption truncate select-all">
                run-agent.bat pair {pairingCode}
              </code>
            </div>
            <button
              type="button"
              onClick={handleCopyPairCmd}
              className="text-caption font-semibold text-accent hover:underline ml-2 shrink-0"
            >
              {copiedPairCmd ? 'Copied' : 'Copy Cmd'}
            </button>
          </div>
        </div>

        {/* Organization Company ID for Agent */}
        <div className="p-3 bg-fill/20 border-t border-separator/30 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex flex-col">
            <span className="text-caption text-label-2 font-medium">Organization Company ID</span>
            <span className="font-mono text-footnote font-bold text-label">{orgCompanyId}</span>
          </div>
          <Button
            size="small"
            variant="tinted"
            onClick={handleCopyAgentCmd}
            className="flex items-center gap-1.5 h-8 px-2.5 whitespace-nowrap self-start sm:self-center"
          >
            {copiedAgentCmd ? (
              <>
                <Check className="w-3.5 h-3.5 text-ok" />
                <span className="text-ok">Copied Setup Cmd</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Setup Command</span>
              </>
            )}
          </Button>
        </div>
      </InsetGroup>

      {/* 1b. Backend & Database Server */}
      <InsetGroup title={t('settings.backendSection', 'Backend & Cloud Database')}>
        <div className="p-4 sm:p-5 flex flex-col gap-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                <Database className="w-5 h-5 stroke-[2.2]" />
              </div>
              <div className="flex flex-col">
                <div className="flex items-center gap-2">
                  <span className="text-headline font-bold text-label">
                    Live SQLite API Server
                  </span>
                  <Badge
                    variant={
                      serverStatus === 'online'
                        ? 'success'
                        : serverStatus === 'checking'
                        ? 'muted'
                        : 'destructive'
                    }
                    size="sm"
                    className="gap-1 font-bold"
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        serverStatus === 'online'
                          ? 'bg-ok animate-pulse'
                          : serverStatus === 'checking'
                          ? 'bg-label-3 animate-pulse'
                          : 'bg-danger'
                      }`}
                    />
                    <span>
                      {serverStatus === 'online'
                        ? 'Connected'
                        : serverStatus === 'checking'
                        ? 'Checking...'
                        : 'Offline'}
                    </span>
                  </Badge>
                </div>
              </div>
            </div>
          </div>
        </div>
      </InsetGroup>

      {/* 1c. Organization & Active Company Setup */}
      <InsetGroup
        title={t('settings.organizationSection', 'Organization & Company Setup')}
        actionText={isAdminOrOwner ? '+ Add Company' : undefined}
        onActionClick={
          isAdminOrOwner
            ? () => {
                setCompanyName('');
                setTallyName('');
                setGstin('');
                setAddCompanyOpen(true);
              }
            : undefined
        }
      >
        <div className="p-4 sm:p-5 flex flex-col gap-3.5">
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                <Building className="w-5 h-5 stroke-[2.2]" />
              </div>
              <div className="flex flex-col">
                <div className="flex items-center gap-2">
                  <span className="text-headline font-bold text-label">
                    {activeCompany?.name || 'Active Company'}
                  </span>
                  <Badge variant="secondary" size="sm" className="font-bold">
                    Active
                  </Badge>
                </div>
                <span className="text-caption text-label-2">
                  Tally: {activeCompany?.tallyName || activeCompany?.name || 'Default'} · FY{' '}
                  {activeCompany?.financialYear || '2026-27'}
                </span>
                {activeCompany?.gstin && (
                  <span className="text-[11px] font-mono text-label-3 mt-0.5">
                    GSTIN: {activeCompany.gstin}
                  </span>
                )}
              </div>
            </div>

            {isAdminOrOwner ? (
              <Button
                variant="tinted"
                size="small"
                onClick={handleOpenEditCompany}
                className="flex items-center gap-1.5 h-8 px-2.5"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit</span>
              </Button>
            ) : (
              <span className="flex items-center gap-1 text-[11px] text-label-3 bg-fill px-2 py-1 rounded-md">
                <Lock className="w-3 h-3" />
                <span>Admin Only</span>
              </span>
            )}
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-separator/40 text-footnote">
            <span className="text-label-2">Registered Companies:</span>
            <span className="font-semibold text-label tabular-nums">
              {companies.length} Active in System
            </span>
          </div>
        </div>
      </InsetGroup>

      {/* 2. Staff & Role Management */}
      <InsetGroup
        title={t('settings.staffSection', 'Staff & Role Management')}
        actionText={canManageUsers ? t('settings.addStaff', 'Add Staff') : undefined}
        onActionClick={canManageUsers ? handleOpenAddStaff : undefined}
      >
        {users.map((u) => (
          <Row
            key={u.id}
            leading={
              <div className="w-9 h-9 rounded-full bg-accent-soft text-accent flex items-center justify-center font-bold text-headline shrink-0">
                {u.name.charAt(0)}
              </div>
            }
            title={u.name}
            subtitle={
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-label-2">{u.phone}</span>
                <span className="text-label-3">·</span>
                <span className="text-[11px] font-mono text-label-3 uppercase truncate max-w-[180px]">
                  {u.companyIds === 'all' || !Array.isArray(u.companyIds)
                    ? 'All Companies'
                    : u.companyIds
                        .map((cid) => companies.find((c) => c.id === cid)?.name || cid)
                        .join(', ')}
                </span>
              </div>
            }
            trailing={
              <div className="flex flex-col items-end gap-0.5">
                <Badge variant="secondary" size="sm" className="font-bold max-w-[150px] truncate">
                  {u.customRoleName || t(`roles.${u.role}`, u.role)}
                </Badge>
                {u.customRoleName && (
                  <span className="text-[10px] text-label-3 uppercase tracking-wider font-medium">
                    {t(`roles.${u.role}`, u.role)}
                  </span>
                )}
              </div>
            }
            chevron
            onClick={() => handleOpenStaffDetails(u)}
          />
        ))}
      </InsetGroup>

      {/* 2b. Role Permissions Matrix */}
      <InsetGroup
        title={t('settings.permissionsSection', 'Role Permissions & Access Control')}
        actionText={isOwnerUser ? 'Customize Matrix' : undefined}
        onActionClick={isOwnerUser ? () => setPermissionsModalOpen(true) : undefined}
      >
        <div className="p-4 sm:p-5 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="w-5 h-5 text-accent" />
              <span className="text-subhead font-bold text-label">
                Organization Access Rules
              </span>
            </div>
            <span className="text-caption text-label-3">
              {isOwnerUser ? 'Owner Editable' : 'Enforced'}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {(['owner', 'admin', 'accounts', 'sales', 'stock_keeper'] as Role[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setSelectedRoleForPerms(r);
                  setPermissionsModalOpen(true);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all active:scale-[0.98] capitalize ${
                  selectedRoleForPerms === r
                    ? 'bg-accent text-white shadow-xs'
                    : 'bg-fill text-label-2 hover:text-label hover:bg-fill/80'
                }`}
              >
                {r.replace('_', ' ')}
              </button>
            ))}
          </div>
        </div>
      </InsetGroup>

      {/* 3. Preferences & Storage */}
      <InsetGroup title={t('settings.preferencesSection', 'Preferences & Storage')}>
        {/* Language Toggle */}
        <Row
          leading={<Globe className="w-5 h-5 text-accent" />}
          title={t('settings.language', 'App Language')}
          trailing={
            <div className="flex items-center gap-1 bg-fill p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setLanguage('en')}
                className={`px-3 py-1 rounded-lg text-footnote font-semibold transition-all ${
                  language === 'en'
                    ? 'bg-surface text-label shadow-sm'
                    : 'text-label-2 hover:text-label'
                }`}
              >
                English
              </button>
              <button
                type="button"
                onClick={() => setLanguage('hi')}
                className={`px-3 py-1 rounded-lg text-footnote font-semibold transition-all ${
                  language === 'hi'
                    ? 'bg-surface text-label shadow-sm'
                    : 'text-label-2 hover:text-label'
                }`}
              >
                हिंदी
              </button>
            </div>
          }
        />

        {/* Active Company Selector */}
        <Row
          leading={<Building className="w-5 h-5 text-accent" />}
          title={t('settings.activeCompany', 'Active Company')}
          trailing={
            <select
              aria-label={t('settings.activeCompany', 'Active Company')}
              value={currentCompanyId}
              onChange={(e) => {
                const nextId = e.target.value;
                setCompanyId(nextId);
                void api.agent?.triggerSync?.(nextId !== 'all' ? nextId : undefined).catch(() => {});
              }}
              className="bg-fill/60 border border-separator/40 rounded-lg px-2.5 py-1.5 text-footnote font-semibold text-label focus:outline-none cursor-pointer max-w-[180px] truncate"
            >
              {(!currentUser || currentUser.companyIds === 'all' || companies.length > 1) && (
                <option value="all">All Companies</option>
              )}
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          }
        />

        {/* Database Backup Downloads */}
        {isDevUser && (
          <Row
            leading={<Download className="w-5 h-5 text-accent" />}
            title="Download Database Backup (SQLite)"
            onClick={() => void handleDownloadBackup('sqlite')}
            chevron
          />
        )}

        {isAdminOrOwner && (
          <Row
            leading={<Download className="w-5 h-5 text-accent" />}
            title="Download Data Export (JSON)"
            onClick={() => void handleDownloadBackup('json')}
            chevron
          />
        )}

        {/* Clear Local Cache */}
        <Row
          leading={<Trash2 className="w-5 h-5 text-danger" />}
          title={t('settings.clearCache', 'Clear Local Cache & Reset')}
          onClick={handleClearCache}
          chevron
        />
      </InsetGroup>

      {/* App Installation */}
      <InsetGroup title="App Installation & Mobile Access">
        <Row
          leading={<Smartphone className="w-5 h-5 text-accent" />}
          title={isStandalone ? 'Installed as App' : 'Install on Phone / Desktop'}
          trailing={
            isStandalone ? (
              <span className="text-ok font-semibold text-footnote flex items-center gap-1">
                <CheckCircle2 className="w-4 h-4" /> Installed
              </span>
            ) : deferredPrompt ? (
              <Button size="small" onClick={handleInstallClick}>
                Install
              </Button>
            ) : undefined
          }
          onClick={isStandalone ? undefined : handleInstallClick}
          chevron={!isStandalone && !deferredPrompt}
        />
      </InsetGroup>

      {/* 4. System Info */}
      <InsetGroup title={t('settings.systemInfo', 'System Information')}>
        <Row
          title={t('settings.client', 'Client')}
          trailing={currentTenant?.name || 'Connected Client'}
        />
        <Row
          title={t('settings.environment', 'Environment')}
          trailing="Production Cloud (Azure)"
        />
        <Row
          title={t('settings.version', 'Version')}
          trailing={
            <span className="font-mono text-label-2">
              v{agent?.version || '1.5.0'}
            </span>
          }
        />
      </InsetGroup>

      {/* Staff Profile & Custom Role Sheet */}
      <Sheet
        open={Boolean(selectedUser)}
        onOpenChange={(open) => !open && setSelectedUser(null)}
        title={selectedUser?.name ?? 'Staff Profile & Permissions'}
        description={
          selectedUser?.customRoleName
            ? `${selectedUser.customRoleName} (${t(`roles.${selectedUser.role}`, selectedUser.role)})`
            : selectedUser
            ? t(`roles.${selectedUser.role}`, selectedUser.role)
            : ''
        }
      >
        {selectedUser && (
          <div className="flex flex-col gap-5 pt-2 pb-6 max-h-[80vh] overflow-y-auto">
            {/* Account Privacy & Security Notice */}
            <div className="p-3.5 bg-accent-soft/40 rounded-2xl border border-accent/20 flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-accent shrink-0 mt-0.5" />
              <div className="flex flex-col text-caption text-label-2 leading-relaxed">
                <span className="font-bold text-label text-subhead">Protected Staff Account</span>
                <span>
                  Staff accounts use private credentials. As the business owner, you can define their custom role name and granular access permissions below, but cannot access or impersonate their account.
                </span>
              </div>
            </div>

            {/* Editable Staff Name & Phone */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="edit-staff-name" className="text-caption font-semibold uppercase text-label-2 mb-1.5 block">
                  Staff Full Name *
                </label>
                <input
                  id="edit-staff-name"
                  type="text"
                  value={editStaffName}
                  onChange={(e) => setEditStaffName(e.target.value)}
                  className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
                />
              </div>

              <div>
                <label htmlFor="edit-staff-phone" className="text-caption font-semibold uppercase text-label-2 mb-1.5 block">
                  Mobile Number (WhatsApp) *
                </label>
                <input
                  id="edit-staff-phone"
                  type="tel"
                  value={editStaffPhone}
                  onChange={(e) => setEditStaffPhone(e.target.value)}
                  placeholder="+91 98765 00000"
                  className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label font-mono focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
                />
              </div>
            </div>

            {/* Reset 4-Digit Login PIN */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="edit-staff-pin" className="text-caption font-semibold uppercase text-label-2 block">
                  Reset 4-Digit Login PIN
                </label>
                <span className="text-caption text-label-3">Leave blank to keep existing PIN</span>
              </div>
              <input
                id="edit-staff-pin"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={editStaffPin}
                onChange={(e) => setEditStaffPin(e.target.value.replace(/\D/g, ''))}
                placeholder="Enter new 4-digit PIN (e.g. 5678)"
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead font-mono tracking-widest text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
              />
            </div>

            {/* Multi-Company Branch Assignment */}
            <div className="flex flex-col gap-2 p-3 bg-fill/30 rounded-xl border border-separator/40">
              <div className="flex items-center justify-between">
                <span className="text-caption font-semibold uppercase text-label-2">
                  Assigned Company Branches
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditStaffCompanyIds('all')}
                    className={`px-2 py-0.5 rounded-md text-caption font-semibold transition-colors ${
                      editStaffCompanyIds === 'all'
                        ? 'bg-accent text-white'
                        : 'bg-surface text-label-2 border border-separator/50'
                    }`}
                  >
                    All Companies
                  </button>
                  {companies.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setEditStaffCompanyIds(
                          Array.isArray(editStaffCompanyIds) && editStaffCompanyIds.length > 0
                            ? editStaffCompanyIds
                            : [companies[0]!.id]
                        )
                      }
                      className={`px-2 py-0.5 rounded-md text-caption font-semibold transition-colors ${
                        Array.isArray(editStaffCompanyIds)
                          ? 'bg-accent text-white'
                          : 'bg-surface text-label-2 border border-separator/50'
                      }`}
                    >
                      Specific Branches
                    </button>
                  )}
                </div>
              </div>

              {Array.isArray(editStaffCompanyIds) ? (
                <div className="grid grid-cols-1 gap-1.5 pt-1">
                  {companies.map((comp) => {
                    const checked = editStaffCompanyIds.includes(comp.id);
                    return (
                      <label
                        key={comp.id}
                        className="flex items-center justify-between p-2 rounded-lg bg-surface border border-separator/40 cursor-pointer hover:bg-fill/40"
                      >
                        <div className="flex flex-col">
                          <span className="text-subhead font-semibold text-label">{comp.name}</span>
                          <span className="text-caption text-label-3">FY {comp.financialYear}</span>
                        </div>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            if (checked) {
                              const next = editStaffCompanyIds.filter((id) => id !== comp.id);
                              setEditStaffCompanyIds(next.length > 0 ? next : [comp.id]);
                            } else {
                              setEditStaffCompanyIds([...editStaffCompanyIds, comp.id]);
                            }
                          }}
                          className="w-4 h-4 accent-accent rounded"
                        />
                      </label>
                    );
                  })}
                </div>
              ) : (
                <span className="text-caption text-label-2">
                  Staff member can access all {companies.length || 1} company branches in your organization.
                </span>
              )}
            </div>

            {/* Custom Role Title */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="edit-staff-custom-role" className="text-caption font-semibold uppercase text-label-2 block">
                  Custom Role Title (Job Name)
                </label>
                <span className="text-caption text-label-3">e.g. Senior Billing Head</span>
              </div>
              <input
                id="edit-staff-custom-role"
                type="text"
                placeholder="e.g. Lead Collection Agent, Warehouse Manager"
                value={editStaffCustomRoleName}
                onChange={(e) => setEditStaffCustomRoleName(e.target.value)}
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
              />
            </div>

            {/* Base Role Preset Selection */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="edit-staff-role" className="text-caption font-semibold uppercase text-label-2 block">
                  Base Security Role
                </label>
                <button
                  type="button"
                  onClick={() => {
                    const rolePerms = ROLE_PERMISSIONS[editStaffRole] || ROLE_PERMISSIONS.viewer;
                    setEditStaffPermissions(PERMISSION_KEYS.filter((k) => rolePerms[k]));
                    showToast({ message: `Reset permissions to ${editStaffRole} defaults` });
                  }}
                  className="text-caption text-accent hover:underline font-semibold"
                >
                  Apply Role Defaults
                </button>
              </div>
              <select
                id="edit-staff-role"
                value={editStaffRole}
                onChange={(e) => {
                  const newRole = e.target.value as Role;
                  setEditStaffRole(newRole);
                  const rolePerms = ROLE_PERMISSIONS[newRole] || ROLE_PERMISSIONS.viewer;
                  setEditStaffPermissions(PERMISSION_KEYS.filter((k) => rolePerms[k]));
                }}
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
              >
                <option value="owner">Owner (Full access)</option>
                <option value="admin">Admin (All operations except billing)</option>
                <option value="accounts">Accounts (Ledgers, bills & reminders)</option>
                <option value="sales">Sales (Challans & stock lookup)</option>
                <option value="stock_keeper">Stock Keeper (Adjustments & godowns)</option>
                <option value="viewer">Viewer (Read only)</option>
              </select>
            </div>

            {/* Granular Custom Permissions */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Lock className="w-4 h-4 text-accent" />
                  <span className="text-caption uppercase text-label-2 font-bold tracking-wide">
                    Custom Permissions ({editStaffPermissions.length}/{PERMISSION_KEYS.length})
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const assignableKeys = isDevUser
                        ? [...PERMISSION_KEYS]
                        : isOwnerUser
                        ? (editStaffRole === 'admin' ? [...OPERATIONAL_PERMISSION_KEYS, 'settings.manage' as PermissionKey] : [...OPERATIONAL_PERMISSION_KEYS])
                        : [...OPERATIONAL_PERMISSION_KEYS];
                      setEditStaffPermissions(assignableKeys);
                    }}
                    className="text-caption text-accent font-semibold hover:underline"
                  >
                    Select All
                  </button>
                  <span className="text-label-3">·</span>
                  <button
                    type="button"
                    onClick={() => setEditStaffPermissions([])}
                    className="text-caption text-label-3 font-semibold hover:underline"
                  >
                    Clear All
                  </button>
                </div>
              </div>

              <div className="border border-separator/40 rounded-xl overflow-hidden bg-surface divide-y divide-separator/30">
                {visiblePermissionGroups.map((group) => (
                  <div key={group.name} className="p-3">
                    <span className="text-caption uppercase font-bold text-label-3 block mb-2 tracking-wider">
                      {group.name}
                    </span>
                    <div className="space-y-2">
                      {group.keys.map((perm) => {
                        const isGranted = editStaffPermissions.includes(perm);
                        return (
                          <label
                            key={perm}
                            className="flex items-center justify-between py-1.5 px-2 rounded-lg hover:bg-fill/50 cursor-pointer transition-colors"
                          >
                            <div className="flex flex-col">
                              <span className="text-subhead font-medium text-label leading-snug">
                                {formatPermissionLabel(perm)}
                              </span>
                              <span className="text-[11px] font-mono text-label-3">
                                {perm}
                              </span>
                            </div>
                            <input
                              type="checkbox"
                              checked={isGranted}
                              onChange={() => {
                                if (isGranted) {
                                  setEditStaffPermissions(editStaffPermissions.filter((k) => k !== perm));
                                } else {
                                  setEditStaffPermissions([...editStaffPermissions, perm]);
                                }
                              }}
                              className="w-5 h-5 rounded-md text-accent border-separator focus:ring-accent/40"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Actions: Save & Delete */}
            <div className="flex flex-col gap-2.5 pt-2">
              <Button
                fullWidth
                disabled={!editStaffName.trim() || isUpdatingStaff}
                onClick={handleSaveStaff}
              >
                {isUpdatingStaff ? 'Saving Changes...' : 'Save Staff Changes'}
              </Button>

              {isOwnerUser && selectedUser.id !== currentUser?.id && (
                <button
                  type="button"
                  disabled={isDeletingStaff}
                  onClick={handleDeleteStaff}
                  className="w-full h-11 rounded-xl bg-danger/10 text-danger hover:bg-danger/20 font-semibold text-subhead transition-colors flex items-center justify-center gap-2"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{isDeletingStaff ? 'Removing Staff...' : 'Remove Staff Member'}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </Sheet>

      {/* Add Staff Sheet */}
      <Sheet
        open={addStaffOpen}
        onOpenChange={setAddStaffOpen}
        title={t('settings.addStaff', 'Add Staff Member')}
        description="Provision staff account with custom role name and granular access permissions"
      >
        <div className="flex flex-col gap-4 pt-2 pb-6 max-h-[80vh] overflow-y-auto">
          {/* Account Privacy & Security Notice */}
          <div className="p-3 bg-accent-soft/40 rounded-xl border border-accent/20 flex items-start gap-2.5 text-caption text-label-2">
            <ShieldCheck className="w-4 h-4 text-accent shrink-0 mt-0.5" />
            <span>
              Staff set their own secure PIN upon first login. As the owner, you configure their title and access permissions, but cannot access their account.
            </span>
          </div>

          <div>
            <label htmlFor="new-staff-name" className="text-caption font-semibold uppercase text-label-2 mb-1.5 block">
              Staff Full Name *
            </label>
            <input
              id="new-staff-name"
              type="text"
              placeholder="e.g. Vikas Sharma"
              value={newStaffName}
              onChange={(e) => setNewStaffName(e.target.value)}
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="new-staff-phone" className="text-caption font-semibold uppercase text-label-2 mb-1.5 block">
                Mobile Number (WhatsApp) *
              </label>
              <input
                id="new-staff-phone"
                type="tel"
                placeholder="+91 98765 00000"
                value={newStaffPhone}
                onChange={(e) => setNewStaffPhone(e.target.value)}
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label font-mono focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
              />
            </div>

            <div>
              <label htmlFor="new-staff-pin" className="text-caption font-semibold uppercase text-label-2 mb-1.5 block">
                Initial 4-Digit Login PIN *
              </label>
              <input
                id="new-staff-pin"
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder="1234"
                value={newStaffPin}
                onChange={(e) => setNewStaffPin(e.target.value.replace(/\D/g, ''))}
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead font-mono font-bold tracking-widest text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
              />
            </div>
          </div>

          {/* Multi-Company Branch Selection for New Staff */}
          <div className="flex flex-col gap-2 p-3 bg-fill/30 rounded-xl border border-separator/40">
            <div className="flex items-center justify-between">
              <span className="text-caption font-semibold uppercase text-label-2">
                Assigned Company Branches
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setNewStaffCompanyIds('all')}
                  className={`px-2 py-0.5 rounded-md text-caption font-semibold transition-colors ${
                    newStaffCompanyIds === 'all'
                      ? 'bg-accent text-white'
                      : 'bg-surface text-label-2 border border-separator/50'
                  }`}
                >
                  All Companies
                </button>
                {companies.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setNewStaffCompanyIds(
                        Array.isArray(newStaffCompanyIds) && newStaffCompanyIds.length > 0
                          ? newStaffCompanyIds
                          : [companies[0]!.id]
                      )
                    }
                    className={`px-2 py-0.5 rounded-md text-caption font-semibold transition-colors ${
                      Array.isArray(newStaffCompanyIds)
                        ? 'bg-accent text-white'
                        : 'bg-surface text-label-2 border border-separator/50'
                    }`}
                  >
                    Specific Branches
                  </button>
                )}
              </div>
            </div>

            {Array.isArray(newStaffCompanyIds) ? (
              <div className="grid grid-cols-1 gap-1.5 pt-1">
                {companies.map((comp) => {
                  const checked = newStaffCompanyIds.includes(comp.id);
                  return (
                    <label
                      key={comp.id}
                      className="flex items-center justify-between p-2 rounded-lg bg-surface border border-separator/40 cursor-pointer hover:bg-fill/40"
                    >
                      <div className="flex flex-col">
                        <span className="text-subhead font-semibold text-label">{comp.name}</span>
                        <span className="text-caption text-label-3">FY {comp.financialYear}</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          if (checked) {
                            const next = newStaffCompanyIds.filter((id) => id !== comp.id);
                            setNewStaffCompanyIds(next.length > 0 ? next : [comp.id]);
                          } else {
                            setNewStaffCompanyIds([...newStaffCompanyIds, comp.id]);
                          }
                        }}
                        className="w-4 h-4 accent-accent rounded"
                      />
                    </label>
                  );
                })}
              </div>
            ) : (
              <span className="text-caption text-label-2">
                Access granted to all {companies.length || 1} company branches.
              </span>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="new-staff-custom-role" className="text-caption font-semibold uppercase text-label-2 block">
                Custom Role Title (Job Title)
              </label>
              <span className="text-caption text-label-3">Optional</span>
            </div>
            <input
              id="new-staff-custom-role"
              type="text"
              placeholder="e.g. Senior Collection Agent, Field Sales Head"
              value={newStaffCustomRoleName}
              onChange={(e) => setNewStaffCustomRoleName(e.target.value)}
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="new-staff-role" className="text-caption font-semibold uppercase text-label-2 block">
                Base Security Role
              </label>
              <span className="text-caption text-label-3">Presets standard permissions</span>
            </div>
            <select
              id="new-staff-role"
              value={newStaffRole}
              onChange={(e) => {
                const nextRole = e.target.value as Role;
                setNewStaffRole(nextRole);
                const rolePerms = ROLE_PERMISSIONS[nextRole] || ROLE_PERMISSIONS.viewer;
                setNewStaffPermissions(PERMISSION_KEYS.filter((k) => rolePerms[k]));
              }}
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
            >
              <option value="sales">Sales (Challans & stock lookup)</option>
              <option value="accounts">Accounts (Ledgers, bills & reminders)</option>
              <option value="stock_keeper">Stock Keeper (Adjustments & godowns)</option>
              <option value="admin">Admin (All operations except billing)</option>
              <option value="viewer">Viewer (Read only)</option>
            </select>
          </div>

          {/* Granular Custom Permissions */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Lock className="w-4 h-4 text-accent" />
                <span className="text-caption uppercase text-label-2 font-bold tracking-wide">
                  Custom Permissions ({newStaffPermissions.length}/{PERMISSION_KEYS.length})
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const assignableKeys = isDevUser
                      ? [...PERMISSION_KEYS]
                      : isOwnerUser
                      ? (newStaffRole === 'admin' ? [...OPERATIONAL_PERMISSION_KEYS, 'settings.manage' as PermissionKey] : [...OPERATIONAL_PERMISSION_KEYS])
                      : [...OPERATIONAL_PERMISSION_KEYS];
                    setNewStaffPermissions(assignableKeys);
                  }}
                  className="text-caption text-accent font-semibold hover:underline"
                >
                  Select All
                </button>
                <span className="text-label-3">·</span>
                <button
                  type="button"
                  onClick={() => setNewStaffPermissions([])}
                  className="text-caption text-label-3 font-semibold hover:underline"
                >
                  Clear All
                </button>
              </div>
            </div>

            <div className="border border-separator/40 rounded-xl overflow-hidden bg-surface divide-y divide-separator/30">
              {visiblePermissionGroups.map((group) => (
                <div key={group.name} className="p-3">
                  <span className="text-caption uppercase font-bold text-label-3 block mb-2 tracking-wider">
                    {group.name}
                  </span>
                  <div className="space-y-2">
                    {group.keys.map((perm) => {
                      const isGranted = newStaffPermissions.includes(perm);
                      return (
                        <label
                          key={perm}
                          className="flex items-center justify-between py-1.5 px-2 rounded-lg hover:bg-fill/50 cursor-pointer transition-colors"
                        >
                          <div className="flex flex-col">
                            <span className="text-subhead font-medium text-label leading-snug">
                              {formatPermissionLabel(perm)}
                            </span>
                            <span className="text-[11px] font-mono text-label-3">
                              {perm}
                            </span>
                          </div>
                          <input
                            type="checkbox"
                            checked={isGranted}
                            onChange={() => {
                              if (isGranted) {
                                setNewStaffPermissions(newStaffPermissions.filter((k) => k !== perm));
                              } else {
                                setNewStaffPermissions([...newStaffPermissions, perm]);
                              }
                            }}
                            className="w-5 h-5 rounded-md text-accent border-separator focus:ring-accent/40"
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <Button
            fullWidth
            disabled={!newStaffName.trim() || !newStaffPhone.trim() || isCreatingStaff}
            onClick={handleAddStaff}
          >
            {isCreatingStaff ? 'Creating Staff Account...' : 'Create Staff Account'}
          </Button>
        </div>
      </Sheet>

      {/* Edit Active Company Sheet */}
      <Sheet
        open={editCompanyOpen}
        onOpenChange={setEditCompanyOpen}
        title="Edit Organization Details"
        description="Configure active company name, Tally synchronization & GSTIN"
      >
        <div className="flex flex-col gap-4 pt-2">
          <div>
            <label htmlFor="edit-company-name" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
              Company / Business Name
            </label>
            <input
              id="edit-company-name"
              type="text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="e.g. Apex Industries"
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
            />
          </div>

          <div>
            <label htmlFor="edit-tally-name" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
              Tally Company Name (Exact Match)
            </label>
            <input
              id="edit-tally-name"
              type="text"
              value={tallyName}
              onChange={(e) => setTallyName(e.target.value)}
              placeholder="e.g. Apex Industries (2026-27)"
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
            />
            <span className="text-[11px] text-label-3 mt-1 block">
              Must match the active company name in your office TallyPrime.
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="edit-company-fy" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
                Financial Year
              </label>
              <input
                id="edit-company-fy"
                type="text"
                value={financialYear}
                onChange={(e) => setFinancialYear(e.target.value)}
                placeholder="2026-27"
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label htmlFor="edit-company-gstin" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
                GSTIN Number
              </label>
              <input
                id="edit-company-gstin"
                type="text"
                value={gstin}
                onChange={(e) => setGstin(e.target.value.toUpperCase())}
                placeholder="03AABCM1234F1Z1"
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label font-mono uppercase focus:outline-none focus:border-accent"
              />
            </div>
          </div>

          <Button fullWidth onClick={handleSaveCompany} disabled={!companyName.trim()}>
            Save Company Details
          </Button>
        </div>
      </Sheet>

      {/* Add New Company Sheet */}
      <Sheet
        open={addCompanyOpen}
        onOpenChange={setAddCompanyOpen}
        title="Add New Organization"
        description="Register a new business entity for multi-company management"
      >
        <div className="flex flex-col gap-4 pt-2">
          <div>
            <label htmlFor="add-company-name" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
              Organization Name
            </label>
            <input
              id="add-company-name"
              type="text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="e.g. Apex Global Exports Ltd"
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
            />
          </div>

          <div>
            <label htmlFor="add-tally-name" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
              Tally Company Name
            </label>
            <input
              id="add-tally-name"
              type="text"
              value={tallyName}
              onChange={(e) => setTallyName(e.target.value)}
              placeholder="Matches TallyPrime company name"
              className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="add-company-fy" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
                Financial Year
              </label>
              <input
                id="add-company-fy"
                type="text"
                value={financialYear}
                onChange={(e) => setFinancialYear(e.target.value)}
                placeholder="2026-27"
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label focus:outline-none focus:border-accent"
              />
            </div>
            <div>
              <label htmlFor="add-company-gstin" className="text-caption font-semibold uppercase text-label-2 mb-1 block">
                GSTIN Number (Optional)
              </label>
              <input
                id="add-company-gstin"
                type="text"
                value={gstin}
                onChange={(e) => setGstin(e.target.value.toUpperCase())}
                placeholder="03AABCM5678F1Z2"
                className="w-full h-11 px-3 bg-surface border border-separator/40 rounded-xl text-subhead text-label font-mono uppercase focus:outline-none focus:border-accent"
              />
            </div>
          </div>

          <Button fullWidth onClick={handleCreateCompany} disabled={!companyName.trim()}>
            Create Organization
          </Button>
        </div>
      </Sheet>

      {/* Role Permissions Matrix Sheet */}
      <Sheet
        open={permissionsModalOpen}
        onOpenChange={setPermissionsModalOpen}
        title="Customize Role Permissions"
        description="Fine-tune operational permissions for this staff role"
      >
        <div className="flex flex-col gap-4 pt-2">
          {/* Role Selector Tabs */}
          <div className="flex items-center gap-1.5 p-1 bg-fill rounded-xl overflow-x-auto">
            {(['owner', 'admin', 'accounts', 'sales', 'stock_keeper'] as Role[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setSelectedRoleForPerms(r)}
                className={`flex-1 py-1 px-2.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all capitalize ${
                  selectedRoleForPerms === r
                    ? 'bg-surface text-label shadow-sm font-bold'
                    : 'text-label-2 hover:text-label'
                }`}
              >
                {r.replace('_', ' ')}
              </button>
            ))}
          </div>

          {/* Permissions Toggle List */}
          <div className="flex flex-col rounded-2xl bg-surface border border-separator/40 divide-y divide-separator/30 max-h-[50vh] overflow-y-auto">
            {PERMISSION_KEYS.filter((p) => p !== 'clients.manage' || isDevUser).map((perm) => {
              const isAllowed = rolePermissions[selectedRoleForPerms]?.[perm] ?? false;
              const isLocked =
                selectedRoleForPerms === 'owner' ||
                (!isDevUser && perm === 'clients.manage') ||
                (!isOwnerUser && (perm === 'users.manage' || perm === 'settings.manage'));

              return (
                <div
                  key={perm}
                  className="p-3 flex items-center justify-between text-subhead hover:bg-fill/20 transition-colors"
                >
                  <div className="flex flex-col pr-3">
                    <span className="text-subhead font-medium text-label">
                      {formatPermissionLabel(perm)}
                    </span>
                    <span className="text-[11px] font-mono text-label-3">
                      {perm}
                    </span>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={isAllowed}
                    aria-label={formatPermissionLabel(perm)}
                    disabled={isLocked || !isOwnerUser}
                    onClick={() => void handleTogglePermission(selectedRoleForPerms, perm)}
                    className={`w-11 h-6 rounded-full transition-colors relative focus:outline-none disabled:opacity-50 ${
                      isAllowed ? 'bg-accent' : 'bg-fill'
                    }`}
                  >
                    <span
                      className={`block w-5 h-5 rounded-full bg-white shadow-md transform transition-transform ${
                        isAllowed ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              );
            })}
          </div>

          <Button fullWidth onClick={() => setPermissionsModalOpen(false)}>
            Apply & Close
          </Button>
        </div>
      </Sheet>

      {/* Install Help Sheet */}
      <Sheet
        open={installHelpOpen}
        onOpenChange={setInstallHelpOpen}
        title={`Install ${currentTenant?.name || 'Companion'} App`}
        description="Add the app to your home screen for fast offline access."
      >
        <div className="flex flex-col gap-4 py-2 text-subhead">
          <div className="p-3.5 bg-fill/40 rounded-xl border border-separator/30 flex flex-col gap-2">
            <span className="font-bold text-label text-headline">🤖 Android Phone (Google Chrome)</span>
            <ol className="list-decimal pl-5 text-label-2 text-subhead flex flex-col gap-1.5">
              <li>Direct install: Tap <strong>Download Android APK</strong> below to directly install the app on your phone.</li>
              <li>Or via Chrome: Open Chrome menu (<strong>⋮</strong>) &gt; Tap <strong>"Install app"</strong>.</li>
              <li>If prompted, allow <em>"Install unknown apps"</em> in your Android settings.</li>
            </ol>
            <a
              href="/manohar-traders.apk"
              download="manohar-traders.apk"
              className="mt-2 inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-accent text-white font-medium rounded-xl text-subhead hover:bg-accent/90 transition-colors shadow-sm"
            >
              <Download className="w-4 h-4" /> Download Android APK (703 KB)
            </a>
          </div>

          <div className="p-3.5 bg-fill/40 rounded-xl border border-separator/30 flex flex-col gap-2">
            <span className="font-bold text-label text-headline">🍎 iPhone / iPad (Safari)</span>
            <ol className="list-decimal pl-5 text-label-2 text-subhead flex flex-col gap-1.5">
              <li>Tap the <strong>Share</strong> button (the square box with an arrow pointing up at the bottom).</li>
              <li>Scroll down and tap <strong>"Add to Home Screen"</strong>.</li>
              <li>Tap <strong>Add</strong> in the top-right corner.</li>
            </ol>
          </div>

          <div className="p-3.5 bg-fill/40 rounded-xl border border-separator/30 flex flex-col gap-2">
            <span className="font-bold text-label text-headline">💻 Computer (Chrome / Edge)</span>
            <ol className="list-decimal pl-5 text-label-2 text-subhead flex flex-col gap-1.5">
              <li>Click the <strong>Install</strong> icon in the address bar (next to the star icon).</li>
              <li>Click <strong>Install</strong> to add it to your desktop taskbar.</li>
            </ol>
          </div>

          <Button fullWidth onClick={() => setInstallHelpOpen(false)} className="mt-2">
            Done
          </Button>
        </div>
      </Sheet>
    </LargeTitleScreen>
  );
};
