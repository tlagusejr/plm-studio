export const kinds = {
  JS: 'client.JS',
  PROMISE: 'client.PROMISE',
  REACT: 'client.REACT',
  CHUNK: 'client.CHUNK',
  RESOURCE: 'client.RESOURCE',
  API_5XX: 'client.API_5XX',
  NETWORK: 'client.NETWORK',
} as const;
type Kind = keyof typeof kinds;
const names = ['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError'] as const;
type SafeName = typeof names[number];
const routes = new Map([
  ['/dashboard', 'DASHBOARD'], ['/projects', 'PROJECTS'], ['/tickets', 'TICKETS'], ['/approvals', 'APPROVALS'],
  ['/pdm/parts', 'PARTS'], ['/pdm/bom', 'BOM'], ['/pdm/documents', 'DOCUMENTS'],
  ['/pdm/ecr', 'ECR'], ['/pdm/eco', 'ECO'], ['/pdm/ecn', 'ECN'],
  ['/admin/users', 'USERS'], ['/admin/audit', 'AUDIT'], ['/admin/monitoring', 'MONITORING'],
  ['/admin/cache', 'CACHE'], ['/admin/codes', 'CODES'], ['/admin/settings', 'SETTINGS'],
]);
const projectTabs = new Map([
  ['overview', 'OVERVIEW'], ['gates', 'GATES'], ['wbs', 'WBS'], ['deliverables', 'DELIVERABLES'], ['tickets', 'TICKETS'],
]);

function screenCode(): string {
  const path = location.pathname;
  const project = /^\/projects\/[^/]+(?:\/([^/]+))?\/?$/.exec(path);
  if (project) return projectTabs.get(project[1] ?? new URLSearchParams(location.search).get('tab') ?? 'overview') ?? 'OTHER';
  return routes.get(path) ?? 'OTHER';
}

