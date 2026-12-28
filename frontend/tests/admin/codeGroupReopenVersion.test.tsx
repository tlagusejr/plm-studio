import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CodeGroup, CodeItem } from '../../src/api/codes';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const users = ['admin', 'admin2'].map((login) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'ADMIN' as const }));
const root = '/admin/code-groups';
const group = (code: string): CodeGroup => ({
  code, nameKo: `이름 ${code}`, nameEn: `Name ${code}`, description: null, systemLocked: false, active: true, version: 0,
});
const red: CodeItem = {
  id: 'id-RED', groupCode: 'COLOR', code: 'RED', nameKo: '이름 RED', nameEn: 'Name RED', sortOrder: 10, extraJson: null, active: true, version: 0,
};

type Reply = (current: () => Response) => Response;
const asIs: Reply = (current) => current();
const failure: Reply = () => apiErrorResponse(500, 'INTERNAL_ERROR', '늦은 실패');
const list = (...items: unknown[]): Reply => () => jsonResponse({ items });

/** 버전을 검사하는 합성 서버. 붙잡은 그룹 조회는 취소를 무시하고 release할 때 답한다. */
class Server {
  groups = [group('COLOR'), group('SIZE')];
  item = red;
  calls: MockRequest[] = [];
  /** 다음 저장 한 번의 응답. */
  nextPut: (() => Response) | null = null;
  private next: Array<(current: () => Response) => Response | Promise<Response>> = [];

  install() {
    stubFetch((req) => {
      if (!req.apiPath.startsWith(root)) return undefined;
      this.calls.push(req);
      const current = () => this.respond(req);
      if (req.method === 'PUT' && this.nextPut) {
        const reply = this.nextPut;
        this.nextPut = null;
        return reply();
      }
      const reply = req.method === 'GET' && req.apiPath === root ? this.next.shift() : undefined;
      return reply ? reply(current) : current();
    }, { users });
  }
  /** 다음 그룹 조회 한 번의 응답. */
  replyNext(reply: Reply) {
    this.next.push(reply);
  }
  /** 다음 그룹 조회를 붙잡는다. */
  hold() {
    let finish: ((reply: Reply) => void) | undefined;
    this.next.push((current) => new Promise<Response>((resolve) => (finish = (reply) => resolve(reply(current)))));
    return {
      arrived: () => waitFor(() => expect(finish).toBeDefined()),
      release: async (reply: Reply = asIs) => {
        finish!(reply);
        await settle();
      },
    };
  }
  /** 다른 관리자의 저장. */
  rival(code: string, over: Partial<CodeGroup>) {
    this.groups = this.groups.map((g) => (g.code === code ? { ...g, ...over, version: g.version + 1 } : g));
  }
  puts = () => this.calls.filter((c) => c.method === 'PUT').map((c) => [c.apiPath, c.ifMatch, c.body]);
  versions = () => this.puts().map(([path, version]) => [path, version]);
  reads = () => this.calls.filter((c) => c.method === 'GET' && c.apiPath === root).length;

  private respond({ apiPath, method, ifMatch, body }: MockRequest): Response {
    const [, , , code, section] = apiPath.split('/');
    if (!code) return jsonResponse({ items: this.groups });
    if (section && method === 'GET') return jsonResponse({ items: code === 'COLOR' ? [this.item] : [] });
    const version = section ? this.item.version : this.groups.find((g) => g.code === code)!.version;
    if (ifMatch !== `"${version}"`) return apiErrorResponse(409, 'STALE_VERSION');
    if (section) {
      this.item = { ...this.item, ...body, version: version + 1 };
      return jsonResponse(this.item);
    }
    this.rival(code, body);
    return jsonResponse(this.groups.find((g) => g.code === code));
  }
}

type User = ReturnType<typeof userEvent.setup>;
const field = (name: string) => screen.getByTestId(`code-editor-${name}`) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const body = (code: string, over: Partial<CodeGroup> = {}) => ({
  code, nameKo: `이름 ${code}`, nameEn: `Name ${code}`, description: null, active: true, ...over,
});
const path = (code: string) => `${root}/${code}`;

async function start() {
  const server = new Server();
  server.install();
  renderApp('/admin/codes', 'admin');
  await screen.findByTestId('code-item-edit-RED');
  return { server, user: userEvent.setup() };
}
async function open(user: User, code = 'COLOR') {
  await user.click(screen.getByTestId(`code-group-${code}`));
  await user.click(screen.getByTestId('code-group-edit-btn'));
  expect(field('code')).toHaveValue(code);
}
async function close(user: User, by = '닫기') {
  if (by === 'Escape') await user.keyboard('{Escape}');
  else await user.click(screen.getByRole('button', { name: '닫기' }));
  expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument();
}
const submitBy = async (user: User, by = '버튼') => {
  if (by === '버튼') await user.click(field('submit'));
  else await user.type(field('nameEn'), '{Enter}');
};
const reload = async (user: User) => user.click(await screen.findByTestId('stale-reload-btn'));

