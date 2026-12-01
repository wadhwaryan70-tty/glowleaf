# Glowleaf · Creator Operations

Automated micro-creator outreach, fee negotiation, exception escalation and manager reporting for **Glowleaf**, a Mumbai DTC skincare brand.

Upload a two-sheet workbook. The app emails every creator an offer, reads their replies, negotiates within budget, escalates anything outside the brief to the brand manager, and sends a one-line-per-invite summary once every invitation is resolved.

No login. `/` and every `/api/*` endpoint are open.

## Input format

A `.xlsx` workbook with two sheets (the format of the official template):

| Creators | | | | | |
|---|---|---|---|---|---|
| creator_id | name | email | niche | standard_fee | max_fee |
| C001 | Riya Kapoor | riya.kapoor@example.com | Skincare | 10000 | 14000 |

| Invitations | | | | | |
|---|---|---|---|---|---|
| invite_id | creator_id | campaign | deliverables | post_deadline | manager_email |
| INV-001 | C001 | Glow Serum Launch | 1 Reel and 2 Stories | 2026-12-15 | manager@example.com |

The parser also accepts common header variants (`Creator ID`, `Standard Fee (INR)`, `deadline`, `manager`, an optional `product` column), renamed sheets, Excel date cells and fee formats like `₹12,000`, `INR 12000` and `12k`.

## Rules the engine enforces

| Situation | Result |
|---|---|
| Any validation failure | HTTP 400, every error listed, **0 emails sent**, no campaign created |
| Valid upload | One `[INV-XXX]` email per invitation offering `standard_fee` |
| Clear yes to a specific fee | `CONFIRMED` at that fee |
| Vague yes ("Sounds great!") | Ask once to confirm the fee → `AWAITING_CLARIFICATION` |
| Counter ≤ max fee | `CONFIRMED` at the counter |
| Counter > max fee | One counter at exactly `max_fee` |
| Still > max after our counter | `DECLINED` (never pays a rupee above max) |
| Exclusivity / ad rights / whitelisting / boosting / licensing … | `ESCALATED`, email `ESCALATION [INV-XXX]` to manager, nothing agreed or refused |
| Unclear twice | `DECLINED` |
| No reply | One reminder → then `NO_RESPONSE` |
| Opt-out ("stop emailing me") | `DECLINED`, do-not-contact, never emailed again |
| All invites terminal | Email `Creator outreach summary` to the manager |

Summary body, one line per invite in sheet order:

```
INV-001 | CONFIRMED | 12000
INV-002 | DECLINED | -
INV-003 | NO_RESPONSE | -
INV-004 | ESCALATED | -
```

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/campaign/upload` | Upload a workbook: multipart (`file` field), raw `.xlsx` body, or JSON `{fileBase64}` / `{creators, invitations}` |
| POST | `/api/campaign/event` | `{ "type": "REPLY", "inviteId": "INV-001", "message": "Yes, ₹10000 works" }`, `{ "type": "TIMEOUT", "inviteId": "INV-001" }`, `{ "type": "MANAGER_RESOLVE", "inviteId": "INV-001", "decision": "APPROVE" }`. Batch: `{ "events": [ … ] }` |
| GET | `/api/campaign/latest` | Current campaign state, `summaryText`, `summarySent` |
| GET | `/api/campaign/template` | Download a ready-to-use 6-creator sample workbook |

Errors always come back as JSON with a 4xx status (400 for bad input, 404 for an unknown invite or no campaign). The app never crashes on bad input.

## Six-stage component map

| Stage | File | What happens |
|---|---|---|
| 1. Trigger | `src/lib/pipeline/1-trigger.ts` | Workbook upload, creator reply, no-reply timeout, manager decision |
| 2. Input | `src/lib/pipeline/2-input-parser.ts` | SheetJS parse, header aliases, fee cleaning |
| 3. Context | `src/lib/pipeline/3-context.ts` | Brief, current/max fee, counters and the full thread for this invite |
| 4. Processing | `src/lib/pipeline/4-processing.ts` | Pre-flight validation and the deterministic negotiation state machine |
| 5. AI | `src/lib/pipeline/5-ai-engine.ts` | Classify the reply (intent, fee, out-of-scope terms) and polish email copy |
| 6. Output | `src/lib/pipeline/6-output.ts` | `[INV-XXX]` creator mails, `ESCALATION [INV-XXX]`, `Creator outreach summary` |

The AI only reads and drafts. Every decision (fees, statuses, which email goes out) is made by the rule engine. Drafts are post-checked: the exact fee must be present, no amount above max, no out-of-scope promises. The brand manager is the **human review gate** for escalations (Approve / Reject in the UI).

Click **View 6-Stage Component Map** in the app for the actor × stage diagram with live counts.

## Autonomous agent (no human in the loop)

Once a workbook is uploaded, every conversation runs by itself until it concludes:

1. **Send:** opening offers go out by real email (Gmail), one thread per creator, subject `[INV-XXX] …`.
2. **Receive:** the **autopilot** (`/api/autopilot`) reads the inbox every 5 minutes (GitHub Actions), every 30 seconds while the dashboard is open, and daily via Vercel Cron as a backup. It strips quoted history and routes each email to its thread using the subject, threading headers or sender.
3. **Understand & judge:** an AI agent (Claude `claude-opus-5-5` if `ANTHROPIC_API_KEY` is set, otherwise Google Gemini on the free AI Studio tier via `GEMINI_API_KEY`, with automatic fallback across free Gemini models when one is overloaded) reads the reply with the full thread. It calls `lookup_policy` to answer the creator's questions (payment, shipping, approvals, usage, deadlines, ingredients), then calls `submit_judgement`. Rule-engine safety nets always win on opt-outs and out-of-scope asks.
4. **Decide:** Stage 4 rules turn the judgement into the next move (confirm, counter once at max, clarify once, escalate, close). The agent can never go above `max_fee`.
5. **Reply:** the agent writes a tailored email. A deterministic post-check verifies the exact fee, that no amount exceeds max, and that no out-of-scope promises are made. If the draft fails, the agent gets the error and rewrites it.
6. **Follow up:** reply timers send one reminder, then close as `NO_RESPONSE` (`REPLY_TIMEOUT_MINUTES`, default 1440).
7. **Escalate:** out-of-scope asks go to the manager as `ESCALATION [INV-XXX]`. The manager just **replies APPROVE or REJECT** to that email and the agent acts on it.
8. **Conclude:** when every thread is closed, `Creator outreach summary` is emailed to the manager.

Every step appears in the dashboard's **Agent Activity** feed (OBSERVE → RESEARCH → JUDGE → DECIDE → ACT → CHECK → CONCLUDE).

Without an API key, the same loop runs on the deterministic rule engine, with keyword policy answers and template replies. Addresses at reserved test domains (`example.com`, `.test`) are never really emailed; they show as *Simulated*.

### Environment variables (Vercel → Settings → Environment Variables)

| Variable | Purpose |
|---|---|
| `GMAIL_USER` | The Gmail address the agent sends from and reads |
| `GMAIL_APP_PASSWORD` | A Google app password for that account (needs 2-Step Verification) |
| `ANTHROPIC_API_KEY` | Runs the agent on Claude (paid) |
| `GEMINI_API_KEY` | Runs the agent on Google Gemini (free tier, aistudio.google.com) |
| `REDIS_URL` (or `KV_REST_API_URL` + `KV_REST_API_TOKEN`) | Added automatically when you connect Redis in Vercel → Storage; makes conversations durable |
| `REPLY_TIMEOUT_MINUTES` | Optional; minutes of silence before the reminder and then the close (default 1440) |

## Run locally

```bash
npm install
npm test        # 60 Vitest tests (incl. a fake-inbox autopilot run and a mocked Gemini agent)
npm run build
npm run dev     # http://localhost:3000
```

## Deploy

1. Push this folder to a public GitHub repo.
2. In Vercel: **Add New → Project → Import** the repo. The defaults work (Next.js preset, no settings needed).
3. Optional: add `ANTHROPIC_API_KEY` under **Settings → Environment Variables**.

State lives in memory plus `/tmp` on the server, and the browser sends the campaign back with each event. A campaign therefore survives Vercel moving requests between serverless instances.
