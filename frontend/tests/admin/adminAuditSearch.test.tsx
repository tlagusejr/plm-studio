import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuditSearchItem } from '../../src/api/adminAudit';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const admin = { id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const };
const kim = { id: 'u-kim', login: 'kim', displayName: '김사용', systemRole: 'USER' as const, active: true, version: 0 };
const item = (id: string, over: Partial<AuditSearchItem> = {}): AuditSearchItem => ({
  id,
  actorId: admin.id,
  action: 'PROJECT_UPDATED',
  scopeModule: 'PMS',
  scopeId: 'p-1',
  subjectRef: { module: 'PMS', entityType: 'PROJECT', entityId: 'p-1', revisionId: null },
  beforeState: null,
  afterState: null,
  occurredAt: '2026-12-25T01:02:03.123456Z',
  traceId: `trace-${id}`,
  ...over,
});
const items = (count: number) => Array.from({ length: count }, (_, i) => item(String(count - i)));
const csvResponse = () => new Response('\ufeffid\r\n', {
  headers: { 'Content-Type': 'text/csv; charset=UTF-8', 'Content-Disposition': 'attachment; filename="audit-search.csv"' },
});

type Answer = (req: MockRequest) => Response | Promise<Response>;
interface Options { search?: Answer; csv?: Answer; login?: string; pageSize?: number }