/** 다른 관리자가 먼저 저장한 그룹을 열린 창에서 저장해 409를 받는다. */
async function conflict(server: Server, user: User, code = 'COLOR', nameEn = 'Theirs') {
  server.rival(code, { nameEn });
  const before = server.puts().length;
  await submitBy(user);
  await screen.findByTestId('stale-version-banner');
  expect(server.puts()).toHaveLength(before + 1);
}
/** 충돌한 창에서 부른 최신 조회를 붙잡은 채 닫는다. */
async function closeWhileReading(server: Server, user: User, by?: string) {
  await open(user);
  type('nameKo', '버린 초안');
  await conflict(server, user);
  const late = server.hold();
  await reload(user);
  await late.arrived();
  await close(user, by);
  return late;
}
/** 직접 저장해도 요청이 나가지 않고, 최신 상태를 읽을 단추가 남는다. */
async function expectNotSent(server: Server, user: User, by: string, puts: number) {
  await submitBy(user, by);
  await settle();
  expect(server.puts()).toHaveLength(puts);
  expect(field('submit')).toBeDisabled();
  fireEvent.keyDown(field('nameKo'), { key: 'Enter' });
  fireEvent.submit(field('nameKo').form!);
  await settle();
  expect(server.puts()).toHaveLength(puts);
  expect(screen.getByTestId('stale-reload-btn')).toBeEnabled();
  expect(screen.queryByTestId('code-editor-latest')).not.toBeInTheDocument();
}
/** 직접 한 번 읽고 직접 한 번 저장한다. 읽기만으로는 저장하지 않는다. */
async function readAndSave(server: Server, user: User, by: string, expected: unknown[]) {
  const [puts, reads] = [server.puts().length, server.reads()];
  await reload(user);
  await screen.findByTestId('code-editor-latest');
  await settle();
  expect(server.reads()).toBe(reads + 1);
  expect(server.puts()).toHaveLength(puts);
  expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  await submitBy(user, by);
  await waitFor(() => expect(server.puts()).toHaveLength(puts + 1));
  await settle();
  expect(server.puts()).toHaveLength(puts + 1);
  expect(server.puts()[puts]).toEqual(expected);
}
const select = (name: string) => {
  field(name).focus();
  field(name).setSelectionRange(1, 3);
};
const expectSelected = (name: string) => {
  expect(field(name)).toHaveFocus();
  expect([field(name).selectionStart, field(name).selectionEnd]).toEqual([1, 3]);
};

const outcomes: Array<[string, Reply]> = [['성공', asIs], ['실패', failure]];

