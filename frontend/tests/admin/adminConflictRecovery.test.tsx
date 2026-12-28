import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const pages = [
  {
    name: '공통 코드', route: '/admin/codes', path: '/admin/code-groups', id: 'COLOR',
    edit: 'code-group-edit-btn', field: 'code-editor-nameKo', submit: 'code-editor-submit',
    reload: 'stale-reload-btn', latest: 'code-editor-latest', messages: 'code-editor-messages',
    row: { code: 'COLOR', nameKo: '색상', nameEn: 'Color', description: null, systemLocked: false },
    changes: { nameKo: 'SERVER', nameEn: 'Updated' },
    expected: { nameKo: 'MINE', nameEn: 'Updated' },
  },
  {
    name: '채번 규칙', route: '/admin/numbering', path: '/admin/numbering-rules', id: 'r1',
    edit: 'numbering-edit-r1', field: 'numbering-prefix', submit: 'numbering-submit',
    reload: 'numbering-load-latest', latest: 'numbering-latest', messages: 'numbering-editor-messages',
    row: {
      id: 'r1', targetType: 'PART', scopeId: null, prefix: 'P', datePattern: 'NONE', seqDigits: 4,
      startValue: 1, separator: '-', nextNumber: 'P-0001', nextValues: {},
    },
    changes: { prefix: 'SERVER', separator: '.', nextValues: { NONE: 8 }, nextNumber: 'SERVER.0008' },
    expected: { prefix: 'MINE', separator: '.' },
  },
];

async function conflict(page: typeof pages[number]) {
  const user = userEvent.setup();
  const writes: MockRequest[] = [];
  const original = { ...page.row, active: true, version: 3 };
  const latest = { ...original, ...page.changes, version: 7 };
  const list = <T extends { version: number }>(row: T) => jsonResponse({ businessDate: '2026-12-27', items: [row] });
  let reads = 0;
  let saved: typeof original | undefined;
  let completeSave: (() => void) | undefined;
  let respond: ((response: Response) => void) | undefined;
  stubFetch((req) => {
    if (req.apiPath === '/pdm/scopes' || req.apiPath === '/admin/code-groups/COLOR/items') return jsonResponse({ items: [] });
    if (req.apiPath === page.path && req.method === 'GET') {
      reads++;
      // 채번은 저장 실패 직후 목록도 한 번 갱신한다. 편집 창의 재조회만 지연한다.
      if (writes.length === 0) return list(original);
      if (page.route === '/admin/numbering' && reads === 2) return list({ ...original, version: 4, separator: '_' });
      if (writes.length > 1) return list(saved ?? latest);
      return new Promise<Response>((resolve) => { respond = resolve; });
    }
    if (req.apiPath.startsWith(page.path) && req.method !== 'GET') {
      writes.push(req);
      if (req.ifMatch !== '"7"') return apiErrorResponse(409, 'STALE_VERSION');
      return new Promise<Response>((resolve) => {
        completeSave = () => {
          saved = { ...latest, ...req.body, version: 8 };
          resolve(jsonResponse(saved));
        };
      });
    }
  }, { users: [{ id: 'u-admin', login: 'admin', displayName: 'admin', systemRole: 'ADMIN' }] });
  renderApp(page.route, 'admin');
  await user.click(await screen.findByTestId(page.edit));
  const input = screen.getByTestId(page.field) as HTMLInputElement;
  await user.clear(input);
  await user.type(input, 'MI');
  await user.click(screen.getByTestId(page.submit));
  await screen.findByTestId(page.reload);
  expect(writes).toMatchObject([{ method: 'PUT', apiPath: page.path + '/' + page.id, ifMatch: '"3"' }]);
  expect(reads).toBe(page.route === '/admin/numbering' ? 2 : 1);

  async function reload() {
    const before = reads;
    await user.click(screen.getByTestId(page.reload));
    expect(reads).toBe(before + 1);
    expect(respond).toBeDefined();
    expect(screen.getByTestId(page.messages)).toHaveTextContent('최신 상태를 불러오는 중');
  }
  async function finish(response = list(latest)) {
    respond!(response);
    respond = undefined;
    await settle();
  }
  return { user, writes, input, reload, finish, savedRow: () => saved, finishSave: () => completeSave!() };
}

