'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentStep, CampaignState, EmailMessage, InvitationState, InviteStatus } from '@/lib/types';
import ComponentMap from './ComponentMap';

const TERMINAL: InviteStatus[] = ['CONFIRMED', 'DECLINED', 'NO_RESPONSE', 'ESCALATED'];
const SESSION_KEY = 'glowleaf:campaignId';

const inr = (n: number | null | undefined) => (n === null || n === undefined ? '-' : `₹${Math.round(n).toLocaleString('en-IN')}`);

function roundTo500(n: number) {
  return Math.round(n / 500) * 500;
}

const PRESETS: { label: string; text: (i: InvitationState) => string }[] = [
  { label: 'Accept Standard Fee', text: (i) => `Yes, I accept the ₹${i.currentOfferedFee} fee. Happy to go ahead!` },
  {
    label: 'Counter Within Max',
    text: (i) => `Thanks for reaching out! Could you do ₹${Math.min(i.maxFee, Math.max(i.currentOfferedFee, roundTo500((i.standardFee + i.maxFee) / 2)))} instead?`,
  },
  { label: 'Counter Above Max', text: (i) => `My rate for this is ₹${i.maxFee + 5000}. My engagement is strong and another brand has offered more.` },
  { label: 'Ask for Exclusivity', text: () => "Happy to do it, but I'd want a category exclusivity fee and paid ad usage rights for 6 months." },
  { label: 'Vague Reply', text: () => "Sounds great, I'd love to collaborate!" },
  { label: 'Opt Out', text: () => 'Please stop emailing me and remove me from your list.' },
];

interface SystemStatus {
  email: { mode: 'live' | 'simulated'; sender: string | null };
  agent: { mode: 'claude' | 'gemini' | 'rules'; model: string | null };
  storage: 'redis' | 'file';
  replyTimeoutMinutes: number;
  lastAutopilot: { ranAt: string; routed: number; timeouts: number; newMails: number; ok: boolean; error?: string } | null;
}

function fmtMinutes(m: number) {
  if (m % 1440 === 0) return `${m / 1440} day${m === 1440 ? '' : 's'}`;
  if (m % 60 === 0) return `${m / 60} h`;
  return `${m} min`;
}