describe('#236 낡은 것으로 확인된 그룹 버전은 보내지 않는다', () => {
  it.each(
    ['닫기', 'Escape'].flatMap((closeBy) =>
      ['버튼', 'Enter'].flatMap((by) => outcomes.map(([name, reply]) => [closeBy, by, name, reply] as const)),
    ),
  )('읽는 중 %s로 닫고 다시 열어 %s로 저장한다: 늦은 %s', async (closeBy, by, _name, reply) => {
    const { server, user } = await start();
    const late = await closeWhileReading(server, user, closeBy);
    await open(user);
    expect(field('nameKo')).toHaveValue('이름 COLOR');
    type('nameKo', '다시 쓴 이름');
    await expectNotSent(server, user, by, 1);

    select('nameKo');
    await late.release(reply);
    expectSelected('nameKo');
    expect(field('nameKo')).toHaveValue('다시 쓴 이름');
    expect(field('nameEn')).toHaveValue('Name COLOR');
    expect(screen.getByTestId('code-editor-modal')).not.toHaveTextContent('늦은 실패');
    await expectNotSent(server, user, by, 1);

    await readAndSave(server, user, by, [path('COLOR'), '"1"', body('COLOR', { nameKo: '다시 쓴 이름', nameEn: 'Theirs' })]);
  });

  it.each(['버튼', 'Enter'])('읽지 않고 닫은 뒤 다시 열어도 %s로 보내지 않는다', async (by) => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    await close(user);
    await open(user);
    await expectNotSent(server, user, by, 1);
    await readAndSave(server, user, by, [path('COLOR'), '"1"', body('COLOR', { nameEn: 'Theirs' })]);
  });

  it.each(['버튼', 'Enter'])('읽기에 실패한 뒤 다시 열어도 %s로 보내지 않고, 확인하지 못한 응답으로 풀지 않는다', async (by) => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    server.replyNext(failure);
    await reload(user);
    await waitFor(() => expect(screen.getByTestId('code-editor-messages')).toHaveTextContent('늦은 실패'));
    await close(user);
    await open(user);
    expect(screen.getByTestId('code-editor-modal')).not.toHaveTextContent('늦은 실패');
    type('nameKo', '다시 쓴 이름');
    await expectNotSent(server, user, by, 1);

    const unconfirmed = '최신 상태를 확인하지 못했습니다.';
    const replies: Array<[Reply, string]> = [
      [failure, '늦은 실패'],
      [list(group('COLOR'), group('SIZE')), unconfirmed],
      [list({ ...group('SIZE'), version: 9 }), unconfirmed],
      [list(), unconfirmed],
      [list({ ...group('COLOR'), nameEn: 'Broken', version: 1.5 }), unconfirmed],
      [list({ ...group('COLOR'), nameEn: 'Broken', version: undefined }), unconfirmed],
    ];
    for (const [reply, message] of replies) {
      server.replyNext(reply);
      await reload(user);
      await waitFor(() => expect(screen.getByTestId('code-editor-messages')).toHaveTextContent(message));
      await expectNotSent(server, user, by, 1);
      expect(field('nameKo')).toHaveValue('다시 쓴 이름');
      expect(field('nameEn')).toHaveValue('Name COLOR');
    }
    await readAndSave(server, user, by, [path('COLOR'), '"1"', body('COLOR', { nameKo: '다시 쓴 이름', nameEn: 'Theirs' })]);
  });

  it.each(outcomes)('다시 연 창에서 읽는 동안 이전 창의 늦은 %s는 쓰지 않고 이어 쓴 값을 지킨다', async (_name, reply) => {
    const { server, user } = await start();
    const old = await closeWhileReading(server, user);
    await open(user);
    await expectNotSent(server, user, '버튼', 1);
    const current = server.hold();
    await reload(user);
    await current.arrived();
    type('nameKo', '읽는 동안 쓴 이름');
    select('nameKo');
    await old.release(reply);
    expect(screen.getByTestId('code-editor-messages')).toHaveTextContent('최신 상태를 불러오는 중입니다');
    expect(screen.getByTestId('code-editor-modal')).not.toHaveTextContent('늦은 실패');
    expect(field('nameEn')).toHaveValue('Name COLOR');
    expect(field('submit')).toBeDisabled();
    expectSelected('nameKo');

    server.rival('COLOR', { nameEn: 'Newest' });
    await current.release();
    expect(await screen.findByTestId('code-editor-latest')).toBeInTheDocument();
    expectSelected('nameKo');
    expect(field('nameEn')).toHaveValue('Newest');
    expect(server.puts()).toHaveLength(1);
    await submitBy(user);
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('COLOR'), '"2"', body('COLOR', { nameKo: '읽는 동안 쓴 이름', nameEn: 'Newest' })]]);
  });

  it.each(['버튼', 'Enter'])('다시 충돌한 버전도 다시 연 창에서 %s로 보내지 않는다', async (by) => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    const rejected = server.groups;
    await conflict(server, user, 'COLOR', 'Newest');
    await close(user);
    await open(user);
    expect(field('nameEn')).toHaveValue('Theirs');
    await expectNotSent(server, user, by, 2);
    server.replyNext(list(...rejected));
    await reload(user);
    await waitFor(() => expect(screen.getByTestId('code-editor-messages')).toHaveTextContent('최신 상태를 확인하지 못했습니다.'));
    await expectNotSent(server, user, by, 2);
    await readAndSave(server, user, by, [path('COLOR'), '"2"', body('COLOR', { nameEn: 'Newest' })]);
  });

  it('여러 그룹의 충돌을 각각 기억하고, 읽은 뒤에는 각자의 버전으로 저장한다', async () => {
    const { server, user } = await start();
    for (const code of ['COLOR', 'SIZE']) {
      await open(user, code);
      await conflict(server, user, code, `Theirs ${code}`);
      await close(user);
    }
    for (const code of ['SIZE', 'COLOR']) {
      await open(user, code);
      await expectNotSent(server, user, '버튼', 2);
      if (code === 'SIZE') await close(user);
    }
    await readAndSave(server, user, '버튼', [path('COLOR'), '"1"', body('COLOR', { nameEn: 'Theirs COLOR' })]);
    await open(user, 'SIZE');
    expect(field('nameEn')).toHaveValue('Theirs SIZE');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await submitBy(user);
    await waitFor(() => expect(server.puts()).toHaveLength(4));
    expect(server.puts()[3]).toEqual([path('SIZE'), '"1"', body('SIZE', { nameEn: 'Theirs SIZE' })]);
  });

  it.each(['버튼', 'Enter'])('늦은 목록이 편집 중인 다른 그룹의 새 버전을 보이면 창은 그대로 두고 %s로 보내지 않는다', async (by) => {
    const { server, user } = await start();
    const late = await closeWhileReading(server, user);
    await open(user, 'SIZE');
    type('nameKo', '크기 초안');
    server.rival('SIZE', { nameEn: 'Theirs SIZE' });
    select('nameKo');
    await late.release();
    expectSelected('nameKo');
    expect(within(screen.getByTestId('code-editor-modal')).queryByRole('alert')).not.toBeInTheDocument();
    expect(field('submit')).toBeEnabled();
    expect(field('nameEn')).toHaveValue('Name SIZE');

    await expectNotSent(server, user, by, 1);
    expect(field('nameKo')).toHaveValue('크기 초안');
    await readAndSave(server, user, by, [path('SIZE'), '"1"', body('SIZE', { nameKo: '크기 초안', nameEn: 'Theirs SIZE' })]);
  });

  it('목록의 활성 전환도 거절된 버전을 다시 보내지 않고, 다시 읽은 버전으로 한 번 보낸다', async () => {
    const { server, user } = await start();
    await closeWhileReading(server, user);
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    await settle();
    expect(server.puts()).toHaveLength(1);
    await reload(user);
    await waitFor(() => expect(screen.getByTestId('code-group-detail')).toHaveTextContent('Theirs'));
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(server.puts()).toHaveLength(1);
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('COLOR'), '"1"', body('COLOR', { nameEn: 'Theirs', active: false })]]);
  });

  it('다시 연 창에서 읽다가 권한을 잃으면 보내지 않고 화면을 닫는다', async () => {
    const { server, user } = await start();
    await closeWhileReading(server, user);
    await open(user);
    await expectNotSent(server, user, '버튼', 1);
    server.replyNext(() => apiErrorResponse(403, 'FORBIDDEN'));
    await reload(user);
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
    expect(server.puts()).toHaveLength(1);
  });
});

