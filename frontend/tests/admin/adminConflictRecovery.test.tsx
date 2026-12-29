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
  return { user, writes, input, reload, finish, reads: () => reads, savedRow: () => saved, finishSave: () => completeSave!() };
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
    const { user, writes, reload, finish, reads, savedRow, finishSave } = await conflict(page);
    const numbering = page.route === '/admin/numbering';
    // 충돌 직후까지의 조회: 그룹은 처음 한 번, 채번은 처음과 저장 실패 뒤의 자동 조회 한 번(v4).
    const settled = numbering ? 2 : 1;
    await reload();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '닫기' }));
    await user.click(screen.getByTestId(page.edit));
    const input = screen.getByTestId(page.field) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, 'NEW');
    const listed = screen.getByTestId(numbering ? 'numbering-row-r1' : 'code-group-COLOR');
    expect(listed).not.toHaveTextContent('SERVER');
    await finish();
    // 늦은 v7은 뒤의 목록까지 도착했고, 새 창은 열 때의 값(그룹 v3, 채번 v4)을 그대로 쓴다.
    expect(listed).toHaveTextContent('SERVER');
    expect(reads()).toBe(settled + 1);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('NEW');
    expect(screen.queryByTestId(page.latest)).toBeNull();
    expect(writes).toHaveLength(1);
    const untouched = screen.getByTestId(numbering ? 'numbering-separator' : 'code-editor-nameEn');
    expect(untouched).toHaveValue(numbering ? '_' : 'Color');
    if (numbering) expect(screen.getByTestId('numbering-preview')).toHaveTextContent('NEW_0001');

    // 낡은 버전은 버튼, Enter, 제출 어느 쪽으로도 보내지 않고 저절로 다시 읽지도 않는다.
    const unsent = async (attempt: () => unknown) => {
      await attempt();
      await settle();
      expect(writes).toHaveLength(1);
      expect(reads()).toBe(settled + 1);
      const button = screen.getByTestId(page.submit);
      if (numbering) expect(button).toHaveAttribute('aria-disabled', 'true');
      else expect(button).toBeDisabled();
      expect(screen.getByTestId(page.reload)).toBeEnabled();
      expect(screen.queryByTestId(page.latest)).toBeNull();
      expect(input).toHaveValue('NEW');
      expect(untouched).toHaveValue(numbering ? '_' : 'Color');
    };
    await unsent(() => user.click(screen.getByTestId(page.submit)));
    await unsent(() => user.type(input, '{Enter}'));
    await unsent(() => fireEvent.submit(input.form!));
    expect(savedRow()).toBeUndefined();

    // 새 창에서 직접 읽는 동안에도 보내지 않고, 읽은 것만으로 저장하지 않는다.
    await reload();
    fireEvent.submit(input.form!);
    await settle();
    expect(writes).toHaveLength(1);
    await finish();
    await screen.findByTestId(page.latest);
    expect(reads()).toBe(settled + 2);
    expect(input).toHaveValue('NEW');
    expect(untouched).toHaveValue(numbering ? '.' : 'Updated');
    if (numbering) expect(screen.getByTestId('numbering-preview')).toHaveTextContent('NEW.0008');
    expect(writes).toHaveLength(1);

    // 확인한 v7과 새 창의 값으로 한 번만 저장하고, 처리 중에는 거듭 보내지 않는다.
    await user.click(screen.getByTestId(page.submit));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ method: 'PUT', apiPath: page.path + '/' + page.id, ifMatch: '"7"' });
    expect(writes[1].body).toEqual(numbering
      ? { prefix: 'NEW', datePattern: 'NONE', separator: '.', seqDigits: 4, startValue: 1, active: true }
      : { code: 'COLOR', nameKo: 'NEW', nameEn: 'Updated', description: null, active: true });
    await user.click(screen.getByTestId(page.submit));
    fireEvent.submit(input.form!);
    expect(writes).toHaveLength(2);
    expect(reads()).toBe(settled + 2);
    finishSave();
    await settle();
    expect(savedRow()).toMatchObject(numbering
      ? { prefix: 'NEW', separator: '.', version: 8 }
      : { nameKo: 'NEW', nameEn: 'Updated', version: 8 });
    expect(writes).toHaveLength(2);
    // 저장 뒤의 목록 조회 한 번으로 v8을 받아, 다시 연 창도 그 값에서 시작한다.
    expect(reads()).toBe(settled + 3);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByTestId(page.edit));
    expect(screen.getByTestId(page.field)).toHaveValue('NEW');
    expect(screen.queryByTestId(page.reload)).toBeNull();
    expect(writes).toHaveLength(2);
  });
});
