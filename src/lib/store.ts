// Persistence. Uses Upstash Redis when configured (Vercel Marketplace sets
// KV_REST_API_URL / KV_REST_API_TOKEN), so real email conversations that run
// for days survive across serverless instances. Otherwise falls back to an
// in-memory cache backed by a JSON file in /tmp (local dev and tests).
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Redis } from '@upstash/redis';
import type { CampaignState } from './types';

const PREFIX = 'glowleaf:';
const KEEP = 20;

// ---------------------------------------------------------------- redis

let redis: Redis | null | undefined;
function getRedis(): Redis | null {
  if (redis !== undefined) return redis;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  redis = url && token && process.env.GLOWLEAF_STORE !== 'file' ? new Redis({ url, token }) : null;
  return redis;
}

export function storageMode(): 'redis' | 'file' {
  return getRedis() ? 'redis' : 'file';
}

// ---------------------------------------------------------------- file

interface FileShape {
  latestId: string | null;
  campaigns: Record<string, CampaignState>;
  kv: Record<string, { value: string; expires: number }>;
}

function storePath() {
  return process.env.GLOWLEAF_STORE_PATH || path.join(os.tmpdir(), 'glowleaf-store.json');
}

let cache: FileShape | null = null;
function fileLoad(): FileShape {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as FileShape;
    if (parsed?.campaigns) {
      const kv = Object.fromEntries(Object.entries(parsed.kv ?? {}).filter(([k]) => !k.startsWith('lock:')));
      cache = { ...parsed, kv };
      return cache;
    }
  } catch {
    /* no store yet */
  }
  cache = { latestId: null, campaigns: {}, kv: {} };
  return cache;
}
function filePersist() {
  try {
    // Locks are per-process only; never write them to disk, or another instance would wait on a stale one.
    const kv = Object.fromEntries(Object.entries(cache?.kv ?? {}).filter(([k]) => !k.startsWith('lock:')));
    fs.writeFileSync(storePath(), JSON.stringify({ ...cache, kv }));
  } catch {
    /* read-only FS: memory only */
  }
}

// ---------------------------------------------------------------- API

export async function saveCampaign(state: CampaignState, makeLatest = true): Promise<void> {
  const r = getRedis();
  if (r) {
    await r.set(`${PREFIX}campaign:${state.id}`, JSON.stringify(state));
    await r.zadd(`${PREFIX}campaigns`, { score: Date.parse(state.createdAt) || Date.now(), member: state.id });
    if (makeLatest) await r.set(`${PREFIX}latest`, state.id);
    const count = await r.zcard(`${PREFIX}campaigns`);
    if (count > KEEP) {
      const old = (await r.zrange(`${PREFIX}campaigns`, 0, count - KEEP - 1)) as string[];
      for (const id of old) await r.del(`${PREFIX}campaign:${id}`);
      await r.zremrangebyrank(`${PREFIX}campaigns`, 0, count - KEEP - 1);
    }
    return;
  }
  const s = fileLoad();
  s.campaigns[state.id] = state;
  if (makeLatest) s.latestId = state.id;
  const ids = Object.keys(s.campaigns).sort((a, b) => s.campaigns[a].createdAt.localeCompare(s.campaigns[b].createdAt));
  ids.slice(0, Math.max(0, ids.length - KEEP)).forEach((id) => delete s.campaigns[id]);
  filePersist();
}

function parse(raw: unknown): CampaignState | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as CampaignState;
    } catch {
      return null;
    }
  }
  return raw as CampaignState; // @upstash/redis auto-deserialises JSON
}

export async function getCampaign(id?: string | null): Promise<CampaignState | null> {
  const r = getRedis();
  if (r) {
    const key = id || ((await r.get<string>(`${PREFIX}latest`)) as string | null);
    if (!key) return null;
    return parse(await r.get(`${PREFIX}campaign:${key}`));
  }
  const s = fileLoad();
  const key = id || s.latestId;
  return key ? s.campaigns[key] || null : null;
}

export async function getLatestCampaign(): Promise<CampaignState | null> {
  return getCampaign(null);
}

/** Most recent campaigns first. */
export async function listCampaigns(limit = KEEP): Promise<CampaignState[]> {
  const r = getRedis();
  if (r) {
    const ids = (await r.zrange(`${PREFIX}campaigns`, 0, limit - 1, { rev: true })) as string[];
    const out: CampaignState[] = [];
    for (const id of ids) {
      const c = parse(await r.get(`${PREFIX}campaign:${id}`));
      if (c) out.push(c);
    }
    return out;
  }
  const s = fileLoad();
  return Object.values(s.campaigns)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

/** Simple mutex so two inbox syncs never process the same email twice. */
export async function acquireLock(name: string, ttlSeconds: number): Promise<boolean> {
  const r = getRedis();
  if (r) {
    const ok = await r.set(`${PREFIX}lock:${name}`, '1', { nx: true, ex: ttlSeconds });
    return ok === 'OK';
  }
  const s = fileLoad();
  const now = Date.now();
  const cur = s.kv[`lock:${name}`];
  if (cur && cur.expires > now) return false;
  s.kv[`lock:${name}`] = { value: '1', expires: now + ttlSeconds * 1000 };
  return true;
}

export async function releaseLock(name: string): Promise<void> {
  const r = getRedis();
  if (r) {
    await r.del(`${PREFIX}lock:${name}`);
    return;
  }
  delete fileLoad().kv[`lock:${name}`];
}

export async function setMeta(key: string, value: string): Promise<void> {
  const r = getRedis();
  if (r) {
    await r.set(`${PREFIX}meta:${key}`, value);
    return;
  }
  fileLoad().kv[`meta:${key}`] = { value, expires: Number.MAX_SAFE_INTEGER };
  filePersist();
}

export async function getMeta(key: string): Promise<string | null> {
  const r = getRedis();
  if (r) return ((await r.get<string>(`${PREFIX}meta:${key}`)) as string | null) ?? null;
  return fileLoad().kv[`meta:${key}`]?.value ?? null;
}

/** Test helper. */
export async function resetStore(): Promise<void> {
  cache = { latestId: null, campaigns: {}, kv: {} };
  filePersist();
}