describe('#236 그룹 편집의 기존 동작을 지킨다', () => {
  it.each(['버튼', 'Enter'])('다시 열기 전에 목록이 최신이 되면 더 읽지 않고 %s로 한 번 저장한다', async (by) => {
    const { server, user } = await start();
    const late = await closeWhileReading(server, user);
    await late.release();
    expect(screen.getByTestId('code-group-detail')).toHaveTextContent('Theirs');
    const reads = server.reads();
    await open(user);
    expect(field('nameEn')).toHaveValue('Theirs');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(server.reads()).toBe(reads);
    await submitBy(user, by);
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('COLOR'), '"1"', body('COLOR', { nameEn: 'Theirs' })]]);
  });

  it('충돌하지 않은 다른 그룹과 같은 그룹의 항목은 바로 저장한다', async () => {
    const { server, user } = await start();
    await closeWhileReading(server, user);
    await user.click(screen.getByTestId('code-item-edit-RED'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await submitBy(user);
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    await open(user, 'SIZE');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    type('nameKo', '크기');
    await submitBy(user);
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    expect(server.versions()).toEqual([[path('COLOR'), '"0"'], [`${path('COLOR')}/items/id-RED`, '"0"'], [path('SIZE'), '"0"']]);
    expect(server.puts()[2][2]).toEqual(body('SIZE', { nameKo: '크기' }));
  });

  it.each([[409, 'DUPLICATE'], [500, 'INTERNAL_ERROR']])('버전 충돌이 아닌 거절(%i %s)은 다시 연 창을 막지 않는다', async (status, code) => {
    const { server, user } = await start();
    await open(user);
    server.nextPut = () => apiErrorResponse(status, code, '다른 거절');
    await submitBy(user);
    await screen.findByText('다른 거절');
    await close(user, 'Escape');
    await open(user);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await submitBy(user);
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    expect(server.versions()).toEqual([[path('COLOR'), '"0"'], [path('COLOR'), '"0"']]);
  });

  it('충돌한 그룹을 다시 연 창을 닫으면 초점이 그룹 수정 버튼으로 돌아간다', async () => {
    const { server, user } = await start();
    await closeWhileReading(server, user);
    await open(user);
    expect(screen.getByTestId('code-editor-modal').contains(document.activeElement)).toBe(true);
    await close(user, 'Escape');
    expect(screen.getByTestId('code-group-edit-btn')).toHaveFocus();
    expect(server.puts()).toHaveLength(1);
  });

  it('저장 결과를 보는 동안 목록이 새 버전으로 바뀌어도 초점을 옮기지 않는다', async () => {
    const { server, user } = await start();
    await open(user);
    type('nameKo', '저장한 이름');
    const late = server.hold();
    await submitBy(user, 'Enter');
    const back = within(await screen.findByTestId('code-save-result')).getByRole('button', { name: '목록으로 돌아가기' });
    await late.arrived();
    back.focus();
    await late.release();
    expect(back).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(server.puts()).toEqual([[path('COLOR'), '"0"', body('COLOR', { nameKo: '저장한 이름' })]]);
  });

  it('사용자를 바꾸면 이전 사용자의 그룹 거절을 이어받지 않는다', async () => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    await close(user);
    server.replyNext(list(group('COLOR'), group('SIZE')));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'admin2');
    await waitFor(() => expect(server.calls.some((c) => c.demoUser === 'admin2' && c.apiPath === root)).toBe(true));
    await screen.findByTestId('code-item-edit-RED');
    await settle();
    await open(user);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(field('submit')).toBeEnabled();
  });
});

