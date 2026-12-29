import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { previewNumber, type NumberingRule, type NumberingRuleInput, type NumberingRuleList } from '../../src/api/numbering';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const users = ['admin', 'admin2'].map((login) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'ADMIN' as const }));
const root = '/admin/numbering-rules';
const path = (id: string) => `${root}/${id}`;
const rule = (over: Partial<NumberingRule> = {}): NumberingRule => ({
  id: 'r1', targetType: 'PART', scopeId: null, prefix: 'ABCD', datePattern: 'yyyyMMdd', seqDigits: 4, startValue: 1, separator: '-',
  active: true, version: 1, nextNumber: null, nextValues: { yyyyMMdd: 7 }, ...over,
});
const other = (over: Partial<NumberingRule> = {}) =>
  rule({ id: 'r2', targetType: 'DOCUMENT', prefix: 'DOCS', version: 4, nextValues: { yyyyMMdd: 3 }, ...over });
/** 저장 요청의 본문. 대상·범위·버전은 본문에 넣지 않는다. */
const body = (over: Partial<NumberingRuleInput> = {}): NumberingRuleInput => ({
  prefix: 'ABCD', datePattern: 'yyyyMMdd', separator: '-', seqDigits: 4, startValue: 1, active: true, ...over,
});

type Reply = (current: () => Response) => Response;
const asIs: Reply = (current) => current();
const failure: Reply = () => apiErrorResponse(500, 'INTERNAL_ERROR');
const list = (businessDate: string, ...items: unknown[]): Reply => () => jsonResponse({ businessDate, items });

/** 행마다 버전을 검사하는 합성 서버. 붙잡은 조회는 취소 신호를 무시하고 release할 때 답한다. */
class Server {
  businessDate = '2026-12-30';
  rules = [rule(), other()];
  calls: MockRequest[] = [];
  /** 다음 저장 한 번의 응답. */
  nextPut: (() => Response | Promise<Response>) | null = null;
  private next: Array<(current: () => Response) => Response | Promise<Response>> = [];

  constructor() {
    stubFetch((req) => {
      if (req.apiPath === '/pdm/scopes') return jsonResponse({ items: [] });
      if (!req.apiPath.includes('numbering')) return undefined;
      this.calls.push(req);
      if (req.method === 'GET' && req.apiPath === root) {
        const current = () => jsonResponse(this.snapshot());
        return (this.next.shift() ?? asIs)(current);
      }
      if (req.method !== 'PUT') return apiErrorResponse(500, 'INTERNAL_ERROR');
      const reply = this.nextPut;
      this.nextPut = null;
      return reply ? reply() : this.update(req);
    }, { users });
  }
  /** 규칙·업무일·다음 번호가 한 시점인 목록. */
  snapshot(): NumberingRuleList {
    const { businessDate } = this;
    return { businessDate, items: this.rules.map((r) => ({ ...r, nextNumber: previewNumber(r, businessDate, r.nextValues) })) };
  }
  replyNext(reply: Reply) {
    this.next.push(reply);
  }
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
  rival(id: string, over: Partial<NumberingRule>) {
    this.rules = this.rules.map((r) => (r.id === id ? { ...r, ...over, version: r.version + 1 } : r));
  }
  puts = () => this.calls.filter((c) => c.method !== 'GET').map((c) => [c.apiPath, c.ifMatch, c.body]);
  sent = () => this.puts().map(([to, version]) => [to, version]);
  reads = () => this.calls.filter((c) => c.method === 'GET').length;

