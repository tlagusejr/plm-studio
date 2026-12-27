import { validateClientErrors, type ClientErrorList } from '../observability/clientErrors';
import { requestJson, type RequestContext } from './client';

export interface JvmMetrics {
  heapUsedBytes: number;
  heapMaxBytes: number;
  heapUsagePercent: number;
  liveThreads: number;
  peakThreads: number;
  availableProcessors: number;
}

export interface DbPoolMetrics {
  poolName: string | null;
  activeConnections: number;
  idleConnections: number;
  totalConnections: number;
  maxConnections: number;
  pendingThreads: number;
}

export interface HttpMetrics {
  totalRequests: number;
  serverErrorRequests: number;
  slowRequests: number;
  recentErrorCount: number;
  recentSlowRequestCount: number;
}

export interface MonitoringSummary {
  status: string;
  generatedAt: string;
  uptimeSeconds: number;
  jvm: JvmMetrics;
  dbPool: DbPoolMetrics;
  http: HttpMetrics;
  slowRequestThresholdMs: number;
  ringBufferCapacity: number;
}

export interface RuntimeErrorItem {
  occurredAt: string;
  traceId: string;
  requestId: string;
  method: string;
  path: string;
  status: number;
  errorCode: string;
  exceptionType: string;
  userId: string | null;
}

export interface MonitoringErrorsResponse {
  items: RuntimeErrorItem[];
  capacity: number;
  totalRecorded: number;
}

export interface SlowRequestItem {
  occurredAt: string;
  traceId: string;
  requestId: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  userId: string | null;
}

export interface MonitoringSlowRequestsResponse {
  items: SlowRequestItem[];
  thresholdMs: number;
  capacity: number;
  totalRecorded: number;
}

export const monitoringApi = {
  async listClientErrors(ctx: RequestContext): Promise<ClientErrorList> {
    return validateClientErrors(await requestJson<ClientErrorList>('/admin/monitoring/client-errors', { ctx }));
  },
  getSummary(ctx: RequestContext): Promise<MonitoringSummary> {
    return requestJson<MonitoringSummary>('/admin/monitoring/summary', { ctx });
  },
  listErrors(ctx: RequestContext, limit = 50): Promise<MonitoringErrorsResponse> {
    return requestJson<MonitoringErrorsResponse>(`/admin/monitoring/errors?limit=${encodeURIComponent(limit)}`, { ctx });
  },
  listSlowRequests(ctx: RequestContext, limit = 50): Promise<MonitoringSlowRequestsResponse> {
    return requestJson<MonitoringSlowRequestsResponse>(`/admin/monitoring/slow-requests?limit=${encodeURIComponent(limit)}`, { ctx });
  },
};