/** 저장 성공 뒤 이어지는 자동 목록 조회를 늦추거나 실패시킨다. */
const stall = (server: Server, follow: string) => (follow === '지연' ? void server.hold() : server.replyNext(failure));
/** v0이 거절된 뒤 v1을 직접 읽고 이름을 바꿔 저장해 v2를 받는다. */
async function recoverAndSave(server: Server, user: User, by = '버튼') {
  await open(user);
  await conflict(server, user);
  await reload(user);
  await screen.findByTestId('code-editor-latest');
  const listed = server.groups;
  type('nameKo', '저장한 이름');
  return {
    /** 저장 전의 v1 목록. */
    listed,
    save: async () => {
      await submitBy(user, by);
      if (by === 'Enter') await user.click(await screen.findByRole('button', { name: '목록으로 돌아가기' }));
      await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
      expect(screen.queryByTestId('code-save-result')).not.toBeInTheDocument();
      await settle();
      expect(sent(server)).toEqual(['"0"', '"1"']);
    },
  };
}
const sent = (server: Server) => server.puts().map((put) => put[1]);

describe('#236 저장 응답으로 알게 된 것보다 낮은 그룹 버전은 보내지 않는다', () => {
  it.each(['지연', '실패'].flatMap((follow) => ['버튼', 'Enter'].map((by) => [follow, by] as const)))(
    '복구 저장 뒤 목록 조회 %s 중 다시 열어 %s로 저장하면 받은 값과 버전으로 한 번 보낸다',
    async (follow, by) => {
      const { server, user } = await start();
      const { save } = await recoverAndSave(server, user, by);
      stall(server, follow);
      await save();
      await open(user);
      type('description', '이어 쓴 설명');
      await submitBy(user, by);
      await waitFor(() => expect(server.puts()).toHaveLength(3));
      await settle();
      expect(sent(server)).toEqual(['"0"', '"1"', '"2"']);
      expect(server.puts()[2]).toEqual([
        path('COLOR'), '"2"', body('COLOR', { nameKo: '저장한 이름', nameEn: 'Theirs', description: '이어 쓴 설명' }),
      ]);
      expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    },
  );

  it.each(['최신', '이전', '버전 이상'])('다시 연 뒤 늦게 온 목록(%s)은 초안과 선택을 바꾸거나 이전 버전을 되살리지 않는다', async (arrives) => {
    const { server, user } = await start();
    const { listed, save } = await recoverAndSave(server, user);
    const late = server.hold();
    await save();
    await late.arrived();
    await open(user);
    type('nameEn', 'Draft');
    select('nameEn');
    const replies: Record<string, Reply> = {
      최신: asIs, 이전: list(...listed), '버전 이상': list({ ...group('COLOR'), nameKo: 'Broken', version: 9.5 }, group('SIZE')),
    };
    await late.release(replies[arrives]);
    expectSelected('nameEn');
    expect(field('nameEn')).toHaveValue('Draft');
    expect(server.puts()).toHaveLength(2);
    await user.click(field('submit'));
    await settle();
    expect(server.puts().slice(2)).toEqual([[path('COLOR'), '"2"', body('COLOR', { nameKo: '저장한 이름', nameEn: 'Draft' })]]);
  });

  it.each(['지연', '실패'])('복구 저장 뒤 목록 조회 %s 중 비활성화와 재활성화도 받은 버전으로 한 번씩 보낸다', async (follow) => {
    const { server, user } = await start();
    const { save } = await recoverAndSave(server, user);
    stall(server, follow);
    await save();
    for (const [active, version] of [[false, '"2"'], [true, '"3"']] as const) {
      stall(server, follow);
      const before = server.puts().length;
      await user.click(screen.getByTestId('code-group-toggle-btn'));
      await settle();
      expect(server.puts().slice(before)).toEqual([
        [path('COLOR'), version, body('COLOR', { nameKo: '저장한 이름', nameEn: 'Theirs', active })],
      ]);
      expect(screen.getByTestId('code-group-toggle-btn')).toHaveTextContent(active ? '그룹 비활성화' : '그룹 재활성화');
      expect(screen.getByTestId('code-group-toggle-btn')).toHaveFocus();
    }
  });

  it('충돌 없이 저장한 뒤 목록 조회가 실패해도 다시 열면 받은 버전으로 보낸다', async () => {
    const { server, user } = await start();
    await open(user);
    type('nameKo', '첫 저장');
    server.replyNext(failure);
    await submitBy(user);
    await settle();
    await open(user);
    await submitBy(user);
    await settle();
    expect(server.puts()).toEqual([
      [path('COLOR'), '"0"', body('COLOR', { nameKo: '첫 저장' })],
      [path('COLOR'), '"1"', body('COLOR', { nameKo: '첫 저장' })],
    ]);
  });

  it('다시 충돌한 뒤 복구해 저장해도 앞선 버전으로 돌아가지 않는다', async () => {
    const { server, user } = await start();
    await open(user);
    for (const nameEn of ['Theirs', 'Newest']) {
      await conflict(server, user, 'COLOR', nameEn);
      await reload(user);
      await screen.findByTestId('code-editor-latest');
    }
    type('nameKo', '저장한 이름');
    server.replyNext(failure);
    await submitBy(user);
    await settle();
    await open(user);
    await submitBy(user);
    await settle();
    expect(sent(server)).toEqual(['"0"', '"1"', '"2"', '"3"']);
    expect(server.puts()[3][2]).toEqual(body('COLOR', { nameKo: '저장한 이름', nameEn: 'Newest' }));
  });

  it('직접 읽은 응답이 이미 받은 버전보다 낮으면 충돌을 풀지 않고, 더 높은 버전을 읽은 뒤 한 번 보낸다', async () => {
    const { server, user } = await start();
    const { listed, save } = await recoverAndSave(server, user);
    server.replyNext(failure);
    await save();
    await open(user);
    type('description', '내 설명');
    await conflict(server, user, 'COLOR', 'Newest');
    expect(sent(server)).toEqual(['"0"', '"1"', '"2"']);
    server.replyNext(list(...listed));
    await reload(user);
    await waitFor(() => expect(screen.getByTestId('code-editor-messages')).toHaveTextContent('최신 상태를 확인하지 못했습니다.'));
    await expectNotSent(server, user, '버튼', 3);
    await close(user);
    expect(screen.getByTestId('code-group-detail')).toHaveTextContent('저장한 이름');
    await open(user);
    type('description', '내 설명');
    await expectNotSent(server, user, '버튼', 3);
    await readAndSave(server, user, '버튼', [
      path('COLOR'), '"3"', body('COLOR', { nameKo: '저장한 이름', nameEn: 'Newest', description: '내 설명' }),
    ]);
  });
});