  private update({ apiPath, ifMatch, body: input }: MockRequest): Response {
    const found = this.rules.find((r) => path(r.id) === apiPath);
    if (!found) return apiErrorResponse(404, 'NOT_FOUND');
    if (ifMatch !== `"${found.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
    // 바뀐 값이 없으면 서버는 버전을 올리지 않는다.
    const changed = Object.entries(input).some(([key, value]) => found[key as keyof NumberingRule] !== value);
    if (changed) this.rival(found.id, input);
    return jsonResponse(this.snapshot().items.find((r) => r.id === found.id));
  }
}

type User = ReturnType<typeof userEvent.setup>;
let server: Server;
const field = (name: string) => screen.getByTestId(`numbering-${name}`) as HTMLInputElement;
const modal = () => screen.getByTestId('numbering-editor-modal');
const messages = () => field('editor-messages');
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

/** 보내기 전에 막은 저장의 안내와, 서버가 실제로 답한 409의 안내. 둘은 서로 맞지 않는다. */
const UNSENT = /이전 버전이어서 저장 요청은 보내지 않았습니다\. 최신 상태를 불러와 확인한 뒤 다시 시도하세요\.|The save request was not sent because this version is out of date\. Load the latest version, review it, then try again\./;
const REJECTED = /다른 관리자가 먼저 변경했습니다\. 최신 상태를|changed this rule first\. Load/;
/** 본인이 저장한 뒤의 늦은 목록에서도 막으므로, 보내지 않은 안내는 다른 관리자의 변경이라고 단정하지 않는다. */
const BLAME = /다른 관리자|another administrator/i;
const WAYS = ['버튼', 'Enter'];

async function start() {
  server = new Server();
  renderApp('/admin/numbering', 'admin');
  await screen.findByTestId('numbering-row-r1');
  return userEvent.setup();
}
async function open(user: User, id = 'r1') {
  await user.click(field(`edit-${id}`));
  // 다시 연 직후에는 아무 안내도 없다. 저장하려 할 때 알린다.
  expect(messages()).toBeEmptyDOMElement();
}
async function close(user: User, by = '닫기') {
  if (by === 'Escape') await user.keyboard('{Escape}');
  else await user.click(within(modal()).getByRole('button', { name: '닫기' }));
  expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument();
}
async function submitBy(user: User, by = '버튼') {
  if (by === '버튼') return user.click(field('submit'));
  field('prefix').focus();
  return user.keyboard('{Enter}');
}
/** 저장 뒤 자동으로 이어지는 목록 조회를 붙잡거나 실패시킨다. */
function stall(follow = '지연') {
  if (follow === '실패') server.replyNext(failure);
  return follow === '지연' ? server.hold() : null;
}
/** 다른 관리자가 먼저 바꾼 행을 열린 창에서 저장해 서버의 409를 받는다. 자동 목록 조회는 늦거나 실패한다. */
async function conflict(user: User, { id = 'r1', over = { prefix: 'THEIRS' } as Partial<NumberingRule>, follow = '지연' } = {}) {
  server.rival(id, over);
  const before = server.puts().length;
  const automatic = stall(follow);
  await submitBy(user);
  await screen.findByTestId('numbering-load-latest');
  await settle();
  expect(server.puts()).toHaveLength(before + 1);
  expect(messages()).toHaveTextContent(REJECTED);
  expect(messages()).not.toHaveTextContent(UNSENT);
  return automatic;
}
/** 직접 부른 최신 조회를 붙잡는다. */
async function read(user: User) {
  const held = server.hold();
  await user.click(field('load-latest'));
  await held.arrived();
  return held;
}
/** 충돌한 창에서 직접 부른 최신 조회를 붙잡은 채 닫는다. */
async function closeWhileReading(user: User, closeBy?: string, over?: Partial<NumberingRule>) {
  await open(user);
  type('prefix', 'DROP');
  await conflict(user, { over });
  const late = await read(user);
  await close(user, closeBy);
  return late;
}
/** 저장하려 해도 요청이 나가지 않고, 이유와 직접 읽을 단추가 남는다. 조회도 저절로 하지 않는다. */
async function expectUnsent(user: User, by: string, puts: number, notice = UNSENT) {
  const reads = server.reads();
  await submitBy(user, by);
  await settle();
  expect(server.puts()).toHaveLength(puts);
  expect(messages()).toHaveTextContent(notice);
  expect(messages()).not.toHaveTextContent(notice === UNSENT ? BLAME : UNSENT);
  expect(field('load-latest')).toBeEnabled();
  expect(screen.queryByTestId('numbering-latest')).not.toBeInTheDocument();
  fireEvent.submit(field('prefix').form!);
  await settle();
  expect(server.puts()).toHaveLength(puts);
  expect(server.reads()).toBe(reads);
}
/** 직접 한 번 읽고 직접 한 번 저장한다. 읽기만으로는 저장하지 않는다. */
async function readAndSave(user: User, by: string, expected: [string, string, NumberingRuleInput]) {
  const [puts, reads] = [server.puts().length, server.reads()];
  await user.click(field('load-latest'));
  await screen.findByTestId('numbering-latest');
  await settle();
  expect(server.reads()).toBe(reads + 1);
  expect(server.puts()).toHaveLength(puts);
  expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
  await submitBy(user, by);
  await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
  await settle();
  expect(server.puts().slice(puts)).toEqual([expected]);
  // 직접 조회 한 번과 저장 뒤의 목록 조회 한 번뿐이다.
  expect(server.reads()).toBe(reads + 2);
}
const select = (name: string) => {
  field(name).focus();
  field(name).setSelectionRange(1, 3, 'backward');
};
const selection = (name: string) => [field(name).selectionStart, field(name).selectionEnd, field(name).selectionDirection];
const expectSelected = (name: string) => {
  expect(field(name)).toHaveFocus();
  expect(selection(name)).toEqual([1, 3, 'backward']);
};

afterEach(() => {
  localStorage.removeItem('plm_studio_locale');
  // 어떤 경로에서도 번호를 발급하거나 규칙을 추가하지 않고, 조회는 목록만 한다.
  for (const call of server.calls) {
    expect([call.method, call.apiPath]).toEqual(call.method === 'GET' ? ['GET', root] : ['PUT', expect.stringMatching(/^\/admin\/numbering-rules\/r[12]$/)]);
  }
});

describe('#237 거절된 버전은 창을 다시 열어도 보내지 않는다', () => {
  it.each(
    ['닫기', 'Escape'].flatMap((closeBy) =>
      WAYS.flatMap((by) => ['성공', '실패'].map((result) => [closeBy, by, result] as const)),
    ),
  )('읽는 중 %s로 닫고 다시 열어 %s로 저장한다: 이전 창의 늦은 %s', async (closeBy, by, result) => {
    const user = await start();
    const late = await closeWhileReading(user, closeBy);
    await open(user);
    expect(field('prefix')).toHaveValue('ABCD');
    type('separator', '_');
    await expectUnsent(user, by, 1);

    select('prefix');
    await late.release(result === '성공' ? asIs : failure);
    if (result === '성공') expect(field('row-r1')).toHaveTextContent('THEIRS-20261230-0007');
    expectSelected('prefix');
    expect(field('prefix')).toHaveValue('ABCD');
    expect(field('preview')).toHaveTextContent('ABCD_20261230_0007');
    expect(modal()).not.toHaveTextContent('HTTP 500');
    await expectUnsent(user, by, 1);
    expect(server.sent()).toEqual([[path('r1'), '"1"']]);

    await readAndSave(user, by, [path('r1'), '"2"', body({ prefix: 'THEIRS', separator: '_' })]);
  });

  it.each(['지연', '실패'].flatMap((follow) => WAYS.map((by) => [follow, by] as const)))(
    '직접 읽지 않고 닫았고 자동 목록 조회가 %s이면 다시 열어 %s로 저장해도 보내지 않는다',
    async (follow, by) => {
      const user = await start();
      await open(user);
      await conflict(user, { follow });
      await close(user);
      await open(user);
      await expectUnsent(user, by, 1);
      await readAndSave(user, by, [path('r1'), '"2"', body({ prefix: 'THEIRS' })]);
    },
  );

  it.each(WAYS)('직접 읽기가 거듭 실패해도 %s로 보내지 않고 계속 다시 읽을 수 있다', async (by) => {
    const user = await start();
    await open(user);
    await conflict(user);
    server.replyNext(failure);
    await user.click(field('load-latest'));
    await waitFor(() => expect(messages()).toHaveTextContent('HTTP 500'));
    await close(user);
    await open(user);
    type('start', '20');
    await expectUnsent(user, by, 1);
    for (let i = 0; i < 2; i += 1) {
      server.replyNext(failure);
      await user.click(field('load-latest'));
      await waitFor(() => expect(messages()).toHaveTextContent('HTTP 500'));
      await expectUnsent(user, by, 1);
      expect(field('start')).toHaveValue('20');
      expect(field('preview')).toHaveTextContent('ABCD-20261230-0020');
    }
    await readAndSave(user, by, [path('r1'), '"2"', body({ prefix: 'THEIRS', startValue: 20 })]);
  });

  it.each(WAYS)('읽은 뒤 다시 거절된 버전도 %s로 보내지 않는다', async (by) => {
    const user = await start();
    await open(user);
    await conflict(user);
    await user.click(field('load-latest'));
    await screen.findByTestId('numbering-latest');
    const rejected = server.snapshot();
    await conflict(user, { over: { prefix: 'NEWEST' } });
    await close(user);
    await open(user);
    expect(field('prefix')).toHaveValue('THEIRS');
    await expectUnsent(user, by, 2);
    // 거절된 버전을 다시 받은 것으로는 풀지 않는다.
    server.replyNext(() => jsonResponse(rejected));
    await user.click(field('load-latest'));
    await settle();
    await expectUnsent(user, by, 2);
    expect(server.sent()).toEqual([[path('r1'), '"1"'], [path('r1'), '"2"']]);
    await readAndSave(user, by, [path('r1'), '"3"', body({ prefix: 'NEWEST' })]);
  });

  it('행마다 따로 기억하고 각자의 최신 버전으로 저장한다', async () => {
    const user = await start();
    for (const [id, prefix] of [['r1', 'THEIRS'], ['r2', 'DOCX']]) {
      await open(user, id);
      await conflict(user, { id, over: { prefix }, follow: '실패' });
      await close(user);
    }
    for (const id of ['r2', 'r1']) {
      await open(user, id);
      await expectUnsent(user, '버튼', 2);
      if (id === 'r2') await close(user);
    }
    await readAndSave(user, '버튼', [path('r1'), '"2"', body({ prefix: 'THEIRS' })]);
    // r1을 읽은 목록에 r2의 최신 값도 있으므로 다시 읽지 않아도 된다.
    await open(user, 'r2');
    expect(field('prefix')).toHaveValue('DOCX');
    type('separator', '.');
    await submitBy(user);
    await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
    await settle();
    expect(server.sent()).toEqual([[path('r1'), '"1"'], [path('r2'), '"4"'], [path('r1'), '"2"'], [path('r2'), '"5"']]);
    expect(server.puts()[3][2]).toEqual(body({ prefix: 'DOCX', separator: '.' }));
  });

  it.each(
    ['먼저', '나중'].flatMap((order) => ['성공', '실패'].map((result) => [order, result] as const)),
  )('다시 연 창이 읽는 동안 이전 창의 응답이 %s %s로 와도 자기 응답만 쓴다', async (order, result) => {
    const user = await start();
    const old = await closeWhileReading(user);
    const stale = server.snapshot();
    const finishOld = () => old.release(result === '성공' ? () => jsonResponse(stale) : failure);
    await open(user);
    await expectUnsent(user, '버튼', 1);
    const own = await read(user);
    type('prefix', 'DRAFT');
    select('prefix');
    fireEvent.submit(field('prefix').form!);
    if (order === '먼저') {
      await finishOld();
      expect(messages()).toHaveTextContent('최신 상태를 불러오는 중입니다');
      expect(field('preview')).toHaveTextContent('DRAFT-20261230-0007');
    }
    server.businessDate = '2026-12-31';
    server.rival('r1', { startValue: 12, nextValues: {} });
    await own.release();
    if (order === '나중') await finishOld();
    expect(field('latest')).toBeInTheDocument();
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expectSelected('prefix');
    expect(field('start')).toHaveValue('12');
    expect(field('preview')).toHaveTextContent('DRAFT-20261231-0012');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-31');
    expect(server.puts()).toHaveLength(1);
    await submitBy(user);
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('r1'), '"3"', body({ prefix: 'DRAFT', startValue: 12 })]]);
  });

  it('다시 연 창에서 읽다가 권한을 잃으면 보내지 않고 화면을 닫는다', async () => {
    const user = await start();
    await closeWhileReading(user);
    await open(user);
    await expectUnsent(user, '버튼', 1);
    server.replyNext(() => apiErrorResponse(403, 'FORBIDDEN'));
    await user.click(field('load-latest'));
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
    expect(server.puts()).toHaveLength(1);
  });
});

describe('#237 확인하지 못한 응답으로 충돌을 풀지 않는다', () => {
  // 낮은 버전, 정수가 아닌 버전, 빠진 버전과 행은 정상 계약에서 오지 않는다. 방어 동작만 확인하는 합성 응답이다.
  const replies: Array<[string, Reply]> = [
    ['거절된 버전', list('2026-12-31', rule({ nextValues: { yyyyMMdd: 3 } }), other())],
    ['더 낮은 버전', list('2026-12-29', rule({ version: 0, prefix: 'OLDER', nextValues: {} }), other())],
    ['정수가 아닌 버전', list('2026-12-31', rule({ version: 9.5, prefix: 'BROKEN' }), other())],
    ['버전 없음', list('2026-12-31', rule({ version: undefined, prefix: 'BROKEN' }), other())],
    ['다른 행만 있음', list('2026-12-31', other({ version: 9 }))],
  ];
  it.each(['첫 충돌 창', '다시 연 창'].flatMap((where) => replies.map(([name, reply]) => [where, name, reply] as const)))(
    '%s: %s',
    async (where, name, reply) => {
      const user = await start();
      await open(user);
      type('separator', '_');
      await conflict(user);
      const reopened = where === '다시 연 창';
      if (reopened) {
        await close(user);
        await open(user);
        type('separator', '_');
        await expectUnsent(user, '버튼', 1);
      }
      server.replyNext(reply);
      await user.click(field('load-latest'));
      await settle();
      for (const by of WAYS) await expectUnsent(user, by, 1, reopened ? UNSENT : REJECTED);
      // 규칙과 업무일, 순번은 한 응답의 값으로만 함께 바뀐다. 같은 버전이면 새 업무일과 순번을 쓰되 저장은 막는다.
      const [day, preview] = name === '거절된 버전' ? ['2026-12-31', 'ABCD_20261231_0003'] : ['2026-12-30', 'ABCD_20261230_0007'];
      expect(modal()).toHaveTextContent(`업무 기준일 ${day}`);
      expect(field('preview')).toHaveTextContent(preview);
      expect(field('prefix')).toHaveValue('ABCD');
      expect(field('separator')).toHaveValue('_');
      await readAndSave(user, '버튼', [path('r1'), '"2"', body({ prefix: 'THEIRS', separator: '_' })]);
    },
  );
});

describe('#237 뒤처진 것으로 확인된 버전도 보내지 않는다', () => {
  it.each(WAYS)('늦은 목록이 편집 중인 다른 행의 새 버전을 보이면 창은 그대로 두고 %s로 보내지 않는다', async (by) => {
    const user = await start();
    await open(user);
    const automatic = await conflict(user);
    await close(user);
    await open(user, 'r2');
    type('separator', '_');
    select('prefix');
    server.businessDate = '2026-12-31';
    server.rival('r2', { prefix: 'DOCX', startValue: 30, nextValues: {} });
    await automatic!.release();
    expect(field('row-r2')).toHaveTextContent('DOCX-20261231-0030');
    expectSelected('prefix');
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();

    await expectUnsent(user, by, 1);
    expect(field('identity')).toHaveTextContent('문서');
    expect(field('prefix')).toHaveValue('DOCS');
    expect(field('start')).toHaveValue('1');
    expect(field('preview')).toHaveTextContent('DOCS_20261230_0003');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-30');
    expect(server.sent()).toEqual([[path('r1'), '"1"']]);
    await readAndSave(user, by, [path('r2'), '"5"', body({ prefix: 'DOCX', separator: '_', startValue: 30 })]);
  });

  it.each(['지연', '실패', '이전 목록'].flatMap((follow) => WAYS.map((by) => [follow, by] as const)))(
    '저장에 성공한 뒤 목록 조회가 %s이면 다시 열어 %s로 저장해도 이전 버전을 보내지 않는다',
    async (follow, by) => {
      const user = await start();
      const before = server.snapshot();
      await open(user);
      type('prefix', 'MINE');
      if (follow === '이전 목록') server.replyNext(() => jsonResponse(before));
      else stall(follow);
      await submitBy(user, by);
      await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
      await settle();
      expect(server.puts()).toEqual([[path('r1'), '"1"', body({ prefix: 'MINE' })]]);

      await open(user);
      // 저장 응답에는 업무일이 없으므로 규칙만 섞지 않고 목록의 한 시점을 그대로 보인다.
      expect(field('preview')).toHaveTextContent('ABCD-20261230-0007');
      type('separator', '_');
      await expectUnsent(user, by, 1);
      await readAndSave(user, by, [path('r1'), '"2"', body({ prefix: 'MINE', separator: '_' })]);
    },
  );
});

describe('#237 목록의 활성 전환', () => {
  /** 막힌 전환을 확인하고, 직접 다시 읽은 뒤 직접 한 번 전환한다. */
  async function expectToggleUnsentThenSave(user: User, prefix: string) {
    const [puts, reads] = [server.puts().length, server.reads()];
    const page = screen.getByTestId('admin-numbering-page');
    await user.click(field('toggle-r1'));
    await settle();
    expect(server.puts()).toHaveLength(puts);
    expect(server.reads()).toBe(reads);
    expect(page).toHaveTextContent(UNSENT);
    expect(page).not.toHaveTextContent(BLAME);
    expect(field('toggle-r1')).toHaveTextContent('비활성화');
    expect(field('toggle-r1')).toHaveFocus();

    field('retry').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(field('row-r1')).toHaveTextContent(`${prefix}-20261230-0007`));
    await settle();
    expect(server.reads()).toBe(reads + 1);
    expect(server.puts()).toHaveLength(puts);
    expect(page).not.toHaveTextContent(UNSENT);
    await user.click(field('toggle-r1'));
    await waitFor(() => expect(field('toggle-r1')).toHaveTextContent('재활성화'));
    await settle();
    expect(server.puts().slice(puts)).toEqual([[path('r1'), '"2"', body({ prefix, active: false })]]);
  }

  it.each(['거절', '저장 성공'].flatMap((cause) => ['지연', '실패'].map((follow) => [cause, follow] as const)))(
    '창에서 %s 뒤 목록 조회가 %s이면 이전 버전을 보내지 않고 직접 다시 읽게 한다',
    async (cause, follow) => {
      const user = await start();
      await open(user);
      if (cause === '거절') {
        await conflict(user, { follow });
        await close(user);
      } else {
        type('prefix', 'MINE');
        stall(follow);
        await submitBy(user);
        await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
        await settle();
      }
      await expectToggleUnsentThenSave(user, cause === '거절' ? 'THEIRS' : 'MINE');
    },
  );

  it('전환이 서버에서 거절되면 409로 알리고, 다시 누르면 보내지 않은 것으로 구분해 알린다', async () => {
    const user = await start();
    server.rival('r1', { prefix: 'THEIRS' });
    stall('실패');
    await user.click(field('toggle-r1'));
    await settle();
    const page = screen.getByTestId('admin-numbering-page');
    expect(server.puts()).toEqual([[path('r1'), '"1"', body({ active: false })]]);
    expect(page).toHaveTextContent(REJECTED);
    expect(page).not.toHaveTextContent(UNSENT);
    await expectToggleUnsentThenSave(user, 'THEIRS');
  });
});

describe('#237 막힌 창의 안내와 초점', () => {
  it.each(['ko', 'en'].flatMap((lang) => WAYS.map((by) => [lang, by] as const)))(
    '보내지 않은 저장과 서버의 409를 구분해 알린다 (%s, %s)',
    async (lang, by) => {
      localStorage.setItem('plm_studio_locale', lang);
      const user = await start();
      await closeWhileReading(user, 'Escape');
      await open(user);
      await expectUnsent(user, by, 1);
      expect(within(messages()).getByRole('alert')).toHaveTextContent(UNSENT);
      // 단추로 저장하면 안내로 옮기고, 입력칸에서 Enter로 저장하면 그 칸에 둔다.
      expect(by === '버튼' ? messages() : field('prefix')).toHaveFocus();
      // 서버가 답한 오류가 아니므로 상태 코드나 추적 번호가 없다.
      expect(messages()).not.toHaveTextContent(/HTTP|409|trace/i);
      if (lang === 'en') expect(modal().textContent).not.toMatch(/\p{Script=Hangul}/u);

      // 목록의 전환도 같은 문구로 알리고 보내지 않는다. 창을 다시 열면 안내는 비어 있다.
      await close(user, 'Escape');
      await user.click(field('toggle-r1'));
      await settle();
      const page = screen.getByTestId('admin-numbering-page');
      expect(within(page).getByRole('alert')).toHaveTextContent(UNSENT);
      expect(page).not.toHaveTextContent(BLAME);
      expect(page).not.toHaveTextContent(/HTTP|409|trace/i);
      if (lang === 'en') expect(page.textContent).not.toMatch(/\p{Script=Hangul}/u);
      expect(server.sent()).toEqual([[path('r1'), '"1"']]);
      await open(user);
      await expectUnsent(user, by, 1);
      await user.click(field('load-latest'));
      await screen.findByTestId('numbering-latest');

      await conflict(user, { over: { prefix: 'NEWEST' } });
      expect(within(messages()).getByRole('alert')).toHaveTextContent(REJECTED);
      expect(server.sent()).toEqual([[path('r1'), '"1"'], [path('r1'), '"2"']]);
    },
  );

  type Range = [number, number, 'forward' | 'backward' | 'none'];
  const cases: Array<[string, string, Range, Range, string]> = [
    ['정방향', 'WXYZ', [1, 3, 'forward'], [1, 3, 'forward'], 'W7Z'],
    ['역방향', 'WXYZ', [1, 3, 'backward'], [1, 3, 'backward'], 'W7Z'],
    ['커서', 'WXYZ', [2, 2, 'none'], [2, 2, 'none'], 'WX7YZ'],
    ['전체 선택, 길어진 값', 'WXYZUV', [0, 4, 'backward'], [0, 6, 'backward'], '7'],
    ['짧아진 값', 'WX', [1, 3, 'backward'], [1, 2, 'backward'], 'W7'],
    ['끝을 넘은 커서', 'WX', [3, 3, 'none'], [2, 2, 'none'], 'WX7'],
  ];
  it.each(cases)('다시 연 창에서 직접 읽어도 선택을 지키고 이어 친 값으로 한 번 저장한다 (%s)', async (_name, prefix, before, after, typed) => {
    const user = await start();
    const old = await closeWhileReading(user, 'Escape', { prefix });
    await open(user);
    await expectUnsent(user, '버튼', 1);
    const own = await read(user);
    const input = field('prefix');
    input.focus();
    input.setSelectionRange(...before);
    await old.release(failure);
    expect(selection('prefix')).toEqual(before);
    await own.release();
    expect(field('latest')).toBeInTheDocument();
    expect(field('prefix')).toBe(input);
    expect(input).toHaveFocus();
    expect(input).toHaveValue(prefix);
    expect(selection('prefix')).toEqual(after);
    await user.keyboard('7');
    expect(input).toHaveValue(typed);
    expect(server.puts()).toHaveLength(1);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('r1'), '"2"', body({ prefix: typed })]]);
  });

  it('조회 실패 뒤 다시 읽는 동안 옮긴 칸의 전체 선택을 따르고 이어 친 값을 저장한다', async () => {
    const user = await start();
    await closeWhileReading(user, 'Escape', { prefix: 'WXYZ', startValue: 12 });
    await open(user);
    await expectUnsent(user, '버튼', 1);
    const failed = await read(user);
    select('prefix');
    await failed.release(failure);
    expectSelected('prefix');
    await expectUnsent(user, 'Enter', 1);
    const retry = await read(user);
    select('prefix');
    field('start').focus();
    field('start').select();
    await retry.release();
    expect(field('start')).toHaveFocus();
    expect(field('start')).toHaveValue('12');
    expect(selection('start').slice(0, 2)).toEqual([0, 2]);
    await user.keyboard('30');
    expect(field('start')).toHaveValue('30');
    expect(field('preview')).toHaveTextContent('WXYZ-20261230-0030');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.puts()).toHaveLength(2));
    await settle();
    expect(server.puts().slice(1)).toEqual([[path('r1'), '"2"', body({ prefix: 'WXYZ', startValue: 30 })]]);
  });

  it('읽는 동안 닫기 단추로 옮긴 초점을 되돌리지 않는다', async () => {
    const user = await start();
    const old = await closeWhileReading(user);
    await open(user);
    await expectUnsent(user, '버튼', 1);
    const own = await read(user);
    select('prefix');
    const button = within(modal()).getByRole('button', { name: '닫기' });
    button.focus();
    await own.release();
    await old.release();
    expect(field('prefix')).toHaveValue('THEIRS');
    expect(button).toHaveFocus();
    expect(server.puts()).toHaveLength(1);
  });
});

describe('#237 보호: 막을 이유가 없는 저장은 그대로 보낸다', () => {
  /** 다시 읽지 않고 바로 한 번 저장한다. */
  async function saveAtOnce(user: User, by: string, expected: [string, string, NumberingRuleInput]) {
    const [puts, reads] = [server.puts().length, server.reads()];
    await submitBy(user, by);
    await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
    await settle();
    expect(server.puts().slice(puts)).toEqual([expected]);
    expect(server.reads()).toBe(reads + 1);
  }

  it.each(WAYS)('다시 열기 전에 목록이 최신이 되면 더 읽지 않고 %s로 저장한다', async (by) => {
    const user = await start();
    await open(user);
    const automatic = await conflict(user);
    await close(user);
    await automatic!.release();
    await open(user);
    expect(field('prefix')).toHaveValue('THEIRS');
    type('separator', '_');
    await saveAtOnce(user, by, [path('r1'), '"2"', body({ prefix: 'THEIRS', separator: '_' })]);
  });

  it.each(WAYS)('충돌하지 않은 다른 행은 %s로 바로 저장하고 전환한다', async (by) => {
    const user = await start();
    await open(user);
    await conflict(user);
    await close(user);
    await open(user, 'r2');
    type('separator', '_');
    await saveAtOnce(user, by, [path('r2'), '"4"', body({ prefix: 'DOCS', separator: '_' })]);
    await user.click(field('toggle-r2'));
    await settle();
    expect(server.puts().slice(2)).toEqual([[path('r2'), '"5"', body({ prefix: 'DOCS', separator: '_', active: false })]]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['409 DUPLICATE', () => apiErrorResponse(409, 'DUPLICATE')],
    ['409 LOCK_CONFLICT', () => apiErrorResponse(409, 'LOCK_CONFLICT')],
    ['500', () => apiErrorResponse(500, 'INTERNAL_ERROR')],
    ['연결 끊김', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('버전 충돌이 아닌 실패(%s)는 다시 연 창을 막지 않는다', async (_name, reply) => {
    const user = await start();
    await open(user);
    server.nextPut = reply;
    await submitBy(user);
    await within(messages()).findByRole('alert');
    await settle();
    await close(user);
    await open(user);
    type('separator', '_');
    await saveAtOnce(user, '버튼', [path('r1'), '"1"', body({ separator: '_' })]);
    expect(server.sent()).toEqual([[path('r1'), '"1"'], [path('r1'), '"1"']]);
  });

  it('바뀐 값이 없어 서버가 같은 버전으로 답하면 그 버전으로 다시 저장할 수 있다', async () => {
    const user = await start();
    await open(user);
    stall('실패');
    await saveAtOnce(user, '버튼', [path('r1'), '"1"', body()]);
    await open(user);
    type('separator', '_');
    await saveAtOnce(user, '버튼', [path('r1'), '"1"', body({ separator: '_' })]);
  });

  it('사용자를 바꾸면 새로 읽은 목록의 버전으로 저장하고 이전 사용자의 늦은 응답은 쓰지 않는다', async () => {
    const user = await start();
    const old = await closeWhileReading(user);
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'admin2');
    await waitFor(() => expect(field('row-r1')).toHaveTextContent('THEIRS-20261230-0007'));
    await old.release(list('2026-12-29', rule({ prefix: 'OLDER' }), other()));
    expect(field('row-r1')).toHaveTextContent('THEIRS-20261230-0007');
    await open(user);
    type('separator', '_');
    await saveAtOnce(user, '버튼', [path('r1'), '"2"', body({ prefix: 'THEIRS', separator: '_' })]);
    expect(server.calls.at(-1)!.demoUser).toBe('admin2');
  });
});