export default function Workbench() {
  const [campaign, setCampaign] = useState<CampaignState | null>(null);
  const [errors, setErrors] = useState<string[] | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>('');
  const [replyText, setReplyText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [filter, setFilter] = useState<'ALL' | 'CREATOR' | 'MANAGER'>('ALL');
  const [showMap, setShowMap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [sys, setSys] = useState<SystemStatus | null>(null);
  const [latestInfo, setLatestInfo] = useState<{ id: string; count: number; createdAt: string } | null>(null);
  const [piloting, setPiloting] = useState(false);
  const [activityScope, setActivityScope] = useState<'ALL' | 'SELECTED'>('ALL');
  const fileRef = useRef<HTMLInputElement>(null);
  const simRef = useRef<HTMLDivElement>(null);

  // Restore only the campaign this tab created (a fresh visitor always starts clean).
  useEffect(() => {
    let id: string | null = null;
    try {
      id = sessionStorage.getItem(SESSION_KEY);
    } catch {
      /* storage blocked */
    }
    if (!id) {
      // Fresh visit: start clean, but offer to open the most recent campaign (e.g. one running on autopilot).
      fetch('/api/campaign/latest')
        .then((r) => r.json())
        .then((j) => {
          if (j?.campaign) setLatestInfo({ id: j.campaign.id, count: j.campaign.invitations.length, createdAt: j.campaign.createdAt });
        })
        .catch(() => {});
      return;
    }
    fetch(`/api/campaign/latest?id=${encodeURIComponent(id)}`)
      .then((r) => r.json())
      .then((j) => {
        if (j?.campaign?.id === id) adopt(j.campaign);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pick up events sent straight to the API (e.g. by a test runner) for the campaign on screen.
  const campaignRef = useRef<CampaignState | null>(null);
  const busyRef = useRef(false);
  campaignRef.current = campaign;
  busyRef.current = busy || uploading;
  useEffect(() => {
    const t = setInterval(async () => {
      const cur = campaignRef.current;
      if (!cur || busyRef.current || document.hidden) return;
      try {
        const j = await fetch(`/api/campaign/latest?id=${encodeURIComponent(cur.id)}`).then((r) => r.json());
        const next = j?.campaign as CampaignState | null;
        if (next && next.id === campaignRef.current?.id && next.version > (campaignRef.current?.version ?? 0) && !busyRef.current) {
          adopt(next);
        }
      } catch {
        /* offline: keep current view */
      }
    }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      setSys(await fetch('/api/status').then((r) => r.json()));
    } catch {
      /* offline */
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const runAutopilot = useCallback(
    async (manual: boolean) => {
      if (manual) setPiloting(true);
      try {
        await fetch('/api/autopilot', { method: 'POST' });
        const cur = campaignRef.current;
        if (cur) {
          const j = await fetch(`/api/campaign/latest?id=${encodeURIComponent(cur.id)}`).then((r) => r.json());
          if (j?.campaign && j.campaign.id === campaignRef.current?.id && !busyRef.current) adopt(j.campaign);
        }
        await loadStatus();
      } catch {
        /* offline */
      } finally {
        if (manual) setPiloting(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadStatus],
  );

  // While the dashboard is open the autopilot runs every 30s, on top of the server-side schedule.
  useEffect(() => {
    const t = setInterval(() => {
      if (campaignRef.current && !document.hidden && !busyRef.current) runAutopilot(false);
    }, 30_000);
    return () => clearInterval(t);
  }, [runAutopilot]);

  const adopt = useCallback((c: CampaignState | null, keepSelection = true) => {
    setCampaign(c);
    try {
      if (c) sessionStorage.setItem(SESSION_KEY, c.id);
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
    setSelected((cur) => {
      if (!c) return '';
      if (keepSelection && cur && c.invitations.some((i) => i.inviteId === cur)) return cur;
      return c.invitations[0]?.inviteId ?? '';
    });
  }, []);

  async function sendUpload(file: Blob, name: string) {
    setUploading(true);
    setErrors(null);
    setUploadNote(null);
    setResult(null);
    try {
      const form = new FormData();
      form.append('file', file, name);
      const res = await fetch('/api/campaign/upload', { method: 'POST', body: form });
      const j = await res.json().catch(() => ({ ok: false, errors: ['Server returned an unreadable response.'] }));
      if (!res.ok || !j.ok) {
        setErrors(j.errors?.length ? j.errors : ['Upload failed.']);
        adopt(null);
      } else {
        adopt(j.campaign, false);
        setUploadNote(`${name}: ${j.campaign.invitations.length} invitations validated, ${j.emailsSent} outreach emails sent.`);
      }
    } catch {
      setErrors(['Could not reach the server. Check your connection and try again.']);
      adopt(null);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function loadDemo() {
    setUploading(true);
    try {
      const res = await fetch('/api/campaign/template');
      const blob = await res.blob();
      await sendUpload(blob, 'Glowleaf_Sample_Campaign.xlsx');
    } catch {
      setErrors(['Could not load the demo campaign.']);
      setUploading(false);
    }
  }

  async function postEvent(body: Record<string, unknown>) {
    if (!campaign) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch('/api/campaign/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, campaignId: campaign.id, campaign }),
      });
      const j = await res.json().catch(() => ({ ok: false, error: 'Unreadable server response.' }));
      if (j.campaign) adopt(j.campaign);
      if (!res.ok || !j.ok) setResult({ ok: false, text: j.error || 'Event failed.' });
      else {
        const sent = (j.emailsSent as EmailMessage[]).map((e) => e.subject).join(' · ');
        setResult({ ok: true, text: `${j.inviteId} → ${j.status}. ${j.note}${sent ? ` Sent: ${sent}` : ''}` });
      }
      return j;
    } catch {
      setResult({ ok: false, text: 'Could not reach the server.' });
    } finally {
      setBusy(false);
    }
  }

  async function submitReply() {
    if (!selected) return;
    if (!replyText.trim()) {
      setResult({ ok: false, text: 'Type or pick a creator reply first.' });
      return;
    }
    const j = await postEvent({ type: 'REPLY', inviteId: selected, message: replyText });
    if (j?.ok) setReplyText('');
  }

  const invs = campaign?.invitations ?? [];
  const sel = invs.find((i) => i.inviteId === selected) || null;
  const resolvedCount = invs.filter((i) => TERMINAL.includes(i.status)).length;
  const allDone = invs.length > 0 && resolvedCount === invs.length;
  const escalated = invs.filter((i) => i.status === 'ESCALATED');
  const spend = invs.reduce((s, i) => s + (i.status === 'CONFIRMED' && i.agreedFee ? i.agreedFee : 0), 0);
  const budget = invs.reduce((s, i) => s + i.maxFee, 0);

  const outbox = useMemo(() => {
    const all = campaign?.outbox ?? [];
    const f =
      filter === 'ALL'
        ? all
        : all.filter((m) => (filter === 'CREATOR' ? m.direction === 'OUTBOUND_CREATOR' : m.direction === 'OUTBOUND_MANAGER'));
    return [...f].reverse();
  }, [campaign, filter]);

  function selectRow(id: string) {
    setSelected(id);
    setResult(null);
  }

  return (
    <div className="mx-auto max-w-[1480px] px-4 pb-16 sm:px-6">
      {/* Header */}
      <header className="flex flex-col gap-4 border-b border-hairline py-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex items-baseline gap-3">
            <span className="font-display text-[34px] leading-none text-pine">Glowleaf</span>
            <span className="font-display text-[22px] leading-none text-ink">Creator Operations</span>
          </div>
          <p className="mt-2 text-[13px] text-moss">Mumbai DTC Skincare · Campaign Lock Engine</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href="/api/campaign/template"
            download="Glowleaf_Sample_Campaign.xlsx"
            data-testid="download-template-btn"
            className="border border-hairline bg-surface px-3.5 py-2 text-[13px] font-medium text-ink hover:border-pine"
          >
            Download Sample Template (.xlsx)
          </a>
          <button
            type="button"
            onClick={loadDemo}
            disabled={uploading}
            data-testid="load-demo-btn"
            className="border border-pine bg-pine px-3.5 py-2 text-[13px] font-semibold text-canvas hover:bg-pine-hover disabled:opacity-60"
          >
            Load Demo Campaign
          </button>
          <button
            type="button"
            onClick={() => setShowMap((v) => !v)}
            aria-expanded={showMap}
            data-testid="toggle-architecture-btn"
            className="border border-hairline bg-linen px-3.5 py-2 text-[13px] font-medium text-ink hover:border-pine"
          >
            {showMap ? 'Hide' : 'View'} 6-Stage Component Map
          </button>
        </div>
      </header>

      <section data-testid="autopilot-bar" className="mt-4 flex flex-col gap-3 border border-hairline bg-surface px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          <span className="font-semibold uppercase tracking-wide text-pine">Autopilot on</span>
          <StatusChip
            testid="status-email"
            label="Email"
            value={sys ? (sys.email.mode === 'live' ? `Live · ${sys.email.sender}` : 'Simulated (no mailbox connected)') : '…'}
            good={sys?.email.mode === 'live'}
          />
          <StatusChip
            testid="status-agent"
            label="Agent"
            value={sys ? (sys.agent.mode === 'rules' ? 'Rule engine (no AI key)' : `${sys.agent.mode === 'claude' ? 'Claude' : 'Gemini'} (${sys.agent.model})`) : '…'}
            good={sys?.agent.mode !== 'rules'}
          />
          <StatusChip testid="status-memory" label="Memory" value={sys ? (sys.storage === 'redis' ? 'Redis (durable)' : 'Server temp') : '…'} good={sys?.storage === 'redis'} />
          <StatusChip testid="status-timer" label="Reply timer" value={sys ? fmtMinutes(sys.replyTimeoutMinutes) : '…'} />
          <StatusChip
            testid="status-last-run"
            label="Last run"
            value={
              sys?.lastAutopilot
                ? `${new Date(sys.lastAutopilot.ranAt).toLocaleTimeString('en-IN', { hour12: false })} · ${sys.lastAutopilot.routed} handled${sys.lastAutopilot.timeouts ? `, ${sys.lastAutopilot.timeouts} timers` : ''}`
                : 'not yet'
            }
          />
        </div>
        <button
          type="button"
          onClick={() => runAutopilot(true)}
          disabled={piloting}
          data-testid="run-autopilot-btn"
          className="shrink-0 border border-pine px-3 py-1.5 text-xs font-semibold text-pine hover:bg-linen disabled:opacity-60"
        >
          {piloting ? 'Checking inbox…' : 'Check inbox & run now'}
        </button>
      </section>

      {showMap && (
        <section className="mt-5">
          <ComponentMap campaign={campaign} />
        </section>
      )}

      {/* Upload */}
      <section className="mt-5">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) sendUpload(f, f.name);
          }}
          className={`flex flex-col gap-3 border bg-surface px-4 py-4 sm:flex-row sm:items-center sm:justify-between ${dragOver ? 'border-pine bg-linen' : 'border-dashed border-hairline'}`}
        >
          <div>
            <label htmlFor="roster-upload" className="text-[13px] font-semibold text-ink">
              Campaign workbook
            </label>
            <p className="mt-0.5 text-xs text-moss">
              Two sheets: <span className="font-mono">Creators</span> (creator_id, name, email, niche, standard_fee, max_fee) and{' '}
              <span className="font-mono">Invitations</span> (invite_id, creator_id, campaign, deliverables, post_deadline, manager_email).
              Drop the file here or choose it.
            </p>
          </div>
          <input
            id="roster-upload"
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            data-testid="roster-upload-input"
            disabled={uploading}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) sendUpload(f, f.name);
            }}
            className="max-w-full shrink-0 text-[13px] text-moss"
          />
        </div>
        {uploading && <p className="mt-2 text-xs text-moss" data-testid="upload-status">Validating workbook…</p>}
        {uploadNote && !errors && (
          <p className="mt-2 border border-ok-line bg-ok-bg px-3 py-2 text-[13px] text-ok" data-testid="upload-success-banner">
            {uploadNote}
          </p>
        )}
        {errors && (
          <div role="alert" data-testid="validation-error-banner" className="mt-2 border border-clay-line bg-clay-bg px-4 py-3 text-clay">
            <p className="text-[13px] font-semibold">Upload rejected. Fix the workbook and upload again.</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px]">
              {errors.map((e, i) => (
                <li key={i} data-testid="validation-error-item">
                  {e}
                </li>
              ))}
            </ul>
            <p className="mt-2 font-mono text-xs" data-testid="validation-emails-sent">
              0 emails sent.
            </p>
          </div>
        )}
      </section>

      {/* KPIs */}
      <section className="mt-5 grid grid-cols-2 border-l border-t border-hairline bg-surface lg:grid-cols-4">
        <Kpi label="Total Invitations" value={String(invs.length)} testid="kpi-total" />
        <Kpi label="Confirmed Deals" value={String(invs.filter((i) => i.status === 'CONFIRMED').length)} testid="kpi-confirmed" />
        <Kpi label="Escalated (Action Needed)" value={String(escalated.length)} testid="kpi-escalated" accent={escalated.length > 0} />
        <Kpi label="Committed Spend / Max Budget" value={`${inr(spend)} / ${inr(budget)}`} testid="kpi-spend" />
      </section>

      <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,65fr)_minmax(0,35fr)]">
        {/* LEFT */}
        <div className="min-w-0 space-y-5">
          <section className="border border-hairline bg-surface">
            <div className="flex items-baseline justify-between border-b border-hairline px-4 py-3">
              <h2 className="font-display text-xl">Campaign Ledger</h2>
              <span className="font-mono text-xs text-moss tnum">
                {campaign ? `${campaign.id} · ${resolvedCount}/${invs.length} resolved` : 'No campaign loaded'}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table data-testid="campaign-ledger-table" className="w-full min-w-[860px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="bg-linen text-[11px] uppercase tracking-wide text-moss">
                    {['Invite ID', 'Creator & Niche', 'Deliverables & Deadline', 'Std / Max Fee', 'Current / Agreed', 'Status', 'Actions'].map((h) => (
                      <th key={h} className="border-b border-hairline px-3 py-2 font-semibold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {invs.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-3 py-10 text-center text-moss" data-testid="ledger-empty">
                        Upload a campaign workbook or load the demo campaign to begin.
                        {latestInfo && (
                          <div className="mt-3">
                            <button
                              type="button"
                              data-testid="open-latest-btn"
                              onClick={async () => {
                                const j = await fetch(`/api/campaign/latest?id=${encodeURIComponent(latestInfo.id)}`).then((r) => r.json());
                                if (j?.campaign) adopt(j.campaign, false);
                              }}
                              className="border border-pine px-3 py-1.5 text-xs font-semibold text-pine hover:bg-linen"
                            >
                              Open latest campaign · <span className="font-mono">{latestInfo.id}</span> ({latestInfo.count} invites, started{' '}
                              {new Date(latestInfo.createdAt).toLocaleTimeString('en-IN', { hour12: false, hour: '2-digit', minute: '2-digit' })})
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                  {invs.map((i) => (
                    <tr
                      key={i.inviteId}
                      data-testid={`invite-row-${i.inviteId}`}
                      data-status={i.status}
                      onClick={() => selectRow(i.inviteId)}
                      className={`cursor-pointer border-b border-hairline align-top ${selected === i.inviteId ? 'bg-linen' : 'hover:bg-canvas'}`}
                    >
                      <td className="px-3 py-2.5 font-mono tnum">{i.inviteId}</td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium">{i.creatorName}</div>
                        <div className="text-xs text-moss">
                          {i.niche || '-'} · <span className="font-mono">{i.creatorId}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div>{i.deliverables}</div>
                        <div className="font-mono text-xs text-moss tnum">by {i.postingDeadline}</div>
                      </td>
                      <td className="px-3 py-2.5 font-mono tnum">
                        {inr(i.standardFee)}
                        <span className="text-moss"> / </span>
                        {inr(i.maxFee)}
                      </td>
                      <td className="px-3 py-2.5 font-mono tnum" data-testid={`agreed-fee-${i.inviteId}`}>
                        {inr(i.currentOfferedFee)}
                        <span className="text-moss"> / </span>
                        <span className={i.agreedFee !== null ? 'text-ok' : 'text-moss'}>{inr(i.agreedFee)}</span>
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusPill status={i.status} testid={`status-pill-${i.inviteId}`} />
                        {i.doNotContact && <div className="mt-1 text-[11px] text-moss">Do not contact</div>}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              selectRow(i.inviteId);
                              simRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }}
                            className="border border-hairline px-2 py-1 text-xs hover:border-pine"
                            data-testid={`row-reply-btn-${i.inviteId}`}
                          >
                            Reply
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelected(i.inviteId);
                              postEvent({ type: 'TIMEOUT', inviteId: i.inviteId });
                            }}
                            className="border border-hairline px-2 py-1 text-xs hover:border-pine disabled:opacity-50"
                            data-testid={`row-timeout-btn-${i.inviteId}`}
                          >
                            Timeout
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Simulator */}
          <section ref={simRef} data-testid="reply-simulator-form" className="border border-hairline bg-surface">
            <div className="border-b border-hairline px-4 py-3">
              <h2 className="font-display text-xl">Reply & Timeout Simulator</h2>
              <p className="mt-0.5 text-xs text-moss">Real replies arrive by email and are handled automatically. Use this to play the creator and test any path.</p>
            </div>
            <div className="space-y-3 px-4 py-4">
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor="sim-invite" className="text-[13px] font-semibold">
                  Invitation
                </label>
                <select
                  id="sim-invite"
                  data-testid="simulator-invite-select"
                  value={selected}
                  onChange={(e) => selectRow(e.target.value)}
                  disabled={!campaign}
                  className="min-w-[260px] border border-hairline bg-surface px-2 py-1.5 font-mono text-[13px] disabled:opacity-60"
                >
                  {invs.length === 0 && <option value="">No invitations</option>}
                  {invs.map((i) => (
                    <option key={i.inviteId} value={i.inviteId}>
                      {i.inviteId} · {i.creatorName} · {i.status}
                    </option>
                  ))}
                </select>
                {sel && <StatusPill status={sel.status} />}
              </div>

              <div className="flex flex-wrap gap-1.5" data-testid="preset-chips">
                {PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    disabled={!sel}
                    onClick={() => sel && setReplyText(p.text(sel))}
                    className="border border-hairline bg-canvas px-2.5 py-1 text-xs text-ink hover:border-pine disabled:opacity-50"
                    data-testid={`preset-${p.label.toLowerCase().replace(/\s+/g, '-')}`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <textarea
                data-testid="simulator-reply-input"
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder="Type the creator's reply, e.g. “Yes, I accept the fee.”"
                rows={3}
                className="w-full border border-hairline bg-surface px-3 py-2 text-[13px] placeholder:text-moss/70"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={submitReply}
                  disabled={busy || !sel}
                  data-testid="submit-reply-btn"
                  className="border border-pine bg-pine px-4 py-2 text-[13px] font-semibold text-canvas hover:bg-pine-hover disabled:opacity-50"
                >
                  {busy ? 'Processing…' : 'Send Creator Reply'}
                </button>
                <button
                  type="button"
                  onClick={() => sel && postEvent({ type: 'TIMEOUT', inviteId: sel.inviteId })}
                  disabled={busy || !sel}
                  data-testid="trigger-timeout-btn"
                  className="border border-hairline bg-surface px-4 py-2 text-[13px] font-medium hover:border-pine disabled:opacity-50"
                >
                  Simulate No Reply (Timeout)
                </button>
              </div>
              {result && (
                <p
                  data-testid="simulator-result"
                  className={`border px-3 py-2 text-[13px] ${result.ok ? 'border-hairline bg-canvas text-ink' : 'border-clay-line bg-clay-bg text-clay'}`}
                >
                  {result.text}
                </p>
              )}

              {sel?.lastAiClassification && (
                <div className="border border-hairline bg-canvas px-3 py-2 text-xs text-moss" data-testid="ai-classification">
                  <span className="font-semibold text-ink">Last AI reading</span> ({sel.lastAiClassification.source === 'llm' ? (sys?.agent.mode === 'gemini' ? 'Gemini' : 'Claude') : 'rule engine'}):{' '}
                  <span className="font-mono text-ink">{sel.lastAiClassification.intent}</span>
                  {sel.lastAiClassification.proposedFee !== null && <> · fee <span className="font-mono tnum">{inr(sel.lastAiClassification.proposedFee)}</span></>}
                  {' '}· fee confirmed: {sel.lastAiClassification.explicitFeeConfirmed ? 'yes' : 'no'} · {sel.lastAiClassification.reasoning}
                </div>
              )}

              <div>
                <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-moss">
                  Thread {sel && <span className="font-mono normal-case tracking-normal">· {sel.inviteId} · {sel.creatorEmail}</span>}
                </h3>
                <ol data-testid="invite-thread" className="space-y-2">
                  {!sel && <li className="text-xs text-moss">Select an invitation to see its thread.</li>}
                  {sel?.thread.map((m) => (
                    <ThreadItem key={m.id} m={m} />
                  ))}
                </ol>
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT */}
        <aside className="min-w-0 space-y-5">
          <section data-testid="outreach-summary-card" className="border border-hairline bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3">
              <div>
                <p className="text-[11px] uppercase tracking-wide text-moss">Subject</p>
                <h2 className="font-display text-lg" data-testid="summary-subject">
                  Creator outreach summary
                </h2>
              </div>
              <span
                data-testid="summary-status"
                className={`border px-2 py-0.5 text-[11px] font-semibold ${allDone ? 'border-ok-line bg-ok-bg text-ok' : 'border-hairline bg-linen text-moss'}`}
              >
                {allDone ? 'Dispatched to Manager' : `In Progress — ${resolvedCount}/${invs.length} Resolved`}
              </span>
            </div>
            <div className="px-4 py-3">
              <pre
                data-testid="outreach-summary-output"
                className="min-h-[64px] overflow-x-auto whitespace-pre border border-hairline bg-canvas px-3 py-2 font-mono text-[12.5px] leading-6 tnum"
              >{campaign?.summaryText ?? ''}</pre>
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs text-moss">
                  {allDone ? `Sent to ${[...new Set(invs.map((i) => i.managerEmail))].join(', ')}` : 'Sends automatically when every invite is resolved.'}
                </span>
                <button
                  type="button"
                  disabled={!campaign?.summaryText}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(campaign?.summaryText ?? '');
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    } catch {
                      /* clipboard blocked */
                    }
                  }}
                  data-testid="copy-summary-btn"
                  className="border border-hairline px-2.5 py-1 text-xs hover:border-pine disabled:opacity-50"
                >
                  {copied ? 'Copied' : 'Copy Summary'}
                </button>
              </div>
            </div>
          </section>

          <section data-testid="escalations-panel" className="border border-hairline bg-surface">
            <div className="flex items-baseline justify-between border-b border-hairline px-4 py-3">
              <h2 className="font-display text-lg">Manager Escalations</h2>
              <span className="text-[11px] font-semibold uppercase tracking-wide text-clay">Human review gate</span>
            </div>
            <div className="divide-y divide-hairline">
              {escalated.length === 0 && <p className="px-4 py-4 text-xs text-moss">No escalations. Out-of-scope requests from creators land here for a decision.</p>}
              {escalated.map((i) => {
                const quote = [...i.thread].reverse().find((m) => m.direction === 'INBOUND_CREATOR')?.body;
                return (
                  <div key={i.inviteId} className="px-4 py-3" data-testid={`escalation-${i.inviteId}`}>
                    <p className="font-mono text-[13px] font-medium text-clay">ESCALATION [{i.inviteId}]</p>
                    <p className="mt-1 text-[13px]">
                      {i.creatorName} <span className="text-moss">({i.creatorId})</span> asked for: <span className="font-medium">{i.escalationReason}</span>
                    </p>
                    {quote && <blockquote className="mt-1.5 border-l-2 border-clay-line pl-2 text-xs italic text-moss">“{quote}”</blockquote>}
                    <p className="mt-1.5 font-mono text-xs text-moss tnum">
                      Offer {inr(i.currentOfferedFee)} · Max {inr(i.maxFee)}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => postEvent({ type: 'MANAGER_RESOLVE', inviteId: i.inviteId, decision: 'APPROVE' })}
                        data-testid={`approve-btn-${i.inviteId}`}
                        className="border border-pine bg-pine px-2.5 py-1 text-xs font-semibold text-canvas hover:bg-pine-hover disabled:opacity-50"
                      >
                        Approve Terms & Confirm
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => postEvent({ type: 'MANAGER_RESOLVE', inviteId: i.inviteId, decision: 'REJECT' })}
                        data-testid={`reject-btn-${i.inviteId}`}
                        className="border border-clay-line bg-clay-bg px-2.5 py-1 text-xs font-semibold text-clay hover:border-clay disabled:opacity-50"
                      >
                        Reject Terms & Decline
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section data-testid="agent-activity" className="border border-hairline bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3">
              <h2 className="font-display text-lg">Agent Activity</h2>
              <div className="flex border border-hairline text-xs">
                {(
                  [
                    ['ALL', 'All threads'],
                    ['SELECTED', selected || 'Selected'],
                  ] as const
                ).map(([k, l]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setActivityScope(k)}
                    data-testid={`activity-filter-${k.toLowerCase()}`}
                    className={`px-2.5 py-1 font-mono ${activityScope === k ? 'bg-pine text-canvas' : 'bg-surface text-ink hover:bg-linen'}`}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <ol className="max-h-[420px] divide-y divide-hairline overflow-y-auto">
              {(() => {
                const steps = [...(campaign?.agentLog ?? [])]
                  .filter((s) => activityScope === 'ALL' || s.inviteId === selected || s.inviteId === null)
                  .reverse();
                if (!steps.length) return <li className="px-4 py-4 text-xs text-moss">The agent’s observations, judgements and actions appear here.</li>;
                return steps.slice(0, 150).map((st, i) => <ActivityItem key={`${st.ts}-${i}`} st={st} />);
              })()}
            </ol>
          </section>

          <section data-testid="outbox-log" className="border border-hairline bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3">
              <h2 className="font-display text-lg">
                System Outbox <span className="font-mono text-xs text-moss tnum" data-testid="outbox-count">({campaign?.outbox.length ?? 0})</span>
              </h2>
              <div className="flex border border-hairline text-xs" role="tablist">
                {(
                  [
                    ['ALL', 'All'],
                    ['CREATOR', 'Creator Emails'],
                    ['MANAGER', 'Manager Emails'],
                  ] as const
                ).map(([k, l]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={filter === k}
                    onClick={() => setFilter(k)}
                    data-testid={`outbox-filter-${k.toLowerCase()}`}
                    className={`px-2.5 py-1 ${filter === k ? 'bg-pine text-canvas' : 'bg-surface text-ink hover:bg-linen'}`}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <ol className="max-h-[560px] divide-y divide-hairline overflow-y-auto">
              {outbox.length === 0 && <li className="px-4 py-4 text-xs text-moss">No emails sent.</li>}
              {outbox.map((m) => (
                <OutboxItem key={m.id} m={m} />
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}

function StatusChip({ label, value, good, testid }: { label: string; value: string; good?: boolean; testid: string }) {
  return (
    <span className="inline-flex items-center gap-1.5" data-testid={testid}>
      <span className={`inline-block h-1.5 w-1.5 ${good ? 'bg-ok' : 'bg-hairline'}`} />
      <span className="text-moss">{label}</span>
      <span className="font-mono text-ink">{value}</span>
    </span>
  );
}

const PHASE_STYLE: Record<AgentStep['phase'], string> = {
  OBSERVE: 'text-moss border-hairline bg-canvas',
  RESEARCH: 'text-ok border-ok-line bg-ok-bg',
  JUDGE: 'text-pine border-hairline bg-linen',
  DECIDE: 'text-ink border-ink/30 bg-surface',
  ACT: 'text-canvas border-pine bg-pine',
  CHECK: 'text-clay border-clay-line bg-clay-bg',
  SCHEDULE: 'text-moss border-muted-line bg-muted-bg',
  CONCLUDE: 'text-ok border-ok-line bg-ok-bg',
};

function ActivityItem({ st }: { st: AgentStep }) {
  return (
    <li className="px-4 py-2" data-testid="activity-step" data-phase={st.phase}>
      <div className="flex items-center gap-2 text-[11px]">
        <span className={`border px-1.5 py-px font-mono text-[10px] font-medium ${PHASE_STYLE[st.phase]}`}>{st.phase}</span>
        {st.inviteId && <span className="font-mono text-moss">{st.inviteId}</span>}
        <span className="ml-auto font-mono text-moss tnum">{new Date(st.ts).toLocaleTimeString('en-IN', { hour12: false })}</span>
      </div>
      <p className="mt-1 text-xs leading-5 text-ink">{st.text}</p>
    </li>
  );
}

function DeliveryBadge({ m }: { m: EmailMessage }) {
  if (!m.delivery) return null;
  const map = {
    SENT: ['Delivered', 'border-ok-line bg-ok-bg text-ok'],
    SIMULATED: ['Simulated', 'border-muted-line bg-muted-bg text-moss'],
    FAILED: ['Failed', 'border-clay-line bg-clay-bg text-clay'],
    PENDING: ['Queued', 'border-hairline bg-linen text-moss'],
  } as const;
  const [label, cls] = map[m.delivery];
  return (
    <span title={m.deliveryError} className={`border px-1 py-px font-mono text-[10px] ${cls}`} data-testid="delivery-badge">
      {label}
    </span>
  );
}

function Kpi({ label, value, testid, accent }: { label: string; value: string; testid: string; accent?: boolean }) {
  return (
    <div className="border-b border-r border-hairline px-4 py-3">
      <p className="text-[11px] uppercase tracking-wide text-moss">{label}</p>
      <p data-testid={testid} className={`mt-1 font-mono text-xl tnum ${accent ? 'text-clay' : 'text-ink'}`}>
        {value}
      </p>
    </div>
  );
}

const PILL: Record<InviteStatus, string> = {
  CONFIRMED: 'border-ok-line bg-ok-bg text-ok',
  ESCALATED: 'border-clay-line bg-clay-bg text-clay',
  DECLINED: 'border-muted-line bg-muted-bg text-moss',
  NO_RESPONSE: 'border-muted-line bg-muted-bg text-moss',
  OUTREACH_SENT: 'border-hairline bg-linen text-pine',
  AWAITING_CLARIFICATION: 'border-hairline bg-linen text-pine',
  REMINDER_SENT: 'border-hairline bg-linen text-pine',
};

function StatusPill({ status, testid }: { status: InviteStatus; testid?: string }) {
  return (
    <span data-testid={testid} className={`inline-block whitespace-nowrap border px-1.5 py-0.5 font-mono text-[10.5px] font-medium ${PILL[status]}`}>
      {status}
    </span>
  );
}

function Subject({ s }: { s: string }) {
  const m = s.match(/^(ESCALATION \[[^\]]+\]|\[[^\]]+\])(.*)$/);
  if (!m) return <>{s}</>;
  return (
    <>
      <span className={`font-mono ${m[1].startsWith('ESC') ? 'text-clay' : 'text-pine'}`}>{m[1]}</span>
      {m[2]}
    </>
  );
}

function OutboxItem({ m }: { m: EmailMessage }) {
  const [open, setOpen] = useState(false);
  const toManager = m.direction === 'OUTBOUND_MANAGER';
  return (
    <li data-testid="outbox-item" data-direction={m.direction} className="px-4 py-2.5">
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full text-left">
        <div className="flex items-center justify-between gap-2 text-[11px] text-moss">
          <span className="flex items-center gap-2">
            <span className={`font-semibold uppercase tracking-wide ${toManager ? 'text-clay' : ''}`}>{toManager ? 'To manager' : 'To creator'}</span>
            <DeliveryBadge m={m} />
          </span>
          <span className="font-mono tnum">{new Date(m.timestamp).toLocaleTimeString('en-IN', { hour12: false })}</span>
        </div>
        <p className="mt-0.5 text-[13px] text-ink" data-testid="outbox-subject">
          <Subject s={m.subject} />
        </p>
        <p className="font-mono text-[11px] text-moss">{m.to}</p>
      </button>
      {open && <pre className="mt-2 whitespace-pre-wrap border border-hairline bg-canvas px-3 py-2 font-sans text-xs leading-5 text-ink">{m.body}</pre>}
    </li>
  );
}

function ThreadItem({ m }: { m: EmailMessage }) {
  const inbound = m.direction === 'INBOUND_CREATOR';
  const manager = m.direction === 'OUTBOUND_MANAGER';
  return (
    <li
      data-testid="thread-message"
      data-direction={m.direction}
      className={`border px-3 py-2 ${inbound ? 'ml-0 mr-8 border-hairline bg-canvas' : manager ? 'ml-8 border-clay-line bg-clay-bg' : 'ml-8 border-hairline bg-surface'}`}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-moss">
        <span className="font-semibold uppercase tracking-wide">{inbound ? 'Creator' : manager ? 'Glowleaf → Manager' : 'Glowleaf'}</span>
        <span className="font-mono tnum">{new Date(m.timestamp).toLocaleTimeString('en-IN', { hour12: false })}</span>
      </div>
      <p className="mt-0.5 text-[12.5px] font-medium">
        <Subject s={m.subject} />
      </p>
      <pre className="mt-1 whitespace-pre-wrap font-sans text-xs leading-5 text-ink">{m.body}</pre>
    </li>
  );
}