describe('#236 막힌 그룹의 안내를 다른 그룹이나 서버 응답과 섞지 않는다', () => {
  it.each([[500, 'INTERNAL_ERROR'], [409, 'STALE_VERSION']])('다른 그룹의 전환 실패(%i %s)가 막힌 그룹의 안내를 가리지 않는다', async (status, code) => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    await close(user);
    await user.click(screen.getByTestId('code-group-SIZE'));
    server.nextPut = () => apiErrorResponse(status, code, '크기 실패', [], 'trace-size');
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    await screen.findByText(/크기 실패/);
    await user.click(screen.getByTestId('code-group-COLOR'));
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    await settle();
    expect(server.puts()).toHaveLength(2);
    const page = screen.getByTestId('admin-codes-page');
    expect(page).not.toHaveTextContent('크기 실패');
    expect(page).not.toHaveTextContent('trace-size');
    expect(screen.getByTestId('stale-version-banner')).toHaveTextContent('trace-test');
    await reload(user);
    await waitFor(() => expect(screen.getByTestId('code-group-detail')).toHaveTextContent('Theirs'));
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    await settle();
    expect(server.puts().slice(2)).toEqual([[path('COLOR'), '"1"', body('COLOR', { nameEn: 'Theirs', active: false })]]);
  });

  it.each(['버튼', 'Enter'])('보내기 전에 막은 저장(%s)은 서버의 409나 제출한 값으로 알리지 않는다', async (by) => {
    const { server, user } = await start();
    const late = await closeWhileReading(server, user);
    await open(user, 'SIZE');
    type('nameKo', '크기 초안');
    server.rival('SIZE', { nameEn: 'Theirs SIZE' });
    await late.release();
    await expectNotSent(server, user, by, 1);
    const messages = screen.getByTestId('code-editor-messages');
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(within(messages).getByRole('alert')).toHaveTextContent('저장 요청은 보내지 않았습니다.');
    expect(messages).not.toHaveTextContent('409');
    expect(messages).not.toHaveTextContent('제출한 이름');
    expect(messages).toHaveFocus();
    if (by === 'Enter') {
      expect(messages).toHaveTextContent('저장하려던 이름입니다. 읽기 전용입니다.');
      expect(within(messages).getByLabelText('한국어 이름')).toHaveValue('크기 초안');
      expect(within(messages).getByLabelText('한국어 이름')).toHaveAttribute('readonly');
    }
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    expect(server.puts()).toHaveLength(1);

    // 실제로 보낸 뒤 받은 409는 종전대로 알린다.
    await conflict(server, user, 'SIZE', 'Newest SIZE');
    expect(messages).toHaveTextContent('409 STALE_VERSION');
    expect(messages).not.toHaveTextContent('보내지 않았습니다');
    await readAndSave(server, user, by, [path('SIZE'), '"2"', body('SIZE', { nameKo: '크기 초안', nameEn: 'Newest SIZE' })]);
  });
});

