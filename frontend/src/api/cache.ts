import { requestJson, type RequestContext } from './client';

export type CacheWarmupStatus = 'NEVER' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';

export interface CacheEntryStats {
  name: string;
  description: string;
  estimatedSize: number;
  hitCount: number;
  missCount: number;
  hitRate: number;
  evictionCount: number;
  ttlSeconds: number;
  maxSize: number;
  warmupStatus: CacheWarmupStatus;
  lastWarmedAt: string | null;
  lastWarmupLoadedCount: number;
  lastWarmupDurationMs: number;
  lastWarmupError: string | null;
}

export interface CacheStatsResponse {
  provider: string;
  enabled: boolean;
  warmupEnabled: boolean;
  generatedAt: string;
  caches: CacheEntryStats[];
}

export interface CacheEvictResult {
  provider: string;
  target: string;
  evictedCaches: string[];
  occurredAt: string;
}

export interface CacheWarmupResult {
  provider: string;
  target: string;
  warmedCaches: string[];
  failedCaches: string[];
  skippedCaches: string[];
  totalLoadedCount: number;
  occurredAt: string;
}

export const cacheApi = {
  getStats(ctx: RequestContext): Promise<CacheStatsResponse> {
    return requestJson<CacheStatsResponse>('/admin/cache/stats', { ctx });
  },
  evict(cacheName: string | undefined, ctx: RequestContext): Promise<CacheEvictResult> {
    return requestJson<CacheEvictResult>('/admin/cache/evict', {
      method: 'POST',
      body: cacheName ? { cacheName } : {},
      ctx,
    });
  },
  warmup(cacheName: string | undefined, ctx: RequestContext): Promise<CacheWarmupResult> {
    return requestJson<CacheWarmupResult>('/admin/cache/warmup', {
      method: 'POST',
      body: cacheName ? { cacheName } : {},
      ctx,
    });
  },
};