export interface ClientReport {
  kind: Kind;
  screen: string;
  version: string;
  name: SafeName;
  bundle?: 'MAIN' | 'BOM';
  line?: number;
  column?: number;
  originalTraceId?: string;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const asset = /^\/assets\/(index|PdmBomPage)-([\w-]{8})\.js$/;

function assetVersion(): string {
  const hash = asset.exec(new URL(import.meta.url).pathname)?.[2];
  if (!hash) return 'dev';
  const bytes = atob(hash.replace(/-/g, '+').replace(/_/g, '/'));
  return Array.from(bytes, (byte) => byte.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

function bundleCode(source: string): ClientReport['bundle'] {
  try {
    const url = new URL(source);
    if (url.origin !== location.origin) return;
    const match = asset.exec(url.pathname);
    if (match) return match[1] === 'index' ? 'MAIN' : 'BOM';
  } catch {
    // 소스 주소는 보고하지 않는다.
  }
}

function position(value: number) {
  return Number.isInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined;
}

const version = assetVersion();
const minute = 60_000;
const sendLimit = 20;
const sentKey = 'plm.clientErrors.sentAt';
let sent: number[] = [];

function restoreSendTimes(): number[] {
  try {
    const raw = window.sessionStorage.getItem(sentKey);
    if (!raw || raw.length > 512) return [];
    const times: unknown = JSON.parse(raw);
    if (Array.isArray(times) && times.length <= sendLimit && times.every(Number.isSafeInteger)) return times;
  } catch {
    // 저장소 접근이 차단되거나 기록이 손상되면 현재 문서에서 다시 센다.
  }
  return [];
}

function reserveSend() {
  const now = Date.now();
  // 뒤로 가기 캐시의 문서보다 탭 저장소가 앞서거나, 쓰기 실패로 메모리가 앞설 수 있다.
  // 같은 밀리초의 전송도 한 건씩 짝지어 양쪽에 있는 기록만 중복에서 제외한다.
  const stored = restoreSendTimes();
  for (const at of sent) {
    const index = stored.indexOf(at);
    if (index >= 0) stored.splice(index, 1);
  }
  sent = sent.concat(stored).filter(at => at > now - minute && at <= now)
    .sort((a, b) => a - b).slice(-sendLimit);
  if (sent.length >= sendLimit) return false;
  sent.push(now);
  try {
    window.sessionStorage.setItem(sentKey, JSON.stringify(sent));
  } catch {
    // 쓰기가 실패해도 현재 문서의 한도는 유지한다.
  }
  return true;
}

type Transport = (body: string) => Promise<void>;
interface Context {
  reason?: unknown;
  event?: ErrorEvent;
  original?: string;
  source?: string;
  screen?: string;
}
type Capture = (kind: Kind, context?: Context) => void;
let capture: Capture | undefined;

// 요청을 시작했던 화면과 로그인 세대를 고정한다. 이전 사용자 응답은 새 세대에 보고하지 않는다.
export function observeApi(signal?: AbortSignal) {
  const owner = capture;
  if (!owner) return;
  const screen = screenCode();
  return (status: number, traceId: string) => {
    if (owner !== capture || signal?.aborted) return;
    if (status === 0) owner('NETWORK', { screen });
    else if (status >= 500 && status < 600) owner('API_5XX', { original: traceId, screen });
  };
}

export function reportRenderError(reason: unknown) {
  capture?.('REACT', { reason });
}

export function listenForClientErrors(
  transport: Transport | { prepare: () => Transport | undefined },
  ignore: (reason: unknown) => boolean,
  signal?: AbortSignal,
) {
  const seen = new Map<string, number>();
  const pending: { body: string; at: number }[] = [];
  const chunks = new WeakSet<object>();
  let expiry: number | undefined;

  function deliver(body: string) {
    try {
      if (signal?.aborted) return;
      const send = typeof transport === 'function' ? transport : transport.prepare();
      if (!send || !reserveSend()) return;
      void send(body).catch(() => { /* 보고 실패는 재보고하거나 업무 세션에 전달하지 않는다. */ });
    } catch {
      // 준비 실패는 횟수에 포함하지 않고 해당 보고만 버린다.
    }
  }

  function expire() {
    window.clearTimeout(expiry);
    while (pending.length && pending[0].at <= Date.now() - minute) pending.shift();
    if (pending.length) expiry = window.setTimeout(expire, pending[0].at + minute - Date.now());
  }

  function online() {
    expire();
    for (const item of pending.splice(0)) deliver(item.body);
    window.clearTimeout(expiry);
  }

  const collect: Capture = (kind, { reason, event, original, source, screen } = {}) => {
    try {
      if (signal?.aborted || ignore(reason)) return;
      if (typeof reason === 'object' && reason !== null && chunks.has(reason)) return;
      const name = names.find((key) => reason instanceof Error && reason.name === key) ?? 'Error';
      const report: ClientReport = { kind, name, version, screen: screen ?? screenCode() };
      const file = event?.filename ?? source;
      const bundle = file && bundleCode(file);
      if (bundle) {
        report.bundle = bundle;
        if (event && position(event.lineno)) {
          report.line = event.lineno;
          report.column = position(event.colno);
        }
      }
      const now = Date.now();
      for (const [key, at] of seen) if (at <= now - minute) seen.delete(key);
      const key = JSON.stringify(report);
      if (seen.has(key) || seen.size >= 40) return;
      seen.set(key, now);
      if (kind === 'API_5XX' && typeof original === 'string' && uuid.test(original)) report.originalTraceId = original;
      const body = JSON.stringify(report);
      if (navigator.onLine) deliver(body);
      else if (pending.length < 5) {
        pending.push({ body, at: now });
        expire();
      }
    } catch {
      // 접근자가 예외를 던지는 객체를 포함해 보고할 수 없는 값은 버린다.
    }
  };

  function onError(event: Event) {
    if (event instanceof ErrorEvent) collect('JS', { reason: event.error, event });
    else if (event.target instanceof HTMLLinkElement && event.target.rel === 'modulepreload') {
      collect('CHUNK');
    } else if (event.target instanceof HTMLScriptElement) {
      const src = event.target.src;
      collect(bundleCode(src) ? 'CHUNK' : 'RESOURCE', { source: src });
    } else if (event.target instanceof HTMLElement) collect('RESOURCE');
  }
  function rejected(event: PromiseRejectionEvent) {
    collect('PROMISE', { reason: event.reason });
  }
  function preload(event: Event) {
    const reason = (event as Event & { payload?: unknown }).payload;
    collect('CHUNK');
    if (typeof reason === 'object' && reason !== null) chunks.add(reason);
  }
  function dispose() {
    if (capture === collect) capture = undefined;
    pending.length = 0;
    seen.clear();
    window.clearTimeout(expiry);
    window.removeEventListener('online', online);
    window.removeEventListener('error', onError, true);
    window.removeEventListener('unhandledrejection', rejected);
    window.removeEventListener('vite:preloadError', preload);
    signal?.removeEventListener('abort', dispose);
  }
  capture = collect;
  window.addEventListener('online', online);
  window.addEventListener('error', onError, true);
  window.addEventListener('unhandledrejection', rejected);
  window.addEventListener('vite:preloadError', preload);
  signal?.addEventListener('abort', dispose, { once: true });
  return dispose;
}

export interface ClientEvent {
  receivedAt: string;
  receiptTraceId: string;
  report: ClientReport;
}

export interface ClientErrorList {
  storage: 'MEMORY' | 'FILE' | 'FAILED';
  items: ClientEvent[];
}

const screens = new Set([...routes.values(), ...projectTabs.values(), 'OTHER']);

// 관리자 화면에서도 외부 문자열을 그대로 노출하지 않는다.
export function validateClientErrors(data: ClientErrorList) {
  if (!['MEMORY', 'FILE', 'FAILED'].includes(data.storage) || !Array.isArray(data.items) || data.items.length > 100) {
    throw new Error();
  }
  for (const { receivedAt, receiptTraceId, report } of data.items) {
    if (typeof receiptTraceId !== 'string' || !uuid.test(receiptTraceId) ||
        typeof receivedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(receivedAt) ||
        typeof report.kind !== 'string' || !Object.hasOwn(kinds, report.kind) || !names.includes(report.name) ||
        !screens.has(report.screen) || typeof report.version !== 'string' || !/^(dev|[0-9a-f]{12})$/.test(report.version) ||
        (report.bundle !== undefined && !['MAIN', 'BOM'].includes(report.bundle)) ||
        (report.line !== undefined && (!report.bundle || !position(report.line))) ||
        (report.column !== undefined && (!report.line || !position(report.column))) ||
        (report.originalTraceId !== undefined &&
          (report.kind !== 'API_5XX' || typeof report.originalTraceId !== 'string' || !uuid.test(report.originalTraceId)))) {
      throw new Error();
    }
  }
  return data;
}