const createObjectURL = vi.fn((_blob: Blob) => 'blob:csv');
beforeEach(() => {
  createObjectURL.mockClear();
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

function open({ search = () => jsonResponse({ items: items(1), limit: 200 }), csv = csvResponse, login = 'admin', pageSize }: Options = {}) {
  const calls: string[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  stubFetch(
    (req) => {
      calls.push(req.apiPath);
      const path = req.pathname.replace('/api/v1', '');
      if (path === '/settings/public') return jsonResponse(pageSize ? { UI_DEFAULT_PAGE_SIZE: pageSize } : {});
      if (path === '/admin/users') return jsonResponse({ items: [{ ...admin, active: true, version: 0 }, kim] });
      if (path === '/admin/audit') return jsonResponse({ items: [] });
      if (path === '/admin/audit/search') { signals.push(req.signal); return search(req); }
      if (path === '/admin/audit/export.csv') return csv(req);
    },
    { users: [admin, ...DEFAULT_DEMO_USERS], emptyProjects: true },
  );
  const app = renderApp('/admin/audit', login);
  const of = (prefix: string) => calls.filter((c) => c === prefix || c.startsWith(`${prefix}?`));
  return { app, calls, signals, user: userEvent.setup(), lists: () => of('/admin/audit'), searches: () => of('/admin/audit/search'), exports: () => of('/admin/audit/export.csv') };
}
const searchButton = () => screen.findByRole('button', { name: '검색' });
const csvButton = () => screen.findByRole('button', { name: 'CSV 내보내기' });
const resultRows = () => screen.getAllByTestId(/^admin-audit-search-row-/);

it('검색을 누르기 전에는 기존 목록만 부르고, 누르면 조건을 UTC 그대로 보낸다', async ({ signal }) => {
  const { user: pageUser, lists, searches } = open();
  // 입력 사이의 기본 대기 중에 제한 시간이 끝나면 남은 입력을 다음 검사의 화면에 보내지 않고 멈춘다.
  const user = pageUser.setup({
    advanceTimers: async (ms) => {
      await new Promise((resolve) => { setTimeout(resolve, ms); });
      signal.throwIfAborted();
    },
  });
  // 첫 조회 전에 React 작업을 처리한다.
  await act(async () => { await Promise.resolve(); });
  signal.throwIfAborted();
  await screen.findByRole('option', { name: '김사용 (kim)' });
  signal.throwIfAborted();
  await screen.findByText('변경 기록이 없습니다.');
  signal.throwIfAborted();
  expect(lists()).toEqual(['/admin/audit']);
  expect(searches()).toEqual([]);
  expect(screen.queryByRole('button', { name: 'CSV 내보내기' })).not.toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText('한 사람'), 'u-kim');
  signal.throwIfAborted();
  await user.selectOptions(screen.getByLabelText('모듈'), 'PMS');
  signal.throwIfAborted();
  await user.type(screen.getByLabelText('행위 코드'), ' PROJECT_UPDATED ');
  signal.throwIfAborted();
  await user.type(screen.getByLabelText('추적 ID'), 't&1');
  signal.throwIfAborted();
  fireEvent.change(screen.getByLabelText('시작 (UTC, 포함)'), { target: { value: '2026-12-25T00:00' } });
  fireEvent.change(screen.getByLabelText('종료 (UTC, 제외)'), { target: { value: '2026-12-26T00:00' } });
  fireEvent.change(screen.getByLabelText('최대 건수 (1~1000)'), { target: { value: '50' } });
  expect(searches()).toEqual([]);
  const search = await searchButton();
  signal.throwIfAborted();
  await user.click(search);
  signal.throwIfAborted();

  await waitFor(() => expect(searches()).toHaveLength(1));
  signal.throwIfAborted();
  expect(Object.fromEntries(new URLSearchParams(searches()[0].split('?')[1]))).toEqual({
    actorId: 'u-kim',
    module: 'PMS',
    action: 'PROJECT_UPDATED',
    traceId: 't&1',
    from: '2026-12-25T00:00:00Z',
    to: '2026-12-26T00:00:00Z',
    limit: '50',
  });
  const cells = within((await screen.findAllByTestId(/^admin-audit-search-row-/))[0]).getAllByRole('cell').map((c) => c.textContent);
  expect(cells).toEqual(['2026-12-25 01:02:03.123456Z', '관리자 (admin)', 'PMS · p-1', 'PROJECT (p-1)', 'PROJECT_UPDATED', 'trace-1']);
  expect(screen.getByTestId('admin-audit-applied')).toHaveTextContent('한 사람 김사용 (kim), 모듈 PMS, 행위 PROJECT_UPDATED, 추적 ID t&1, 시작 2026-12-25 00:00:00Z(포함), 종료 2026-12-26 00:00:00Z(제외), 상한 50건');
  expect(lists()).toHaveLength(1);
});

it('상한이 범위 밖이면 보정해 보내지 않고 요청 자체를 막는다', async () => {
  const { user, searches } = open();
  const limit = await screen.findByLabelText('최대 건수 (1~1000)');
  for (const value of ['0', '1001', '1.5', '']) {
    fireEvent.change(limit, { target: { value } });
    await user.click(await searchButton());
  }
  await settle();
  expect(searches()).toEqual([]);
});

it.each([10, 100])('표시 단위 %i건과 상한을 구분하고, 펼치기 전후에 같은 CSV를 요청한다', async (pageSize) => {
  const { user, searches, exports } = open({ pageSize, search: () => jsonResponse({ items: items(150), limit: 150 }) });
  fireEvent.change(await screen.findByLabelText('최대 건수 (1~1000)'), { target: { value: '150' } });
  await user.click(await searchButton());
  await user.click(await csvButton());
  await screen.findByText('CSV를 내려받았습니다.');
  expect(resultRows()).toHaveLength(pageSize);
  expect(screen.getByText(/검색 결과 150건\..*더 있을 수 있으니/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: `더 보기 (${150 - pageSize}건 남음)` }));
  expect(resultRows()).toHaveLength(Math.min(150, pageSize * 2));
  await user.click(await csvButton());
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
  expect(searches()).toHaveLength(1);
  const query = searches()[0].split('?')[1];
  expect(exports()).toEqual([`/admin/audit/export.csv?${query}`, `/admin/audit/export.csv?${query}`]);
});

it('결과가 상한보다 적으면 더 있다고 하지 않는다', async () => {
  const { user } = open();
  await user.click(await searchButton());
  expect(await screen.findByText('검색 결과 1건.')).toBeInTheDocument();
  expect(screen.queryByText(/더 있을 수/)).not.toBeInTheDocument();
});

it('입력을 바꾸면 다시 적용할 때까지 내보내기를 막고 마지막 적용 조건을 보인다', async () => {
  const { user, exports, searches } = open();
  await user.type(await screen.findByLabelText('행위 코드'), 'A');
  await user.click(await searchButton());
  expect(await csvButton()).toBeEnabled();
  await user.type(screen.getByLabelText('행위 코드'), 'B');
  expect(await csvButton()).toBeDisabled();
  expect(screen.getByText(/아직 적용하지 않았습니다/)).toBeInTheDocument();
  expect(screen.getByTestId('admin-audit-applied')).toHaveTextContent('행위 A,');
  await user.click(await searchButton());
  await waitFor(() => expect(searches()).toHaveLength(2));
  await waitFor(async () => expect(await csvButton()).toBeEnabled());
  await user.click(await csvButton());
  await waitFor(() => expect(exports()).toEqual(['/admin/audit/export.csv?action=AB&limit=200']));
});

it('초기화하면 이전 결과와 내려받기를 치우고 기본 목록을 새로 읽는다', async () => {
  const { user, lists } = open();
  await user.type(await screen.findByLabelText('행위 코드'), 'A');
  await user.click(await searchButton());
  await csvButton();
  await user.click(screen.getByRole('button', { name: '초기화' }));
  expect(screen.queryByTestId('admin-audit-search-results')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'CSV 내보내기' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('행위 코드')).toHaveValue('');
  expect(screen.getByLabelText('최대 건수 (1~1000)')).toHaveValue(200);
  expect(await screen.findByText('변경 기록이 없습니다.')).toBeInTheDocument();
  expect(lists()).toHaveLength(2);
});

it('앞선 검색의 늦은 응답은 새 검색 결과를 덮지 않는다', async () => {
  let releaseFirst: (() => void) | undefined;
  const { user, signals } = open({
    search: (req) => req.params.get('action') === 'A'
      ? new Promise((resolve) => { releaseFirst = () => resolve(jsonResponse({ items: [item('old')], limit: 200 })); })
      : jsonResponse({ items: [item('new')], limit: 200 }),
  });
  const action = await screen.findByLabelText('행위 코드');
  await user.type(action, 'A');
  await user.click(await searchButton());
  await waitFor(() => expect(releaseFirst).toBeDefined());
  await user.type(action, 'B');
  await user.click(await searchButton());
  await screen.findByTestId('admin-audit-search-row-new');
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => releaseFirst!());
  await settle();
  expect(resultRows().map((r) => r.dataset.testid)).toEqual(['admin-audit-search-row-new']);
});