describe('#236 저장 응답을 기억해도 정상 저장을 막지 않는다', () => {
  it('바뀐 값이 없어 서버가 같은 버전으로 답하면 그 버전으로 다시 저장할 수 있다', async () => {
    const { server, user } = await start();
    await open(user);
    await conflict(server, user);
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    server.nextPut = () => jsonResponse(server.groups[0]);
    server.replyNext(failure);
    await submitBy(user);
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    await settle();
    await open(user);
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    type('nameKo', '바꾼 이름');
    await submitBy(user);
    await settle();
    expect(sent(server)).toEqual(['"0"', '"1"', '"1"']);
    expect(server.groups[0]).toMatchObject({ nameKo: '바꾼 이름', nameEn: 'Theirs', version: 2 });
  });

  it('다른 그룹과 같은 그룹의 항목은 각자의 버전으로 저장한다', async () => {
    const { server, user } = await start();
    const { save } = await recoverAndSave(server, user);
    server.replyNext(failure);
    await save();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    await submitBy(user);
    await settle();
    await open(user, 'SIZE');
    await submitBy(user);
    await settle();
    expect(server.versions().slice(2)).toEqual([[`${path('COLOR')}/items/id-RED`, '"0"'], [path('SIZE'), '"0"']]);
  });
});

describe('#236 막힌 채 다시 연 그룹에서 직접 읽을 때의 선택', () => {
  async function reopen(before: Partial<CodeGroup>, after: Partial<CodeGroup>) {
    const server = new Server();
    Object.assign(server.groups[0], before);
    server.install();
    renderApp('/admin/codes', 'admin');
    await screen.findByTestId('code-item-edit-RED');
    const user = userEvent.setup();
    await open(user);
    type('nameKo', '버린 초안');
    server.rival('COLOR', after);
    await submitBy(user);
    await screen.findByTestId('stale-version-banner');
    const old = server.hold();
    await reload(user);
    await old.arrived();
    await close(user, 'Escape');
    await open(user);
    expect(field('submit')).toBeDisabled();
    expect(sent(server)).toEqual(['"0"']);
    return { server, user, old };
  }

  type Range = [number, number, 'forward' | 'backward' | 'none'];
  const cases: Array<[string, string, Range, Range, string]> = [
    ['정방향', 'WXYZ', [1, 3, 'forward'], [1, 3, 'forward'], 'W7Z'],
    ['역방향', 'WXYZ', [1, 3, 'backward'], [1, 3, 'backward'], 'W7Z'],
    ['커서', 'WXYZ', [2, 2, 'none'], [2, 2, 'none'], 'WX7YZ'],
    ['길어진 값', 'WXYZUV', [1, 3, 'forward'], [1, 3, 'forward'], 'W7ZUV'],
    ['전체 선택', 'WXYZUV', [0, 4, 'backward'], [0, 6, 'backward'], '7'],
    ['짧아진 값', 'WX', [1, 3, 'backward'], [1, 2, 'backward'], 'W7'],
    ['끝을 넘은 커서', 'WX', [3, 3, 'none'], [2, 2, 'none'], 'WX7'],
  ];
  it.each(cases)('%s에서 마지막 선택으로 치환하고 최신 버전으로 한 번만 저장한다', async (label, nameEn, before, after, typed) => {
    const { server, user, old } = await reopen({ nameEn: 'ABCD' }, { nameEn });
    const current = server.hold();
    await reload(user);
    await current.arrived();
    const input = field('nameEn');
    input.focus();
    input.setSelectionRange(0, 1);
    await old.release(label === '역방향' ? failure : asIs);
    expect(input).toHaveValue('ABCD');
    expect(field('submit')).toBeDisabled();
    input.setSelectionRange(...before);
    await current.release();
    await screen.findByTestId('code-editor-latest');
    expect(field('nameEn')).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue(nameEn);
    const range = [input.selectionStart, input.selectionEnd, input.selectionDirection];
    await user.keyboard('7');
    expect({ range, value: input.value }).toEqual({ range: after, value: typed });
    expect(sent(server)).toEqual(['"0"']);

    const automatic = server.hold();
    if (label === '역방향') {
      await user.keyboard('{Enter}');
      await user.click(await screen.findByRole('button', { name: '목록으로 돌아가기' }));
    } else await submitBy(user);
    await automatic.arrived();
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('COLOR'), '"1"', body('COLOR', { nameEn: typed })]]);
    await open(user);
    expect(field('nameEn')).toHaveValue(typed);
    await automatic.release(list({ ...group('COLOR'), nameEn, version: 1 }, group('SIZE')));
    expect(field('nameEn')).toHaveValue(typed);
    expect(sent(server)).toEqual(['"0"', '"1"']);
  });

  it.each([
    ['nameKo', 'ABCD', 'WXYZ', 1, 3, 'W7Z'],
    ['description', '', 'WX', 0, 0, '7WX'],
    ['description', 'ABCD', '', 1, 3, '7'],
  ] as const)('%s의 %s에서 조회 실패 후 재시도 중 옮긴 칸에 이어 입력한다', async (name, before, after, start, end, typed) => {
    const { server, user, old } = await reopen({ [name]: before || null }, { [name]: after || null });
    const failed = server.hold();
    await reload(user);
    await failed.arrived();
    select('nameEn');
    await failed.release(failure);
    expectSelected('nameEn');
    await expectNotSent(server, user, 'Enter', 1);
    const retry = server.hold();
    await reload(user);
    await retry.arrived();
    select('nameEn');
    const input = field(name);
    input.focus();
    input.setSelectionRange(start, end);
    await retry.release();
    await screen.findByTestId('code-editor-latest');
    await old.release(failure);
    expect(input).toHaveFocus();
    expect(input).toHaveValue(after);
    await user.keyboard('7');
    expect(input).toHaveValue(typed);
    expect(sent(server)).toEqual(['"0"']);
  });

  it('닫기로 옮긴 초점을 되돌리지 않는다', async () => {
    const { server, user, old } = await reopen({ nameEn: 'ABCD' }, { nameEn: 'WXYZ' });
    const current = server.hold();
    await reload(user);
    await current.arrived();
    select('nameEn');
    const button = screen.getByRole('button', { name: '닫기' });
    button.focus();
    await current.release();
    await old.release();
    expect(field('nameEn')).toHaveValue('WXYZ');
    expect(button).toHaveFocus();
    expect(sent(server)).toEqual(['"0"']);
  });
});

