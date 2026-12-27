import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CodeGroup, CodeItem } from '../../src/api/codes';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const users = [{ id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const }];
const A = '000A';
const B = '000B';
const root = '/admin/code-groups';
const itemsPath = (code: string) => `${root}/${code}/items`;
const group = (code: string): CodeGroup => ({
  code, nameKo: `그룹 ${code}`, nameEn: `Group ${code}`, description: null, systemLocked: false, active: true, version: 0,
});
const item = (groupCode: string, code: string, sortOrder = 10): CodeItem => ({
  id: `id-${code}`, groupCode, code, nameKo: `이름 ${code}`, nameEn: `Name ${code}`, sortOrder, extraJson: null, active: true, version: 0,
});

type Reply = (current: () => Response) => Response;
const asIs: Reply = (current) => current();
const failure: Reply = () => apiErrorResponse(500, 'INTERNAL_ERROR', '늦은 실패');

/** 버전을 검사하는 합성 서버. 붙잡은 조회는 취소를 무시하고 release할 때 답한다. */
class Server {
  groups = [group(B)];
  items = [item(B, 'RED'), item(B, 'BLUE', 20), item(A, 'ALPHA')];
  calls: MockRequest[] = [];
  private next: Array<{ path: string; reply: (current: () => Response) => Response | Promise<Response> }> = [];

  install() {
    stubFetch((req) => {
      if (!req.apiPath.startsWith(root)) return undefined;
      this.calls.push(req);
      const current = () => this.respond(req);
      const index = req.method === 'GET' ? this.next.findIndex((n) => n.path === req.apiPath) : -1;
      return index < 0 ? current() : this.next.splice(index, 1)[0].reply(current);
    }, { users });
  }
  replyNext(path: string, reply: Reply) {
    this.next.push({ path, reply });
  }
  hold(path: string) {
    let finish: ((reply: Reply) => void) | undefined;
    this.next.push({ path, reply: (current) => new Promise((resolve) => (finish = (reply) => resolve(reply(current)))) });
    return {
      arrived: () => waitFor(() => expect(finish).toBeDefined()),
      release: async (reply: Reply = asIs) => {
        finish!(reply);
        await settle();
      },
    };
  }
  /** 다른 관리자의 저장. */
  rival(code: string, over: Partial<CodeItem>) {
    this.items = this.items.map((i) => (i.code === code ? { ...i, ...over, version: i.version + 1 } : i));
  }
  rivalGroup(over: Partial<CodeGroup> = {}) {
    this.groups = this.groups.map((g) => (g.code === B ? { ...g, ...over, version: g.version + 1 } : g));
  }
  addFirstGroup() {
    this.groups = [group(A), ...this.groups];
  }
  itemPuts = () => this.calls.filter((c) => c.method === 'PUT' && c.apiPath.includes('/items/')).map((c) => [c.apiPath, c.ifMatch, c.body]);
  reads = (path: string) => this.calls.filter((c) => c.method === 'GET' && c.apiPath === path).length;

