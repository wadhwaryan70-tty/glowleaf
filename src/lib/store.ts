// Server-side persistence: in-memory cache backed by a JSON file in /tmp so
// state survives across requests on the same serverless instance. Clients also
// echo the campaign back on each event so a cold instance can resume it.
import fs from 'fs';
import path from 'path';
import os from 'os';
import type { CampaignState } from './types';

interface StoreShape {
  latestId: string | null;
  campaigns: Record<string, CampaignState>;
}

function storePath() {
  return process.env.GLOWLEAF_STORE_PATH || path.join(os.tmpdir(), 'glowleaf-store.json');
}

let cache: StoreShape | null = null;

function load(): StoreShape {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(storePath(), 'utf8');
    const parsed = JSON.parse(raw) as StoreShape;
    if (parsed && typeof parsed === 'object' && parsed.campaigns) {
      cache = parsed;
      return cache;
    }
  } catch {
    /* no store yet */
  }
  cache = { latestId: null, campaigns: {} };
  return cache;
}

function persist() {
  try {
    fs.writeFileSync(storePath(), JSON.stringify(cache));
  } catch {
    /* read-only FS: keep in memory only */
  }
}

export function saveCampaign(state: CampaignState, makeLatest = true) {
  const s = load();
  s.campaigns[state.id] = state;
  if (makeLatest) s.latestId = state.id;
  // Keep the store small: retain the 20 most recent campaigns.
  const ids = Object.keys(s.campaigns);
  if (ids.length > 20) {
    ids
      .sort((a, b) => s.campaigns[a].createdAt.localeCompare(s.campaigns[b].createdAt))
      .slice(0, ids.length - 20)
      .forEach((id) => delete s.campaigns[id]);
  }
  persist();
}

export function getCampaign(id?: string | null): CampaignState | null {
  const s = load();
  const key = id || s.latestId;
  return key ? s.campaigns[key] || null : null;
}

export function getLatestCampaign(): CampaignState | null {
  return getCampaign(null);
}

/** Test helper. */
export function resetStore() {
  cache = { latestId: null, campaigns: {} };
  persist();
}
