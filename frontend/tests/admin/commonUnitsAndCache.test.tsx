import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { CodeItem } from '../../src/api/codes';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp } from '../lateWriteHarness';

const users = [{ id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const }];
const group = {
  code: 'UNIT_OF_MEASURE', nameKo: '측정 단위', nameEn: 'Unit', active: true, systemLocked: true, version: 0, description: null,
};
const min = -2147483648;
const max = 2147483647;
const field = (name: string) => screen.getByTestId(`code-editor-${name}`);
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

async function openCodes() {
  const item: CodeItem = {
    id: 'item-1', groupCode: group.code, code: 'M', nameKo: '미터', nameEn: 'Meter', active: true,
    sortOrder: max, version: 0, extraJson: null,
  };
  const writes: MockRequest[] = [];
  stubFetch((req) => {
    if (req.apiPath === '/admin/code-groups') return jsonResponse({ items: [group] });
    if (!req.apiPath.startsWith('/admin/code-groups/UNIT_OF_MEASURE/items')) return;
    if (req.method === 'GET') return jsonResponse({ items: [item] });
    writes.push(req);
    if (req.method === 'PUT' && req.ifMatch !== `"${item.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
    return jsonResponse({ ...item, ...req.body, version: item.version + 1 });
  }, { users });
  renderApp('/admin/codes', 'admin');
  await screen.findByTestId('code-item-edit-M');
  return { user: userEvent.setup(), writes, item };
}

it('정렬 최댓값 다음 항목의 기본값은 상한을 넘지 않고 최솟값도 등록한다', async () => {
  const { user, writes } = await openCodes();
  await user.click(screen.getByTestId('code-item-create-btn'));
  expect(field('sortOrder')).toHaveValue(String(max));
  change('code', 'cm');
  change('nameKo', '센티미터');
  change('nameEn', 'Centimeter');
  change('sortOrder', String(min));
  await user.click(field('submit'));
  expect(writes[0]).toMatchObject({ method: 'POST', body: { code: 'CM', sortOrder: min } });
});

it.each([min, max])('정렬 범위를 벗어나면 양쪽 경계를 안내하고 %i로 수정할 수 있다', async (value) => {
  const { user, writes } = await openCodes();
  await user.click(screen.getByTestId('code-item-edit-M'));
  change('sortOrder', String(value + Math.sign(value)));
  await user.click(field('submit'));
  expect(field('messages')).toHaveTextContent(/-2147483648.*2147483647/);
  expect(writes).toHaveLength(0);
  change('sortOrder', String(value));
  await user.click(field('submit'));
  expect(writes[0]).toMatchObject({ method: 'PUT', body: { sortOrder: value } });
});

it.each(['미터', '다른 이름'])('연속 409에서 최신 이름(%s)을 초안과 비교하고 명시적인 저장을 기다린다', async (latest) => {
  const { user, writes, item } = await openCodes();
  await user.click(screen.getByTestId('code-item-edit-M'));
  change('nameKo', '내 초안');
  for (const name of ['다른 이름', latest]) {
    item.version++;
    item.nameKo = name;
    item.nameEn = `Meter ${item.version}`;
    await user.click(field('submit'));
    await user.click(await screen.findByTestId('stale-reload-btn'));
    expect(await screen.findByTestId('code-editor-latest')).toHaveTextContent(`한국어 이름: ${name}`);
    expect(field('nameKo')).toHaveValue('내 초안');
    expect(field('nameEn')).toHaveValue(item.nameEn);
    expect(writes).toHaveLength(item.version);
  }
  await user.click(field('submit'));
  await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
  expect(writes.map((w) => w.ifMatch)).toEqual(['"0"', '"1"', '"2"']);
  expect(writes[2].body).toMatchObject({ nameKo: '내 초안', nameEn: 'Meter 2' });
});

const codes = 'common-code-by-group';
const settings = 'system-settings-public';

it.each([
  { target: codes, warmedCaches: [], failedCaches: [codes] },
  { target: 'ALL', warmedCaches: [], failedCaches: [codes, settings] },
  { target: 'ALL', warmedCaches: [settings], failedCaches: [codes] },
])('워밍업 실패 항목과 다음 조회 동작을 경고한다 $target $warmedCaches', async (result) => {
  const user = userEvent.setup();
  stubFetch((req) => {
    if (req.apiPath === '/admin/cache/stats') return jsonResponse({
      provider: 'caffeine', enabled: true, warmupEnabled: true, generatedAt: '2026-12-26T01:00:00Z',
      caches: [codes, settings].map((name) => ({
        name, description: name, estimatedSize: 0, hitCount: 0, missCount: 0, hitRate: 0, evictionCount: 0,
        ttlSeconds: 60, maxSize: 100, warmupStatus: 'NEVER',
      })),
    });
    if (req.apiPath === '/admin/cache/warmup') return jsonResponse({ ...result, totalLoadedCount: 0, skippedCaches: [] });
  }, { users });
  renderApp('/admin/cache', 'admin');
  await user.click(await screen.findByTestId(result.target === 'ALL' ? 'cache-warmup-all-btn' : `cache-warmup-${codes}`));
  const notice = await screen.findByTestId('cache-action-notice');
  expect(notice).toHaveAttribute('role', 'alert');
  for (const name of result.failedCaches) expect(notice).toHaveTextContent(name);
  expect(notice).toHaveTextContent(/실패.*다음 조회/);
  if (result.target === 'ALL') expect(notice).toHaveTextContent(`성공 ${result.warmedCaches.length}개`);
});

it('재조회한 이름이 초안과 같아지면 이전 충돌의 이름을 경고하지 않는다', async () => {
  const { user, item } = await openCodes();
  await user.click(screen.getByTestId('code-item-edit-M'));
  change('nameKo', '내 초안');
  for (const name of ['다른 이름', '내 초안']) {
    item.version++;
    item.nameKo = name;
    await user.click(field('submit'));
    await user.click(await screen.findByTestId('stale-reload-btn'));
    const latest = await screen.findByTestId('code-editor-latest');
    if (name === '내 초안') expect(latest).not.toHaveTextContent('한국어 이름');
    else expect(latest).toHaveTextContent('한국어 이름: 다른 이름');
  }
});