describe.each(pages)('$name 충돌 복구', (page) => {
  it('조회 대기와 실패 중 제출을 막고 재시도 후 추가 입력과 선택을 유지해 직접 한 번만 저장한다', async () => {
    const { user, writes, input, reload, finish, finishSave } = await conflict(page);
    const blocked = () => {
      const button = screen.getByTestId(page.submit);
      if (page.route === '/admin/numbering') expect(button).toHaveAttribute('aria-disabled', 'true');
      else expect(button).toBeDisabled();
      fireEvent.submit(input.form!);
      expect(writes).toHaveLength(1);
    };
    await reload();
    blocked();
    await finish(apiErrorResponse(500, 'INTERNAL_ERROR', '조회 실패', [], 'trace-reload'));
    expect(screen.getByTestId(page.messages)).toHaveTextContent('trace-reload');
    blocked();
    await reload();
    blocked();
    await user.type(input, 'NE');
    input.setSelectionRange(1, 3);
    if (page.route === '/admin/numbering') expect(screen.getByTestId('numbering-preview')).toHaveTextContent('MINE-0001');
    await finish();
    expect(screen.getByTestId(page.latest)).toHaveTextContent('SERVER');
    expect(input).toHaveValue('MINE');
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
    if (page.route === '/admin/numbering') expect(screen.getByTestId('numbering-preview')).toHaveTextContent('MINE.0008');
    expect(writes).toHaveLength(1);
    await user.click(screen.getByTestId(page.submit));
    expect(writes).toHaveLength(2);
    fireEvent.submit(input.form!);
    finishSave();
    await settle();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ method: 'PUT', apiPath: page.path + '/' + page.id, ifMatch: '"7"', body: page.expected });
  });

  it('닫은 창의 늦은 재조회가 새 편집의 기준값과 버전을 바꾸지 않는다', async () => {
    const { user, writes, reload, finish, savedRow, finishSave } = await conflict(page);
    await reload();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '닫기' }));
    await user.click(screen.getByTestId(page.edit));
    const input = screen.getByTestId(page.field);
    await user.clear(input);
    await user.type(input, 'NEW');
    await finish();
    expect(input).toHaveFocus();
    expect(input).toHaveValue('NEW');
    expect(screen.queryByTestId(page.latest)).toBeNull();
    expect(writes).toHaveLength(1);
    await user.click(screen.getByTestId(page.submit));
    expect(writes).toHaveLength(2);
    const body = page.route === '/admin/numbering' ? { prefix: 'NEW', separator: '_' } : { nameKo: 'NEW', nameEn: 'Color' };
    expect(writes[1]).toMatchObject({ ifMatch: page.route === '/admin/numbering' ? '"4"' : '"3"', body });
    // 새 창에서 직접 보낸 옛 버전은 거절된다. 이전 창의 응답이나 목록 갱신만으로 재전송하지 않는다.
    await screen.findByTestId(page.reload);
    expect(savedRow()).toBeUndefined();
    fireEvent.submit((input as HTMLInputElement).form!);
    await user.click(screen.getByTestId(page.reload));
    await screen.findByTestId(page.latest);
    expect(input).toHaveValue('NEW');
    expect(writes).toHaveLength(2);
    await user.click(screen.getByTestId(page.submit));
    expect(writes[2]).toMatchObject({ method: 'PUT', apiPath: page.path + '/' + page.id, ifMatch: '"7"' });
    finishSave();
    await settle();
    expect(savedRow()).toMatchObject(page.route === '/admin/numbering'
      ? { prefix: 'NEW', separator: '.', version: 8 }
      : { nameKo: 'NEW', nameEn: 'Updated', version: 8 });
    expect(writes).toHaveLength(3);
  });
});