it('내보내는 중 초기화하면 늦게 온 CSV를 저장하지 않는다', async () => {
  let release: (() => void) | undefined;
  const { user, exports } = open({ csv: () => new Promise((resolve) => { release = () => resolve(csvResponse()); }) });
  await user.click(await searchButton());
  await user.click(await csvButton());
  await waitFor(() => expect(release).toBeDefined());
  // 진행 중에는 초점을 잃지 않으면서 두 번 보내지 않는다.
  const pending = screen.getByRole('button', { name: '내보내는 중...' });
  expect(pending).toHaveFocus();
  await user.click(pending);
  expect(exports()).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '초기화' }));
  await act(async () => release!());
  await settle();
  expect(createObjectURL).not.toHaveBeenCalled();
});

it('CSV가 아닌 응답은 저장하지 않는다', async () => {
  const { user } = open({ csv: () => jsonResponse({}) });
  await user.click(await searchButton());
  await user.click(await csvButton());
  expect(await screen.findByText('CSV가 아닌 응답이라 저장하지 않았습니다.')).toBeInTheDocument();
  expect(createObjectURL).not.toHaveBeenCalled();
});

it('서버가 거절한 조건은 결과로 보이지 않고 서버 문구를 보인다', async () => {
  const { user } = open({ search: () => apiErrorResponse(400, 'INVALID_INPUT', '시작은 종료보다 앞서야 합니다.') });
  await user.click(await searchButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('시작은 종료보다 앞서야 합니다.');
  expect(screen.queryByRole('button', { name: 'CSV 내보내기' })).not.toBeInTheDocument();
  expect(screen.queryByText('조건에 맞는 감사 기록이 없습니다.')).not.toBeInTheDocument();
});

it.each(['검색', '내보내기'])('%s에서 403이 오면 결과와 내려받기를 치우고 안내한다', async (step) => {
  const forbidden = () => apiErrorResponse(403, 'FORBIDDEN');
  const { user } = open(step === '검색' ? { search: forbidden } : { csv: forbidden });
  await user.click(await searchButton());
  if (step === '내보내기') await user.click(await csvButton());
  expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
  expect(screen.queryByTestId('admin-audit-page')).not.toBeInTheDocument();
  expect(createObjectURL).not.toHaveBeenCalled();
});

it('관리자가 아니면 관리자 API를 한 번도 부르지 않는다', async () => {
  const { calls } = open({ login: 'viewer' });
  expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
  await settle();
  expect(calls.filter((c) => c.startsWith('/admin'))).toEqual([]);
});