describe('#236 정상 재개방 후 충돌', () => {
  it.each([
    ['늦은 목록', '역방향', 'W7Z'],
    ['늦은 목록', '커서', 'WX7YZ'],
    ['서버 409', '역방향', 'W7Z'],
    ['서버 409', '커서', 'WX7YZ'],
  ])('%s 뒤 직접 읽을 때 %s 위치에 입력하고 v3으로 한 번만 저장한다', async (cause, selection, typed) => {
    const { server, user } = await start();
    await open(user);
    type('nameKo', '내 수정');
    await conflict(server, user, 'COLOR', 'EFGH');
    await reload(user);
    await screen.findByTestId('code-editor-latest');
    type('nameEn', 'ABCD');
    const automatic = server.hold();
    await submitBy(user);
    await automatic.arrived();
    await settle();
    expect(sent(server)).toEqual(['"0"', '"1"']);
    await open(user);
    expect(field('submit')).toBeEnabled();
    expect(field('nameEn')).toHaveValue('ABCD');

    // 목록이 먼저 v3을 알면 전송 전에 막고, v2만 알면 서버가 한 번 거절한다.
    const local = cause === '늦은 목록';
    if (!local) await automatic.release();
    server.rival('COLOR', { nameEn: 'WXYZ' });
    if (local) {
      await automatic.release();
      expect(screen.getByTestId('code-group-detail')).toHaveTextContent('WXYZ');
    }
    expect(field('nameEn')).toHaveValue('ABCD');
    await submitBy(user);
    await screen.findByTestId('stale-reload-btn');
    const messages = screen.getByTestId('code-editor-messages');
    expect(messages).toHaveTextContent(local ? '저장 요청은 보내지 않았습니다.' : '409 STALE_VERSION');
    const versions = local ? ['"0"', '"1"'] : ['"0"', '"1"', '"2"'];
    expect(sent(server)).toEqual(versions);
    await expectNotSent(server, user, 'Enter', versions.length);

    const direct = server.hold();
    await reload(user);
    await direct.arrived();
    const input = field('nameEn');
    input.focus();
    const range: [number, number, 'backward' | 'none'] = selection === '역방향' ? [1, 3, 'backward'] : [2, 2, 'none'];
    input.setSelectionRange(...range);
    await direct.release();
    await screen.findByTestId('code-editor-latest');
    expect(field('nameEn')).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('WXYZ');
    const restored = [input.selectionStart, input.selectionEnd, input.selectionDirection];
    await user.keyboard('7');
    expect({ range: restored, value: input.value }).toEqual({ range, value: typed });
    expect(sent(server)).toEqual(versions);

    if (local) await submitBy(user);
    else await user.keyboard('{Enter}');
    await settle();
    expect(server.puts().slice(versions.length)).toEqual([
      [path('COLOR'), '"3"', body('COLOR', { nameKo: '내 수정', nameEn: typed })],
    ]);
  });
});
