import { Agent, Company, getTodayIST } from '@saas/shared';

export type TallyConnectionState =
  | 'online'
  | 'company_not_open'
  | 'tally_offline'
  | 'agent_offline';

export interface ResolvedSyncStatus {
  state: TallyConnectionState;
  label: string;
  shortLabel: string;
  dotClass: string;
  tone: 'ok' | 'warn' | 'neutral';
  detail?: string;
  pcAgentOnline: boolean;
  tallyOnline: boolean;
  companyOpenInTally: boolean;
  activeCompany?: Company;
}

function normalizeCompanyName(value?: string): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isCompanyOpenInTally(
  company: Company | undefined,
  openTallyCompanies: string[] | undefined
): boolean {
  if (!company || !Array.isArray(openTallyCompanies)) return true;
  if (openTallyCompanies.length === 0) return false;
  const targets = [
    normalizeCompanyName(company.tallyName),
    normalizeCompanyName(company.name),
  ].filter(Boolean);
  if (targets.length === 0) return true;
  return openTallyCompanies.some((openName) => {
    const normalized = normalizeCompanyName(openName);
    return normalized !== '' && targets.includes(normalized);
  });
}

/**
 * Resolves the accurate live connection state by distinguishing:
 * 1. PC Agent offline
 * 2. PC Agent online, TallyPrime offline / unreachable
 * 3. PC Agent & TallyPrime online, but selected company is not open in TallyPrime
 * 4. Fully online & ready
 */
export function resolveSyncStatus(
  agent: Agent | undefined | null,
  companies: Company[],
  currentCompanyId: string | 'all'
): ResolvedSyncStatus {
  const activeCompany =
    currentCompanyId !== 'all'
      ? companies.find((c) => c.id === currentCompanyId)
      : undefined;

  if (!agent) {
    const relevant = activeCompany ? [activeCompany] : companies;
    const anyOnline = relevant.some((c) => c.agentStatus === 'online');
    return anyOnline
      ? {
          state: 'online',
          label: 'Tally Online',
          shortLabel: 'Tally Online',
          dotClass: 'bg-ok',
          tone: 'ok',
          pcAgentOnline: true,
          tallyOnline: true,
          companyOpenInTally: true,
          activeCompany,
        }
      : {
          state: 'agent_offline',
          label: 'PC Agent Offline',
          shortLabel: 'PC Offline',
          dotClass: 'bg-label-3',
          tone: 'neutral',
          detail: 'Office PC sync agent is offline.',
          pcAgentOnline: false,
          tallyOnline: false,
          companyOpenInTally: false,
          activeCompany,
        };
  }

  const pcAgentOnline = agent.status === 'online';
  if (!pcAgentOnline) {
    return {
      state: 'agent_offline',
      label: 'PC Agent Offline',
      shortLabel: 'PC Offline',
      dotClass: 'bg-label-3',
      tone: 'neutral',
      detail: 'Office PC sync agent is offline. Check that the Windows agent is running.',
      pcAgentOnline: false,
      tallyOnline: false,
      companyOpenInTally: false,
      activeCompany,
    };
  }

  const tallyOnline = agent.tallyStatus !== 'offline';
  if (!tallyOnline) {
    return {
      state: 'tally_offline',
      label: 'TallyPrime Offline',
      shortLabel: 'Tally Offline',
      dotClass: 'bg-warn',
      tone: 'warn',
      detail:
        agent.tallyError ||
        'Office PC agent is online, but TallyPrime is closed or not responding.',
      pcAgentOnline: true,
      tallyOnline: false,
      companyOpenInTally: false,
      activeCompany,
    };
  }

  if (
    activeCompany &&
    Array.isArray(agent.openTallyCompanies) &&
    !isCompanyOpenInTally(activeCompany, agent.openTallyCompanies)
  ) {
    const expectedName = activeCompany.tallyName || activeCompany.name;
    const openSummary =
      agent.openTallyCompanies.length > 0
        ? ` Currently open in Tally: ${agent.openTallyCompanies.join(', ')}.`
        : ' No company is currently open in TallyPrime.';
    return {
      state: 'company_not_open',
      label: 'Not Open in Tally',
      shortLabel: 'Not Open',
      dotClass: 'bg-warn',
      tone: 'warn',
      detail: `Open "${expectedName}" in TallyPrime to sync live.${openSummary}`,
      pcAgentOnline: true,
      tallyOnline: true,
      companyOpenInTally: false,
      activeCompany,
    };
  }

  return {
    state: 'online',
    label: 'Tally Online',
    shortLabel: 'Tally Online',
    dotClass: 'bg-ok',
    tone: 'ok',
    pcAgentOnline: true,
    tallyOnline: true,
    companyOpenInTally: true,
    activeCompany,
  };
}

/**
 * Pure IST calendar date range presets (avoids UTC off-by-one between 00:00–05:30 IST).
 */
export function getISTDateRangePreset(
  preset: 'today' | 'this_month' | 'last_30_days'
): { startDate: string; endDate: string } {
  const today = getTodayIST();
  if (preset === 'today') {
    return { startDate: today, endDate: today };
  }
  const [yStr, mStr, dStr] = today.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (preset === 'this_month') {
    const firstDay = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDateNum = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const lastDay = `${y}-${String(m).padStart(2, '0')}-${String(lastDateNum).padStart(2, '0')}`;
    return { startDate: firstDay, endDate: lastDay };
  }
  const endMs = Date.UTC(y, m - 1, d);
  const startDate = new Date(endMs - 30 * 86400000).toISOString().slice(0, 10);
  return { startDate, endDate: today };
}

export function formatSafeFileName(raw: string, fallback = 'document'): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9-_ ]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || fallback;
}

export function getDefaultFinancialYearStart(companyFY?: string): string {
  const match = (companyFY || '').match(/^(\d{4})/);
  if (match?.[1]) return match[1];
  const today = getTodayIST();
  const [yStr, mStr] = today.split('-');
  const year = Number(yStr) || 2026;
  const month = Number(mStr) || 4;
  return String(month >= 4 ? year : year - 1);
}
