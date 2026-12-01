'use client';

import type { CampaignState } from '@/lib/types';

const STAGES = ['1. Trigger', '2. Input', '3. Context', '4. Processing', '5. AI', '6. Output'];

const ACTORS = [
  { name: 'Brand Manager', role: 'Owns budget, approves exceptions' },
  { name: 'Creator', role: 'Micro-influencer being invited' },
  { name: 'Workbook Parser & Context Store', role: 'SheetJS parser + campaign store' },
  { name: 'Deterministic Rule Engine', role: 'Guardrails & negotiation state machine' },
  { name: 'Negotiation Agent', role: 'Claude with tools; rule-engine fallback' },
  { name: 'Mail & Autopilot', role: 'Gmail send/read, runs every 5 min' },
];

type Kind = 'step' | 'check' | 'ai' | 'context' | 'gate' | 'out';

interface Box {
  id: string;
  row: number;
  col: number;
  slot?: 0 | 1;
  title: string;
  kind: Kind;
  count?: string;
}

const LABEL_W = 176;
const COL_W = 168;
const HEAD_H = 40;
const ROW_H = 118;
const PAD = 8;
const W = LABEL_W + COL_W * 6 + 36;
const H = HEAD_H + ROW_H * ACTORS.length;

function rect(b: Box) {
  const x = LABEL_W + b.col * COL_W + PAD;
  const w = COL_W - PAD * 2;
  if (b.slot === undefined) {
    const h = ROW_H - 28;
    return { x, y: HEAD_H + b.row * ROW_H + 14, w, h };
  }
  const h = (ROW_H - 3 * PAD) / 2;
  return { x, y: HEAD_H + b.row * ROW_H + PAD + b.slot * (h + PAD), w, h };
}

const KIND_STYLE: Record<Kind, { fill: string; stroke: string; text: string; dash?: string }> = {
  step: { fill: '#FFFFFF', stroke: '#DCD7CD', text: '#1A241E' },
  check: { fill: '#F2EFE9', stroke: '#243B2E', text: '#1A241E' },
  ai: { fill: '#FFFFFF', stroke: '#243B2E', text: '#1A241E', dash: '5 3' },
  context: { fill: '#E6F0EA', stroke: '#B8D4C2', text: '#2F5D41' },
  gate: { fill: '#F9EBE6', stroke: '#A84A28', text: '#A84A28' },
  out: { fill: '#FFFFFF', stroke: '#5C665F', text: '#1A241E' },
};

type Arrow = [string, string, string?, boolean?];

