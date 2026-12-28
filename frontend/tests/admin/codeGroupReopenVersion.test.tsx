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
