// Persistence behind a tiny key-value interface, with three backends:
//   • REDIS_URL                          → any Redis over TCP (Vercel's Redis integration)
//   • KV_REST_API_URL + KV_REST_API_TOKEN → Upstash Redis over REST
//   • neither                            → in-memory cache + JSON file in /tmp (local dev, tests)
// A real Redis makes days-long email conversations survive across serverless instances.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Redis as UpstashRedis } from '@upstash/redis';
import { createClient } from 'redis';
import type { CampaignState } from './types';

const PREFIX = 'glowleaf:';
const KEEP = 20;

interface KV {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
}

// ---------------------------------------------------------------- backends

// Only the three commands we use, so the store does not depend on node-redis' generic types.
interface TcpClient {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, options?: object): Promise<unknown>;
  del(key: string): Promise<unknown>;
}
let tcp: Promise<TcpClient> | null = null;
function tcpClient(url: string): Promise<TcpClient> {
  if (!tcp) {
    const c = createClient({ url, socket: { connectTimeout: 8000, reconnectStrategy: (n: number) => (n > 3 ? false : 200 * n) } });
    c.on('error', () => {
      /* surfaced on the next command */
    });
    const p = c.connect().then(() => c as unknown as TcpClient);
    p.catch(() => {
      tcp = null;
    });
    tcp = p;
  }
  return tcp;
}

function tcpKV(url: string): KV {
  return {
    async get(k) {
      const v = await (await tcpClient(url)).get(k);
      return v === null || v === undefined ? null : String(v);
    },
    async set(k, v) {
      await (await tcpClient(url)).set(k, v);
    },
    async setNx(k, v, ttl) {
      const r = await (await tcpClient(url)).set(k, v, { condition: 'NX', expiration: { type: 'EX', value: ttl } });
      return r === 'OK';
    },
    async del(k) {
      await (await tcpClient(url)).del(k);
    },
  };
}

function upstashKV(url: string, token: string): KV {
  const r = new UpstashRedis({ url, token, automaticDeserialization: false });
  return {
    async get(k) {
      const v = await r.get<string>(k);
      return v === null || v === undefined ? null : String(v);
    },
    async set(k, v) {
      await r.set(k, v);
    },
    async setNx(k, v, ttl) {
      return (await r.set(k, v, { nx: true, ex: ttl })) === 'OK';
    },
    async del(k) {
      await r.del(k);
    },
  };
}

// File backend (per-process). Locks live in memory only and are never written to disk.
interface FileShape {
  data: Record<string, string>;
}
let fileCache: FileShape | null = null;
const memLocks = new Map<string, number>();
function storePath() {
  return process.env.GLOWLEAF_STORE_PATH || path.join(os.tmpdir(), 'glowleaf-store-v2.json');
}
function fileLoad(): FileShape {
  if (fileCache) return fileCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as FileShape;
    if (parsed?.data) return (fileCache = parsed);
  } catch {
    /* no store yet */
  }
  return (fileCache = { data: {} });
}
function filePersist() {
  try {
    fs.writeFileSync(storePath(), JSON.stringify(fileCache));
  } catch {
    /* read-only FS: memory only */
  }
}
const fileKV: KV = {
  async get(k) {
    return fileLoad().data[k] ?? null;
  },
  async set(k, v) {
    fileLoad().data[k] = v;
    filePersist();
  },
  async setNx(k, _v, ttl) {
    const now = Date.now();
    if ((memLocks.get(k) ?? 0) > now) return false;
    memLocks.set(k, now + ttl * 1000);
    return true;
  },
  async del(k) {
    if (memLocks.delete(k)) return;
    delete fileLoad().data[k];
    filePersist();
  },
};

let kvCache: { kv: KV; mode: 'redis' | 'file' } | null = null;
function backend() {
  if (kvCache) return kvCache;
  const forceFile = process.env.GLOWLEAF_STORE === 'file';
  const tcpUrl = process.env.REDIS_URL || process.env.KV_URL;
  const restUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const restToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!forceFile && restUrl && restToken) kvCache = { kv: upstashKV(restUrl, restToken), mode: 'redis' };
  else if (!forceFile && tcpUrl) kvCache = { kv: tcpKV(tcpUrl), mode: 'redis' };
  else kvCache = { kv: fileKV, mode: 'file' };
  return kvCache;
}
const kv = () => backend().kv;

export function storageMode(): 'redis' | 'file' {
  return backend().mode;
}

// ---------------------------------------------------------------- campaigns

interface IndexEntry {
  id: string;
  createdAt: string;
}

async function readIndex(): Promise<IndexEntry[]> {
  const raw = await kv().get(`${PREFIX}index`);
  try {
    return raw ? (JSON.parse(raw) as IndexEntry[]) : [];
  } catch {
    return [];
  }
}

export async function saveCampaign(state: CampaignState, makeLatest = true): Promise<void> {
  await kv().set(`${PREFIX}campaign:${state.id}`, JSON.stringify(state));
  const index = await readIndex();
  if (!index.some((e) => e.id === state.id)) {
    index.push({ id: state.id, createdAt: state.createdAt });
    index.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const drop = index.splice(0, Math.max(0, index.length - KEEP));
    for (const e of drop) await kv().del(`${PREFIX}campaign:${e.id}`);
    await kv().set(`${PREFIX}index`, JSON.stringify(index));
  }
  if (makeLatest) await kv().set(`${PREFIX}latest`, state.id);
}

export async function getCampaign(id?: string | null): Promise<CampaignState | null> {
  const key = id || (await kv().get(`${PREFIX}latest`));
  if (!key) return null;
  const raw = await kv().get(`${PREFIX}campaign:${key}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CampaignState;
  } catch {
    return null;
  }
}

export async function getLatestCampaign(): Promise<CampaignState | null> {
  return getCampaign(null);
}

/** Most recent campaigns first. */
export async function listCampaigns(limit = KEEP): Promise<CampaignState[]> {
  const index = (await readIndex()).slice(-limit).reverse();
  const out: CampaignState[] = [];
  for (const e of index) {
    const c = await getCampaign(e.id);
    if (c) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------- locks & meta

/** Mutex so two inbox syncs (or a sync and a simulator event) never clash. */
export async function acquireLock(name: string, ttlSeconds: number): Promise<boolean> {
  return kv().setNx(`${PREFIX}lock:${name}`, '1', ttlSeconds);
}

export async function releaseLock(name: string): Promise<void> {
  await kv().del(`${PREFIX}lock:${name}`);
}

export async function setMeta(key: string, value: string): Promise<void> {
  await kv().set(`${PREFIX}meta:${key}`, value);
}

export async function getMeta(key: string): Promise<string | null> {
  return kv().get(`${PREFIX}meta:${key}`);
}

/** Test helper. */
export async function resetStore(): Promise<void> {
  fileCache = { data: {} };
  memLocks.clear();
  filePersist();
}