  private respond({ apiPath, method, ifMatch, body }: MockRequest): Response {
    const [, , , code, section, id] = apiPath.split('/');
    if (!code) return jsonResponse({ items: this.groups });
    if (!section) {
      const found = this.groups.find((g) => g.code === code)!;
      if (ifMatch !== `"${found.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
      this.rivalGroup(body);
      return jsonResponse(this.groups.find((g) => g.code === code));
    }
    if (method === 'GET') return jsonResponse({ items: this.items.filter((i) => i.groupCode === code) });
    const found = this.items.find((i) => i.id === id && i.groupCode === code)!;
    if (ifMatch !== `"${found.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
    this.rival(found.code, body);
    return jsonResponse(this.items.find((i) => i.id === id));
  }
}

type User = ReturnType<typeof userEvent.setup>;
const field = (name: string) => screen.getByTestId(`code-editor-${name}`) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const rows = () => screen.queryAllByTestId(/^code-item-row-/).map((r) => r.getAttribute('data-testid')!.replace('code-item-row-', ''));
const reload = async (user: User) => user.click(await screen.findByTestId('stale-reload-btn'));
const closeEditor = async (user: User) => {
  await user.click(screen.getByRole('button', { name: '닫기' }));
  expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument();
};
const conflict = async (user: User) => {
  await user.click(field('submit'));
  await screen.findByTestId('stale-version-banner');
};

async function start() {
  const server = new Server();
  server.install();
  renderApp('/admin/codes', 'admin');
  await screen.findByTestId('code-item-edit-RED');
  return { server, user: userEvent.setup() };
}

/** 그룹을 고르지 않은 채 B의 항목을 편집하는 동안, 닫은 그룹 창이 부른 목록이 늦게 와 A가 기본 그룹이 된다. */
async function editWhileDefaultMoves(server: Server, user: User) {
  await user.click(screen.getByTestId('code-group-edit-btn'));
  server.rivalGroup();
  await conflict(user);
  const late = server.hold(root);
  await reload(user);
  await late.arrived();
  await closeEditor(user);
  await user.click(screen.getByTestId('code-item-edit-RED'));
  type('nameKo', '내 이름');
  server.addFirstGroup();
  server.rival('RED', { nameEn: 'Theirs' });
  await late.release();
  await waitFor(() => expect(rows()).toEqual(['ALPHA']));
  expect(screen.getByTestId(`code-group-${A}`)).toHaveAttribute('aria-current', 'true');
}

/** 이전 버전은 버튼으로도 Enter로도 나가지 않는다. */
async function expectBlocked(server: Server, puts: number) {
  expect(field('submit')).toBeDisabled();
  fireEvent.keyDown(field('nameKo'), { key: 'Enter' });
  fireEvent.submit(field('nameKo').form!);
  await settle();
  expect(server.itemPuts()).toHaveLength(puts);
  expect(screen.getByTestId('stale-reload-btn')).toBeEnabled();
  expect(screen.queryByTestId('code-editor-latest')).not.toBeInTheDocument();
}

const body = (over: Partial<CodeItem>) => ({
  code: 'RED', nameKo: '이름 RED', nameEn: 'Name RED', sortOrder: 10, extraJson: null, active: true, ...over,
});
const redPath = `${itemsPath(B)}/id-RED`;

describe('#230 충돌한 항목은 편집을 시작한 그룹에서 다시 읽는다', () => {
  it.each(['버튼', 'Enter'])('기본 그룹이 A로 바뀌어도 B의 최신 버전으로 한 번만 저장한다 (%s)', async (by) => {
    const { server, user } = await start();
    await editWhileDefaultMoves(server, user);
    await conflict(user);
    const readsOfA = server.reads(itemsPath(A));
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    await settle();

    expect(field('nameEn')).toHaveValue('Theirs');
    expect(field('nameKo')).toHaveValue('내 이름');
    expect(server.reads(itemsPath(A))).toBe(readsOfA);
    expect(rows()).toEqual(['ALPHA']);
    expect(screen.getByTestId(`code-group-${A}`)).toHaveAttribute('aria-current', 'true');
    expect(server.itemPuts()).toHaveLength(1);

    if (by === '버튼') await user.click(field('submit'));
    else await user.type(field('nameKo'), '{Enter}');
    await waitFor(() => expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument());
    await screen.findByText(/항목 RED을\(를\) 수정했습니다/);
    expect(server.itemPuts()).toEqual([
      [redPath, '"0"', body({ nameKo: '내 이름' })],
      [redPath, '"1"', body({ nameKo: '내 이름', nameEn: 'Theirs' })],
    ]);
    expect(rows()).toEqual(['ALPHA']);
  });

  it('연속 충돌에서도 매번 B를 읽고, 기다리는 동안 친 값을 지킨다', async () => {
    const { server, user } = await start();
    await editWhileDefaultMoves(server, user);
    for (const round of [1, 2, 3]) {
      if (round > 1) server.rival('RED', { nameEn: `Theirs ${round}` });
      await conflict(user);
      const held = server.hold(itemsPath(B));
      await reload(user);
      await held.arrived();
      expect(field('submit')).toBeDisabled();
      type('nameKo', `이어 쓴 이름 ${round}`);
      field('nameKo').focus();
      field('nameKo').setSelectionRange(1, 3);
      await held.release();
      await screen.findByTestId('code-editor-latest');
      expect(field('nameKo')).toHaveFocus();
      expect([field('nameKo').selectionStart, field('nameKo').selectionEnd]).toEqual([1, 3]);
      expect(server.itemPuts()).toHaveLength(round);
    }
    await user.click(field('submit'));
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    expect(server.itemPuts().map(([path, version]) => [path, version])).toEqual(
      ['"0"', '"1"', '"2"', '"3"'].map((version) => [redPath, version]),
    );
    expect(server.itemPuts()[3][2]).toEqual(body({ nameKo: '이어 쓴 이름 3', nameEn: 'Theirs 3' }));
  });

  const only = (...found: CodeItem[]): Reply => () => jsonResponse({ items: found });
  it.each<[string, Reply]>([
    ['서버 실패', failure],
    ['대상 없음', only(item(B, 'BLUE', 20))],
    ['빈 목록', only()],
    ['다른 그룹', only({ ...item(A, 'RED'), version: 9 })],
    ['다른 행', only({ ...item(B, 'RED'), id: 'id-other', version: 9 })],
    ['충돌한 버전 그대로', only(item(B, 'RED'))],
  ])('최신 값을 확인하지 못하면 막아 두고 다시 읽게 한다: %s', async (_name, reply) => {
    const { server, user } = await start();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    type('nameKo', '내 이름');
    server.rival('RED', { nameEn: 'Theirs' });
    await conflict(user);
    for (let i = 0; i < 2; i++) {
      server.replyNext(itemsPath(B), reply);
      await reload(user);
      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
      expect(screen.getByTestId('code-editor-messages')).toHaveFocus();
      await expectBlocked(server, 1);
      expect(field('nameKo')).toHaveValue('내 이름');
      expect(field('nameEn')).toHaveValue('Name RED');
    }
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(field('submit'));
    await waitFor(() => expect(server.itemPuts()).toHaveLength(2));
    expect(server.itemPuts()[1]).toEqual([redPath, '"1"', body({ nameKo: '내 이름', nameEn: 'Theirs' })]);
  });

  it('이미 읽은 버전보다 낮은 응답으로 되돌아가지 않는다', async () => {
    const { server, user } = await start();
    server.rival('RED', { nameEn: 'v1' });
    await user.click(screen.getByTestId('code-item-edit-RED'));
    await conflict(user);
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    server.rival('RED', { nameEn: 'v2' });
    await conflict(user);
    server.replyNext(itemsPath(B), only(item(B, 'RED')));
    await reload(user);
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    await expectBlocked(server, 2);
    expect(field('nameEn')).toHaveValue('v1');
  });

  it('다시 읽다가 권한을 잃으면 화면을 닫는다', async () => {
    const { server, user } = await start();
    await editWhileDefaultMoves(server, user);
    await conflict(user);
    server.replyNext(itemsPath(B), () => apiErrorResponse(403, 'FORBIDDEN'));
    await reload(user);
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
    expect(server.itemPuts()).toHaveLength(1);
  });

  it.each<[string, string, Reply]>([
    ['같은 항목', 'RED', asIs],
    ['같은 항목', 'RED', failure],
    ['다른 항목', 'BLUE', asIs],
    ['다른 항목', 'BLUE', failure],
  ])('닫은 창의 늦은 응답은 다시 연 창을 바꾸지 않는다: %s %s', async (_name, code, reply) => {
    const { server, user } = await start();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    server.rival('RED', { nameEn: 'v1' });
    await conflict(user);
    const old = server.hold(itemsPath(B));
    await reload(user);
    await old.arrived();
    await closeEditor(user);
    await settle();

    await user.click(screen.getByTestId(`code-item-edit-${code}`));
    const opened = field('nameEn').value;
    type('nameKo', '새 창 이름');
    server.rival(code, { nameEn: 'newest' });
    await conflict(user);
    const current = server.hold(itemsPath(B));
    await reload(user);
    await current.arrived();
    field('nameKo').focus();
    field('nameKo').setSelectionRange(1, 3);
    await old.release(reply);
    expect(field('nameKo')).toHaveFocus();
    expect([field('nameKo').selectionStart, field('nameKo').selectionEnd]).toEqual([1, 3]);
    expect(field('nameEn')).toHaveValue(opened);
    expect(screen.queryByText('늦은 실패')).not.toBeInTheDocument();
    await expectBlocked(server, 2);

    await current.release();
    expect(await screen.findByTestId('code-editor-latest')).toBeInTheDocument();
    expect(field('nameEn')).toHaveValue('newest');
    await user.click(field('submit'));
    await waitFor(() => expect(server.itemPuts()).toHaveLength(3));
    expect(server.itemPuts()[2].slice(0, 2)).toEqual([`${itemsPath(B)}/id-${code}`, code === 'RED' ? '"2"' : '"1"']);
  });

  it.each<[string, Reply]>([['성공', asIs], ['실패', failure]])('재조회가 겹치면 마지막 응답만 쓴다: 앞선 요청의 늦은 %s', async (_name, reply) => {
    const { server, user } = await start();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    server.rival('RED', { nameEn: 'v1' });
    await conflict(user);
    const first = server.hold(itemsPath(B));
    await reload(user);
    await first.arrived();
    const second = server.hold(itemsPath(B));
    await reload(user);
    await second.arrived();
    await first.release(reply);
    await expectBlocked(server, 1);
    expect(screen.queryByText('늦은 실패')).not.toBeInTheDocument();
    server.rival('RED', { nameEn: 'v2' });
    await second.release();
    await screen.findByTestId('code-editor-latest');
    expect(field('nameEn')).toHaveValue('v2');
    await user.click(field('submit'));
    await waitFor(() => expect(server.itemPuts()).toHaveLength(2));
    expect(server.itemPuts()[1][1]).toBe('"2"');
  });

  it('B에서 A를 거쳐 B로 돌아와도 이전 방문의 응답을 쓰지 않는다', async () => {
    const { server, user } = await start();
    await editWhileDefaultMoves(server, user);
    await conflict(user);
    const old = server.hold(itemsPath(B));
    await reload(user);
    await old.arrived();
    await closeEditor(user);
    expect(rows()).toEqual(['ALPHA']);
    await user.click(screen.getByTestId(`code-group-${B}`));
    await user.click(await screen.findByTestId('code-item-edit-RED'));
    expect(field('nameEn')).toHaveValue('Theirs');
    type('nameKo', '다시 연 이름');
    server.rival('RED', { nameEn: 'v2' });
    await conflict(user);
    await old.release();
    await expectBlocked(server, 2);
    expect(field('nameEn')).toHaveValue('Theirs');
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    await user.click(field('submit'));
    await waitFor(() => expect(server.itemPuts()).toHaveLength(3));
    expect(server.itemPuts()[2]).toEqual([redPath, '"2"', body({ nameKo: '다시 연 이름', nameEn: 'v2' })]);
  });

  it('보고 있는 그룹의 항목이면 뒤의 목록도 최신이라, 닫고 다시 열면 그 버전으로 저장한다', async () => {
    const { server, user } = await start();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    server.rival('RED', { nameEn: 'Theirs' });
    await conflict(user);
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    await waitFor(() => expect(screen.getByTestId('code-item-row-RED')).toHaveTextContent('Theirs'));
    await closeEditor(user);
    await user.click(screen.getByTestId('code-item-edit-RED'));
    await user.click(field('submit'));
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    expect(server.itemPuts().map((put) => put[1])).toEqual(['"0"', '"1"']);
  });

  it('다시 읽는 중에 창을 닫아도 보고 있던 목록은 최신이 된다', async () => {
    const { server, user } = await start();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    server.rival('RED', { nameEn: 'Theirs' });
    await conflict(user);
    const held = server.hold(itemsPath(B));
    await reload(user);
    await held.arrived();
    await closeEditor(user);
    await held.release();
    await waitFor(() => expect(screen.getByTestId('code-item-row-RED')).toHaveTextContent('Theirs'));
    await user.click(screen.getByTestId('code-item-edit-RED'));
    await user.click(field('submit'));
    await waitFor(() => expect(server.itemPuts().map((put) => put[1])).toEqual(['"0"', '"1"']));
  });

  it.each<[string, Reply]>([
    ['충돌한 버전 그대로', () => jsonResponse({ items: [group(B)] })],
    ['대상 없음', () => jsonResponse({ items: [group(A)] })],
    ['서버 실패', failure],
  ])('그룹 수정도 최신을 확인하지 못하면 막아 두고 다시 읽게 한다: %s', async (_name, reply) => {
    const { server, user } = await start();
    const puts = () => server.calls.filter((c) => c.method === 'PUT').map((c) => c.ifMatch);
    await user.click(screen.getByTestId('code-group-edit-btn'));
    type('nameKo', '내 그룹');
    server.rivalGroup({ nameEn: 'Theirs' });
    await conflict(user);
    server.replyNext(root, reply);
    await reload(user);
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(1));
    await expectBlocked(server, 0);
    expect(puts()).toEqual(['"0"']);
    expect(field('nameKo')).toHaveValue('내 그룹');
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    expect(field('nameEn')).toHaveValue('Theirs');
    await user.click(field('submit'));
    await waitFor(() => expect(puts()).toEqual(['"0"', '"1"']));
  });
});