export default function ComponentMap({ campaign }: { campaign: CampaignState | null }) {
  const invs = campaign?.invitations ?? [];
  const outbox = campaign?.outbox ?? [];
  const replies = invs.reduce((n, i) => n + i.thread.filter((m) => m.direction === 'INBOUND_CREATOR').length, 0);
  const classified = invs.filter((i) => i.lastAiClassification).length;
  const creatorMails = outbox.filter((m) => m.direction === 'OUTBOUND_CREATOR').length;
  const escalations = invs.filter((i) => i.status === 'ESCALATED').length;
  const resolved = invs.filter((i) => ['CONFIRMED', 'DECLINED', 'NO_RESPONSE', 'ESCALATED'].includes(i.status)).length;

  const boxes: Box[] = [
    { id: 'm1', row: 0, col: 0, title: 'Uploads Creators + Invitations workbook (.xlsx)', kind: 'step', count: campaign ? campaign.fileName : undefined },
    { id: 'mG', row: 0, col: 5, slot: 0, title: 'HUMAN REVIEW GATE: replies APPROVE / REJECT to escalation', kind: 'gate', count: `${escalations} pending` },
    { id: 'mS', row: 0, col: 5, slot: 1, title: 'Reads the outreach summary', kind: 'step' },
    { id: 'c1', row: 1, col: 0, title: 'Replies by email, or stays silent (reply timer fires)', kind: 'step', count: `${replies} replies` },
    { id: 'c2', row: 1, col: 5, title: 'Receives [INV-XXX] offer, counter or confirmation', kind: 'step' },
    { id: 'p1', row: 2, col: 1, slot: 0, title: 'Parse sheets, map header aliases, clean ₹ fees', kind: 'step', count: `${invs.length} rows` },
    { id: 'p2', row: 2, col: 1, slot: 1, title: 'Read inbox, strip quotes, route to the invite thread', kind: 'step' },
    { id: 'x1', row: 2, col: 2, title: 'CONTEXT: brief, fee position, counters, full thread + policy KB', kind: 'context' },
    { id: 'r1', row: 3, col: 3, slot: 0, title: 'Pre-flight: 9 checks. Any fail → 400, 0 emails', kind: 'check' },
    { id: 'r2', row: 3, col: 3, slot: 1, title: 'Decide: fee ≤ max, 1 counter, 1 clarify, 1 reminder, opt-out, escalate', kind: 'check' },
    { id: 'a1', row: 4, col: 4, slot: 0, title: 'Research policy (tool) → judge intent + fee', kind: 'ai', count: `${classified} read` },
    { id: 'a2', row: 4, col: 4, slot: 1, title: 'Write reply → post-check → rewrite if rejected', kind: 'ai' },
    { id: 'o1', row: 5, col: 5, slot: 0, title: 'Send via Gmail: [INV-XXX] · ESCALATION [INV-XXX]', kind: 'out', count: `${outbox.length} sent` },
    { id: 'o2', row: 5, col: 5, slot: 1, title: '“Creator outreach summary” when all invites are closed', kind: 'out', count: invs.length ? `${resolved}/${invs.length}` : undefined },
  ];
  const byId = Object.fromEntries(boxes.map((b) => [b.id, b]));

  const arrows: Arrow[] = [
    ['m1', 'p1'],
    ['p1', 'r1'],
    ['r1', 'o1', 'valid → outreach'],
    ['c1', 'p2'],
    ['p2', 'x1'],
    ['x1', 'r2'],
    ['x1', 'a1', 'context'],
    ['r2', 'a1'],
    ['a1', 'r2', 'intent + fee', true],
    ['r2', 'a2'],
    ['a2', 'o1'],
    ['o1', 'c2'],
    ['o1', 'mG', 'escalation'],
    ['mG', 'r2', 'decision', true],
    ['r2', 'o2'],
    ['o2', 'mS'],
  ];

  function path(a: Box, b: Box) {
    const ra = rect(a);
    const rb = rect(b);
    if (a.col === b.col) {
      // vertical within a column: side loop
      const down = rb.y > ra.y;
      const x1 = ra.x + ra.w;
      const y1 = ra.y + ra.h / 2;
      const y2 = rb.y + rb.h / 2;
      return { d: `M ${x1} ${y1} C ${x1 + 26} ${y1}, ${x1 + 26} ${y2}, ${x1} ${y2}`, lx: x1 + 12, ly: (y1 + y2) / 2, down };
    }
    const forward = b.col > a.col;
    const x1 = forward ? ra.x + ra.w : ra.x;
    const x2 = forward ? rb.x : rb.x + rb.w;
    const y1 = ra.y + ra.h / 2;
    const y2 = rb.y + rb.h / 2;
    const dx = Math.max(30, Math.abs(x2 - x1) / 2);
    const c1 = forward ? x1 + dx : x1 - dx;
    const c2 = forward ? x2 - dx : x2 + dx;
    return { d: `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`, lx: (x1 + x2) / 2, ly: (y1 + y2) / 2 };
  }

  return (
    <div data-testid="component-map" className="border border-hairline bg-surface">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-hairline px-4 py-3">
        <h2 className="font-display text-xl">Component Map: trigger to output</h2>
        <p className="text-xs text-moss">One row per actor, one column per stage. Live counts from the current campaign.</p>
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block min-w-[1220px]" role="img" aria-label="Six-stage component map">
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#243B2E" />
            </marker>
            <marker id="arrow-clay" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#A84A28" />
            </marker>
          </defs>

          {/* grid */}
          <rect x={0} y={0} width={W} height={HEAD_H} fill="#F2EFE9" />
          {STAGES.map((s, i) => (
            <text key={s} x={LABEL_W + i * COL_W + 12} y={26} fontSize="12" fontWeight="600" fill="#1A241E" fontFamily="var(--font-jakarta)">
              {s}
            </text>
          ))}
          {ACTORS.map((a, r) => (
            <g key={a.name}>
              <rect x={0} y={HEAD_H + r * ROW_H} width={LABEL_W} height={ROW_H} fill={r % 2 ? '#FAF8F5' : '#FFFFFF'} />
              <rect x={LABEL_W} y={HEAD_H + r * ROW_H} width={COL_W * 6} height={ROW_H} fill={r % 2 ? '#FCFBF9' : '#FFFFFF'} />
              <foreignObject x={10} y={HEAD_H + r * ROW_H + 10} width={LABEL_W - 20} height={ROW_H - 20}>
                <div style={{ fontFamily: 'var(--font-jakarta)' }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#1A241E', lineHeight: 1.25 }}>{a.name}</div>
                  <div style={{ fontSize: 11, color: '#5C665F', marginTop: 4, lineHeight: 1.3 }}>{a.role}</div>
                </div>
              </foreignObject>
            </g>
          ))}
          {Array.from({ length: 7 }).map((_, i) => (
            <line key={`v${i}`} x1={LABEL_W + i * COL_W} y1={0} x2={LABEL_W + i * COL_W} y2={H} stroke="#DCD7CD" />
          ))}
          {Array.from({ length: ACTORS.length + 1 }).map((_, i) => (
            <line key={`h${i}`} x1={0} y1={HEAD_H + i * ROW_H} x2={W} y2={HEAD_H + i * ROW_H} stroke="#DCD7CD" />
          ))}

          {/* arrows under boxes */}
          {arrows.map(([from, to, label, back], i) => {
            const p = path(byId[from], byId[to]);
            const clay = from === 'o1' && to === 'mG';
            return (
              <g key={i}>
                <path
                  d={p.d}
                  fill="none"
                  stroke={clay ? '#A84A28' : '#243B2E'}
                  strokeWidth={1.25}
                  strokeDasharray={back ? '4 3' : undefined}
                  markerEnd={`url(#${clay ? 'arrow-clay' : 'arrow'})`}
                  opacity={0.85}
                />
                {label && (
                  <text x={p.lx} y={p.ly - 4} fontSize="9.5" fill={clay ? '#A84A28' : '#5C665F'} textAnchor="middle" fontFamily="var(--font-jetbrains)">
                    {label}
                  </text>
                )}
              </g>
            );
          })}

          {boxes.map((b) => {
            const r = rect(b);
            const s = KIND_STYLE[b.kind];
            return (
              <g key={b.id}>
                <rect x={r.x} y={r.y} width={r.w} height={r.h} fill={s.fill} stroke={s.stroke} strokeWidth={b.kind === 'gate' ? 1.5 : 1} strokeDasharray={s.dash} />
                <foreignObject x={r.x + 6} y={r.y + 4} width={r.w - 12} height={r.h - 8}>
                  <div style={{ fontFamily: 'var(--font-jakarta)', fontSize: 10.5, lineHeight: 1.28, color: s.text, fontWeight: b.kind === 'gate' ? 600 : 500 }}>
                    {b.title}
                    {b.count && (
                      <div style={{ fontFamily: 'var(--font-jetbrains)', fontSize: 9.5, color: '#5C665F', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {b.count}
                      </div>
                    )}
                  </div>
                </foreignObject>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-hairline px-4 py-3 text-xs text-moss">
        <Legend fill="#F2EFE9" stroke="#243B2E" label="Processing: checks & filters (no AI)" />
        <Legend fill="#FFFFFF" stroke="#243B2E" dash label="AI step: reads & drafts only" />
        <Legend fill="#E6F0EA" stroke="#B8D4C2" label="Context given to the AI" />
        <Legend fill="#F9EBE6" stroke="#A84A28" label="Human review gate" />
        <span className="inline-flex items-center gap-2">
          <svg width="28" height="8"><line x1="0" y1="4" x2="28" y2="4" stroke="#243B2E" strokeDasharray="4 3" /></svg>
          Return path (AI reading or manager decision goes back to the rules)
        </span>
      </div>
    </div>
  );
}

function Legend({ fill, stroke, label, dash }: { fill: string; stroke: string; label: string; dash?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="inline-block h-3 w-5" style={{ background: fill, border: `1px ${dash ? 'dashed' : 'solid'} ${stroke}` }} />
      {label}
    </span>
  );
}
