import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatePattern, NumberingRule, NumberingRuleList } from '../../src/api/numbering';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const rule = (over: Partial<NumberingRule> = {}): NumberingRule => ({
  id: 'r1', targetType: 'PART', scopeId: null, prefix: 'NEW', datePattern: 'yyyyMMdd', seqDigits: 4, startValue: 1, separator: '-',
  active: true, version: 1, nextNumber: 'NEW-20261230-0007', nextValues: { yyyyMMdd: 7 }, ...over,
});
const list = (businessDate: string, over: Partial<NumberingRule> = {}): NumberingRuleList => ({ businessDate, items: [rule(over)] });

const OLD = list('2026-12-30');
const NEXT = list('2026-12-31', { version: 2, startValue: 12, nextNumber: 'NEW-20261231-0012', nextValues: {} });

/** 조회와 쓰기의 응답을 하나씩 정하는 서버 대역. 붙잡은 조회는 취소 신호를 무시하므로 늦은 응답이 화면까지 간다. */
class FakeServer {
  calls: MockRequest[] = [];
  nextWrite: (() => Response) | null = null;
  private queue: Array<Promise<Response>> = [];

  constructor(public current: NumberingRuleList = OLD) {
    const users = [{ id: 'u-admin', login: 'admin', displayName: 'admin', systemRole: 'ADMIN' as const }];
    stubFetch((req) => {
      if (req.apiPath === '/pdm/scopes') return jsonResponse({ items: [] });
      if (!req.apiPath.includes('numbering')) return undefined;
      this.calls.push(req);
      if (req.method === 'GET') return this.queue.shift() ?? jsonResponse(this.current);
      const write = this.nextWrite;
      this.nextWrite = null;
      return write ? write() : jsonResponse({ ...this.current.items[0], ...req.body, version: this.current.items[0].version + 1 });
    }, { users });
  }
  /** 다음 조회 한 번을 붙잡는다. 부른 순서대로 쓰인다. */
  hold() {
    let answer!: (response: Response) => void;
    this.queue.push(new Promise<Response>((resolve) => (answer = resolve)));
    const finish = async (response: Response) => {
      answer(response);
      await settle();
    };
    return {
      /** act 밖에서 응답만 보낸다. 커밋과 effect 사이를 검사할 때 쓴다. */
      send: (body: NumberingRuleList) => answer(jsonResponse(body)),
      ok: (body: NumberingRuleList) => finish(jsonResponse(body)),
      fail: () => finish(apiErrorResponse(500, 'INTERNAL_ERROR')),
    };
  }
  reads = () => this.calls.filter((c) => c.method === 'GET').length;
  writes = () => this.calls.filter((c) => c.method !== 'GET');
  issued = () => this.calls.filter((c) => c.apiPath.startsWith('/numbering/next'));
}

const field = (name: string) => screen.getByTestId(`numbering-${name}`);
const modal = () => screen.getByTestId('numbering-editor-modal');
type User = ReturnType<typeof userEvent.setup>;

async function openPage(current?: NumberingRuleList) {
  const server = new FakeServer(current);
  renderApp('/admin/numbering', 'admin');
  await screen.findByTestId('numbering-row-r1');
  return { server, user: userEvent.setup() };
}

/** 저장이 버전 충돌로 끝난 뒤 최신 상태를 부르고 그 응답을 붙잡는다. 충돌 뒤의 목록 조회도 붙잡아 목록은 그대로다. */
async function requestLatest(server: FakeServer, user: User) {
  server.nextWrite = () => apiErrorResponse(409, 'STALE_VERSION');
  server.hold();
  const latest = server.hold();
  await user.click(field('submit'));
  await screen.findByTestId('numbering-load-latest');
  const before = server.reads();
  field('load-latest').focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(server.reads()).toBe(before + 1));
  expect(document.body).toHaveFocus();
  return latest;
}

/**
 * 이미 낡은 것으로 확인된 버전의 창에서 저장을 눌러도 보내지 않는 것을 확인하고, 직접 부른 최신 조회를 붙잡는다.
 * 보내지 않으므로 자동 목록 조회도 없다.
 */
async function requestLatestUnsent(server: FakeServer, user: User) {
  const [writes, before] = [server.writes().length, server.reads()];
  await user.click(field('submit'));
  await settle();
  expect(server.writes()).toHaveLength(writes);
  expect(server.reads()).toBe(before);
  expect(field('editor-messages')).toHaveTextContent('이전 버전이어서 저장 요청은 보내지 않았습니다. 최신 상태를 불러와 확인한 뒤 다시 시도하세요.');
  expect(field('editor-messages')).not.toHaveTextContent('다른 관리자');
  const latest = server.hold();
  field('load-latest').focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(server.reads()).toBe(before + 1));
  expect(server.writes()).toHaveLength(writes);
  expect(document.body).toHaveFocus();
  return latest;
}

afterEach(() => localStorage.removeItem('plm_studio_locale'));

describe('최신 상태를 다시 읽는 동안의 초점', () => {
  describe.each([
    ['ko', '모달 닫기', '최신 상태를 불러왔습니다'],
    ['en', 'Close dialog', 'The latest version is loaded'],
  ])('Tab으로 옮긴 닫기 버튼 (%s)', (lang, closeName, loaded) => {
    const start = async () => {
      localStorage.setItem('plm_studio_locale', lang);
      const { server, user } = await openPage();
      await user.click(field('edit-r1'));
      const latest = await requestLatest(server, user);
      return { server, user, latest, close: within(modal()).getByRole('button', { name: closeName }) };
    };

    it('실패 뒤에도 초점을 유지하고 오류를 알린다', async () => {
      const { user, latest, close } = await start();
      await user.tab();
      expect(close).toHaveFocus();
      await latest.fail();
      expect(within(field('editor-messages')).getByText(/HTTP 500/).closest('[role=alert]')).toBeInTheDocument();
      expect(close).toHaveFocus();
    });

    it('실패한 뒤 재시도가 성공해도 초점을 유지하고 결과를 알린다', async () => {
      const { server, user, latest, close } = await start();
      await latest.fail();
      const retry = server.hold();
      field('load-latest').focus();
      await user.keyboard('{Enter}');
      expect(field('editor-messages')).toHaveFocus();
      await user.tab({ shift: true });
      expect(close).toHaveFocus();
      await retry.ok(NEXT);
      expect(field('latest')).toHaveAttribute('role', 'status');
      expect(field('latest')).toHaveTextContent(loaded);
      expect(close).toHaveFocus();
    });
  });

  it('뒤로 이동한 저장 버튼의 초점도 유지한다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await user.tab({ shift: true });
    expect(field('submit')).toHaveFocus();
    await latest.ok(NEXT);
    expect(field('latest')).toBeInTheDocument();
    expect(field('submit')).toHaveFocus();
  });

  it.each(['실패', '성공'])('입력칸의 초점과 선택 영역, 입력한 값을 유지한다 (%s)', async (result) => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    await user.clear(field('prefix'));
    await user.type(field('prefix'), 'MINE');
    const latest = await requestLatest(server, user);
    const prefix = field('prefix') as HTMLInputElement;
    prefix.focus();
    prefix.setSelectionRange(1, 3);
    await (result === '성공' ? latest.ok(NEXT) : latest.fail());
    expect(prefix).toHaveFocus();
    expect([prefix.selectionStart, prefix.selectionEnd]).toEqual([1, 3]);
    await user.keyboard('X');
    expect(prefix).toHaveValue('MXE');
  });

  it.each(['실패', '성공'])('누른 버튼이 사라진 채 끝나면 창 안의 안내로 초점을 옮긴다 (%s)', async (result) => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await (result === '성공' ? latest.ok(NEXT) : latest.fail());
    expect(field('editor-messages')).toHaveFocus();
    await user.tab();
    expect(modal()).toContainElement(document.activeElement as HTMLElement);
  });

  it.each(['실패', '성공'])('닫거나 다시 연 창의 초점은 이전 창의 늦은 응답이 옮기지 않는다 (%s)', async (result) => {
    const { server, user } = await openPage();
    for (const reopen of [false, true]) {
      await user.click(field('edit-r1'));
      const latest = await (reopen ? requestLatestUnsent : requestLatest)(server, user);
      await user.keyboard('{Escape}');
      expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument();
      expect(field('edit-r1')).toHaveFocus();
      if (reopen) {
        await user.keyboard('{Enter}');
        // 새 창에서 옮긴 초점이 없으면 body에 있는 초점도 그대로여야 한다.
        (document.activeElement as HTMLElement).blur();
      }
      const before = document.activeElement;
      await (result === '성공' ? latest.ok(OLD) : latest.fail());
      expect(document.activeElement).toBe(before);
      if (reopen) expect(field('editor-messages')).toBeEmptyDOMElement();
    }
    expect(server.writes()).toHaveLength(1);
  });
});

describe('편집 창의 미리보기 기준', () => {
  /** [이름, 형식, 이전 업무일, 다음 업무일, 이전 미리보기, 다음 미리보기]. 이전 순번은 7, 다음 응답은 시작값 12다. */
  const periods: Array<[string, DatePattern, string, string, string, string]> = [
    ['일 변경', 'yyyyMMdd', '2026-12-30', '2026-12-31', 'NEW-20261230-0007', 'NEW-20261231-0012'],
    ['월 변경', 'yyyyMM', '2026-11-30', '2026-12-01', 'NEW-202611-0007', 'NEW-202612-0012'],
    ['같은 달', 'yyyyMM', '2026-12-30', '2026-12-31', 'NEW-202612-0007', 'NEW-202612-0012'],
    ['연 변경', 'yyyy', '2026-12-31', '2027-01-01', 'NEW-2026-0007', 'NEW-2027-0012'],
    ['날짜 없음', 'NONE', '2026-12-30', '2026-12-31', 'NEW-0007', 'NEW-0012'],
  ];

  it.each(periods)('이전 창의 늦은 응답은 새 창의 기준을 바꾸지 않고 직접 읽은 응답만 한꺼번에 적용한다 (%s)', async (_name, datePattern, day, nextDay, before, after) => {
    const old = list(day, { datePattern, nextValues: { [datePattern]: 7 }, nextNumber: before });
    const next = list(nextDay, { datePattern, version: 2, startValue: 12, nextValues: {}, nextNumber: after });
    const { server, user } = await openPage(old);
    await user.click(field('edit-r1'));
    const late = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    expect(field('preview')).toHaveTextContent(before);
    await user.selectOptions(field('separator'), '_');
    await late.ok(next);
    // 목록은 새 응답을 보여 주고, 열린 창은 자기 기준과 초안을 지킨다.
    expect(field('row-r1')).toHaveTextContent(after);
    expect(field('preview')).toHaveTextContent(before.replaceAll('-', '_'));
    expect(modal()).toHaveTextContent(`업무 기준일 ${day}`);
    expect(field('start')).toHaveValue('1');

    const latest = await requestLatestUnsent(server, user);
    expect(server.writes()).toHaveLength(1);
    expect(server.writes().at(-1)!.ifMatch).toBe('"1"');
    await latest.ok(next);
    expect(field('preview')).toHaveTextContent(after.replaceAll('-', '_'));
    expect(modal()).toHaveTextContent(`업무 기준일 ${nextDay}`);
    expect(field('start')).toHaveValue('12');
    expect(field('separator')).toHaveValue('_');
    await user.click(field('submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(2));
    expect(server.writes()[1].ifMatch).toBe('"2"');
    expect(server.writes()[1].body).toMatchObject({ separator: '_', startValue: 12 });
    expect(server.issued()).toHaveLength(0);
  });

  it('버전이 같아도 직접 읽은 응답의 업무일과 순번을 함께 쓴다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await latest.ok(list('2026-12-31', { nextValues: { yyyyMMdd: 3 } }));
    expect(field('preview')).toHaveTextContent('NEW-20261231-0003');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-31');
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });

  it('버전이 같은 이전 창의 늦은 응답도 새 창에 섞지 않는다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const late = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    await late.ok(list('2026-12-31', { nextValues: {} }));
    expect(field('preview')).toHaveTextContent('NEW-20261230-0007');
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    expect(field('preview')).toHaveTextContent('NEW-20261231-0001');
  });

  it.each([
    ['이전 성공이 먼저', '성공', '먼저'],
    ['이전 성공이 나중', '성공', '나중'],
    ['이전 실패가 먼저', '실패', '먼저'],
    ['이전 실패가 나중', '실패', '나중'],
  ])('새 창이 직접 읽는 중에는 이전 창의 응답을 쓰지 않는다 (%s)', async (_name, result, order) => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const old = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    const own = await requestLatestUnsent(server, user);
    const finishOld = () => (result === '성공' ? old.ok(NEXT) : old.fail());
    if (order === '먼저') {
      await finishOld();
      expect(field('preview')).toHaveTextContent('NEW-20261230-0007');
      expect(screen.queryByTestId('numbering-latest')).not.toBeInTheDocument();
    }
    await own.ok(list('2027-01-01', { version: 3, startValue: 20, nextValues: {} }));
    if (order === '나중') await finishOld();
    expect(field('preview')).toHaveTextContent('NEW-20270101-0020');
    expect(field('start')).toHaveValue('20');
    expect(field('latest')).toBeInTheDocument();
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expect(server.writes()).toHaveLength(1);
  });

  it.each([
    ['LOCK_CONFLICT', '다른 작업이 진행 중입니다'],
    ['DUPLICATE', '활성 규칙이 이미 있습니다'],
  ])('%s 뒤 목록만 갱신되면 창은 이전 날짜와 순번을 함께 유지하고 다시 열면 최신 값을 쓴다', async (code, message) => {
    const { server, user } = await openPage(list('2026-11-30', { datePattern: 'yyyyMM', nextValues: { yyyyMM: 7 }, nextNumber: 'NEW-202611-0007' }));
    await user.click(field('edit-r1'));
    server.nextWrite = () => apiErrorResponse(409, code);
    server.current = list('2026-12-01', { datePattern: 'yyyyMM', nextValues: {}, nextNumber: 'NEW-202612-0001' });
    await user.click(field('submit'));
    await waitFor(() => expect(field('row-r1')).toHaveTextContent('NEW-202612-0001'));
    expect(within(modal()).getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByTestId('numbering-load-latest')).not.toBeInTheDocument();
    expect(field('preview')).toHaveTextContent('NEW-202611-0007');
    expect(modal()).toHaveTextContent('업무 기준일 2026-11-30');
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    expect(field('preview')).toHaveTextContent('NEW-202612-0001');
    expect(server.issued()).toHaveLength(0);
  });
});

const input = (name: string) => field(name) as HTMLInputElement;
const selection = (el: HTMLInputElement) => [el.selectionStart, el.selectionEnd, el.selectionDirection];
/** 구분자만 고친 창을 연다. 접두사와 시작값은 아직 고치지 않은 칸이다. */
async function openEdited(over: Partial<NumberingRule> = {}) {
  const page = await openPage(list('2026-12-30', over));
  await page.user.click(field('edit-r1'));
  await page.user.selectOptions(field('separator'), '_');
  return page;
}

describe('직접 고치지 않은 칸의 선택 영역', () => {
  it.each<[string, string, [number, number, 'forward' | 'backward'], [number, number], string]>([
    ['일부, 앞에서 뒤로', 'WXYZ', [1, 3, 'forward'], [1, 3], 'WQZ'],
    ['일부, 뒤에서 앞으로', 'WXYZ', [1, 3, 'backward'], [1, 3], 'WQZ'],
    ['일부, 새 값이 더 짧음', 'WX', [1, 3, 'backward'], [1, 2], 'WQ'],
    ['전체, 새 값이 더 긺', 'VWXYZ', [0, 4, 'backward'], [0, 5], 'Q'],
    ['전체, 새 값이 더 짧음', 'WX', [0, 4, 'forward'], [0, 2], 'Q'],
  ])('최신 값으로 바뀌어도 선택 구간과 방향을 지키고 친 글자가 그 자리를 대신한다 (%s)', async (_name, latestPrefix, [start, end, direction], expected, typed) => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    const latest = await requestLatest(server, user);
    input('prefix').focus();
    input('prefix').setSelectionRange(start, end, direction);
    await latest.ok(list('2026-12-31', { prefix: latestPrefix, version: 2 }));
    expect(input('prefix')).toHaveValue(latestPrefix);
    expect(input('prefix')).toHaveFocus();
    expect(selection(input('prefix'))).toEqual([...expected, direction]);
    await user.keyboard('Q');
    expect(input('prefix')).toHaveValue(typed);
    expect(field('separator')).toHaveValue('_');
  });

  it('커서만 둔 칸은 같은 위치에 커서를 둔다', async () => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    const latest = await requestLatest(server, user);
    input('prefix').focus();
    input('prefix').setSelectionRange(1, 1);
    await latest.ok(list('2026-12-31', { prefix: 'WXYZ', version: 2 }));
    expect(selection(input('prefix')).slice(0, 2)).toEqual([1, 1]);
    await user.keyboard('Q');
    expect(input('prefix')).toHaveValue('WQXYZ');
  });

  it('시작값 전체를 선택하고 기다린 뒤 20을 치면 최신 값에 이어 붙지 않는다', async () => {
    const { server, user } = await openEdited();
    const latest = await requestLatest(server, user);
    input('start').focus();
    input('start').select();
    await latest.ok(NEXT);
    expect(input('start')).toHaveValue('12');
    expect(selection(input('start')).slice(0, 2)).toEqual([0, 2]);
    await user.keyboard('20');
    expect(input('start')).toHaveValue('20');
    expect(field('preview')).toHaveTextContent('NEW_20261231_0020');
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });

  it('기다리는 동안 다른 칸으로 옮기면 마지막 칸의 선택만 따른다', async () => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    const latest = await requestLatest(server, user);
    input('prefix').focus();
    input('prefix').setSelectionRange(1, 3);
    input('start').focus();
    input('start').select();
    await latest.ok(list('2026-12-31', { prefix: 'WXYZ', startValue: 12, version: 2 }));
    expect(input('start')).toHaveFocus();
    expect(selection(input('start')).slice(0, 2)).toEqual([0, 2]);
    await user.keyboard('20');
    expect(input('start')).toHaveValue('20');
    expect(input('prefix')).toHaveValue('WXYZ');
  });

  it('조회가 실패하면 선택을 그대로 두고 재시도가 성공하면 새로 고른 선택을 따른다', async () => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    const latest = await requestLatest(server, user);
    input('prefix').focus();
    input('prefix').setSelectionRange(0, 2, 'backward');
    await latest.fail();
    expect(input('prefix')).toHaveFocus();
    expect(selection(input('prefix'))).toEqual([0, 2, 'backward']);
    const retry = server.hold();
    await user.click(field('load-latest'));
    input('prefix').focus();
    input('prefix').setSelectionRange(1, 3, 'backward');
    await retry.ok(list('2026-12-31', { prefix: 'WXYZ', version: 2 }));
    expect(selection(input('prefix'))).toEqual([1, 3, 'backward']);
  });

  it('비운 칸은 빈 값과 커서를 유지하고 기다리는 동안 친 글자도 지킨다', async () => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    await user.clear(input('prefix'));
    // 빈 접두사로는 저장할 수 없으므로 충돌 뒤에 비운다.
    await user.type(input('prefix'), 'M');
    const latest = await requestLatest(server, user);
    await user.clear(input('prefix'));
    await latest.ok(list('2026-12-31', { prefix: 'WXYZ', version: 2 }));
    expect(input('prefix')).toHaveValue('');
    expect(selection(input('prefix')).slice(0, 2)).toEqual([0, 0]);
    await user.keyboard('MINE');
    expect(input('prefix')).toHaveValue('MINE');
  });

  it.each(['active', 'date'])('글자 선택이 없는 %s 칸에서도 초점을 지키고 최신 값을 보여 준다', async (name) => {
    const { server, user } = await openEdited();
    const latest = await requestLatest(server, user);
    field(name).focus();
    await latest.ok(list('2026-12-31', { active: false, datePattern: 'NONE', version: 2, nextValues: {} }));
    expect(field(name)).toHaveFocus();
    expect(input('active')).not.toBeChecked();
    expect(field('date')).toHaveValue('NONE');
  });

  it('다시 연 창에서 고른 선택은 이전 창의 늦은 응답이 건드리지 않는다', async () => {
    const { server, user } = await openEdited({ prefix: 'ABCD' });
    const late = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    input('prefix').focus();
    input('prefix').setSelectionRange(1, 3, 'backward');
    await late.ok(list('2026-12-31', { prefix: 'WXYZ', version: 2 }));
    expect(input('prefix')).toHaveValue('ABCD');
    expect(selection(input('prefix'))).toEqual([1, 3, 'backward']);
  });
});

describe('기준으로 쓸 수 없는 최신 응답', () => {
  // 서버에는 규칙 삭제가 없고 업무일은 필수라 정상 계약에서는 오지 않는다. 방어 동작만 확인하는 합성 응답이다.
  const broken: Array<[string, NumberingRuleList]> = [
    ['규칙 없음', { businessDate: '2026-12-31', items: [rule({ id: 'r2', targetType: 'ECO', version: 5 })] }],
    ['업무일 없음', { items: NEXT.items } as unknown as NumberingRuleList],
  ];
  it.each(broken)('성공으로 알리지 않고 충돌과 기준을 유지한 채 다시 읽을 수 있다 (%s)', async (_name, body) => {
    const { server, user } = await openEdited();
    const latest = await requestLatest(server, user);
    await latest.ok(body);
    expect(screen.queryByTestId('numbering-latest')).not.toBeInTheDocument();
    expect(field('load-latest')).toBeInTheDocument();
    expect(within(modal()).getAllByRole('alert')).toHaveLength(2);
    expect(field('editor-messages')).toHaveFocus();
    expect(field('preview')).toHaveTextContent('NEW_20261230_0007');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-30');
    await user.click(field('submit'));
    expect(server.writes()).toHaveLength(1);

    const retry = server.hold();
    await user.click(field('load-latest'));
    await retry.ok(NEXT);
    expect(field('latest')).toBeInTheDocument();
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expect(field('preview')).toHaveTextContent('NEW_20261231_0012');
    expect(server.writes()).toHaveLength(1);
    await user.click(field('submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(2));
    expect(server.writes()[1].ifMatch).toBe('"2"');
    expect(server.writes()[1].body).toMatchObject({ separator: '_', startValue: 12 });
    expect(server.issued()).toHaveLength(0);
  });
});

describe('서버 계약에 맞는 기간과 순번', () => {
  /** 지난 기간의 순번은 응답에서 빠지고, 이어지는 기간의 순번은 줄지 않는다. [이름, 처음, 최신, 처음 미리보기, 최신 미리보기] */
  const cases: Array<[string, NumberingRuleList, NumberingRuleList, string, string]> = [
    ['같은 버전·업무일에 순번만 증가', OLD, list('2026-12-30', { nextValues: { yyyyMMdd: 9 } }), 'NEW-20261230-0007', 'NEW-20261230-0009'],
    ['같은 달은 순번을 이어 감', list('2026-12-30', { datePattern: 'yyyyMM', nextValues: { yyyyMM: 7 } }), list('2026-12-31', { datePattern: 'yyyyMM', nextValues: { yyyyMM: 9 } }), 'NEW-202612-0007', 'NEW-202612-0009'],
    ['같은 해의 달 변경은 연 순번을 이어 감', list('2026-11-30', { datePattern: 'yyyy', nextValues: { yyyy: 7 } }), list('2026-12-01', { datePattern: 'yyyy', nextValues: { yyyy: 9 } }), 'NEW-2026-0007', 'NEW-2026-0009'],
    ['날짜 없는 규칙은 해가 바뀌어도 이어 감', list('2026-12-31', { datePattern: 'NONE', nextValues: { NONE: 7 } }), list('2027-01-01', { datePattern: 'NONE', nextValues: { NONE: 9 } }), 'NEW-0007', 'NEW-0009'],
    ['해가 바뀐 월 규칙은 시작값부터', list('2026-12-31', { datePattern: 'yyyyMM', nextValues: { yyyyMM: 7 } }), list('2027-01-01', { datePattern: 'yyyyMM', nextValues: {} }), 'NEW-202612-0007', 'NEW-202701-0001'],
    ['이미 발급한 순번보다 낮은 시작값', OLD, list('2026-12-30', { version: 2, startValue: 5, nextValues: { yyyyMMdd: 9 } }), 'NEW-20261230-0007', 'NEW-20261230-0009'],
    ['이미 발급한 순번보다 높은 시작값', OLD, list('2026-12-30', { version: 2, startValue: 12, nextValues: { yyyyMMdd: 9 } }), 'NEW-20261230-0007', 'NEW-20261230-0012'],
    ['자릿수를 넘은 순번이 새 기간에 다시 시작', list('2026-12-30', { seqDigits: 1, nextNumber: null, nextValues: { yyyyMMdd: 10 } }), list('2026-12-31', { seqDigits: 1, nextValues: {} }), '발급할 수 없습니다', 'NEW-20261231-1'],
    ['마지막 순번까지 발급', list('2026-12-30', { seqDigits: 1, nextValues: { yyyyMMdd: 9 } }), list('2026-12-30', { seqDigits: 1, nextNumber: null, nextValues: { yyyyMMdd: 10 } }), 'NEW-20261230-9', '발급할 수 없습니다'],
  ];
  it.each(cases)('직접 읽은 한 응답의 값으로 바꾸고 이전 창의 응답은 섞지 않는다 (%s)', async (_name, old, next, before, after) => {
    const { server, user } = await openPage(old);
    await user.click(field('edit-r1'));
    const late = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('edit-r1'));
    await late.ok(next);
    expect(field('preview')).toHaveTextContent(before);
    expect(modal()).toHaveTextContent(`업무 기준일 ${old.businessDate}`);
    const latest = await requestLatestUnsent(server, user);
    await latest.ok(next);
    expect(field('preview')).toHaveTextContent(after);
    expect(modal()).toHaveTextContent(`업무 기준일 ${next.businessDate}`);
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });

  it('달이 바뀐 응답의 형식별 순번을 모두 함께 쓴다', async () => {
    const { server, user } = await openPage(list('2026-11-30', { datePattern: 'yyyyMM', nextValues: { NONE: 3, yyyy: 40, yyyyMM: 7, yyyyMMdd: 5 } }));
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await latest.ok(list('2026-12-01', { datePattern: 'yyyyMM', nextValues: { NONE: 3, yyyy: 41 } }));
    for (const [pattern, expected] of [['yyyyMM', 'NEW-202612-0001'], ['yyyyMMdd', 'NEW-20261201-0001'], ['yyyy', 'NEW-2026-0041'], ['NONE', 'NEW-0003']]) {
      await user.selectOptions(field('date'), pattern);
      expect(field('preview')).toHaveTextContent(expected);
    }
    expect(server.issued()).toHaveLength(0);
  });
});

describe('추가 창과 상태 안내', () => {
  it('추가 창은 열 때의 업무일과 자체 시작값을 지키고 다음에 열 때 최신 업무일을 쓴다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const late = await requestLatest(server, user);
    await user.keyboard('{Escape}');
    await user.click(field('create-btn'));
    await user.type(field('prefix'), 'ADD');
    await user.selectOptions(field('date'), 'yyyyMMdd');
    input('prefix').setSelectionRange(1, 2);
    input('prefix').focus();
    await late.ok(NEXT);
    expect(field('row-r1')).toHaveTextContent('NEW-20261231-0012');
    expect(field('preview')).toHaveTextContent('ADD-20261230-0001');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-30');
    expect(field('start')).toHaveValue('1');
    expect(input('prefix')).toHaveFocus();
    expect(selection(input('prefix')).slice(0, 2)).toEqual([1, 2]);
    expect(field('editor-messages')).toBeEmptyDOMElement();
    await user.keyboard('{Escape}');
    await user.click(field('create-btn'));
    await user.type(field('prefix'), 'ADD');
    await user.selectOptions(field('date'), 'yyyyMMdd');
    expect(field('preview')).toHaveTextContent('ADD-20261231-0001');
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });

  it.each(['실패', '성공'])('창의 빈 곳을 눌러 대화상자에 있는 초점은 옮기지 않고 상태를 알린다 (%s)', async (result) => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await user.click(within(modal()).getByRole('heading'));
    const dialog = document.activeElement as HTMLElement;
    expect(dialog).toHaveAttribute('tabindex', '-1');
    expect(modal()).toContainElement(dialog);
    expect(dialog).toContainElement(field('editor-messages'));
    await (result === '성공' ? latest.ok(NEXT) : latest.fail());
    expect(dialog).toHaveFocus();
    if (result === '성공') expect(within(modal()).getByRole('status')).toHaveTextContent('최신 상태를 불러왔습니다');
    else expect(within(modal()).getAllByRole('alert').at(-1)).toHaveTextContent('HTTP 500');
    await user.tab();
    expect(dialog).not.toHaveFocus();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('재시도 버튼이 사라져 초점을 잃으면 안내로 옮기고 키보드로 이어 간다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await latest.fail();
    const retry = server.hold();
    await user.tab();
    expect(field('load-latest')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(field('editor-messages')).toHaveFocus();
    expect(within(modal()).getByRole('status')).toHaveTextContent('최신 상태를 불러오는 중입니다');
    await retry.ok(NEXT);
    expect(field('editor-messages')).toHaveFocus();
    await user.tab();
    expect(field('prefix')).toHaveFocus();
  });
});

describe('다른 행으로 옮겨 저장', () => {
  const doc = (over: Partial<NumberingRule> = {}) =>
    rule({ id: 'r2', targetType: 'DOCUMENT', prefix: 'DOC', version: 4, nextNumber: 'DOC-20261230-0003', nextValues: { yyyyMMdd: 3 }, ...over });
  const before: NumberingRuleList = { businessDate: '2026-12-30', items: [rule(), doc()] };
  // 두 행이 모두 바뀐 다음 날의 목록. 값과 버전이 달라 행이 섞이면 드러난다.
  const after: NumberingRuleList = {
    businessDate: '2026-12-31',
    items: [NEXT.items[0], doc({ prefix: 'DOCX', version: 5, startValue: 30, nextNumber: 'DOCX-20261231-0030', nextValues: {} })],
  };
  const path = (id: string) => `/admin/numbering-rules/${id}`;
  const sent = (server: FakeServer) => server.writes().map((c) => [c.method, c.apiPath, c.ifMatch]);

  it('충돌 뒤 자동으로 다시 읽은 목록에서 다른 행을 바로 열면 그 행의 최신 값과 버전으로 한 번만 저장한다', async () => {
    const { server, user } = await openPage(before);
    await user.click(field('edit-r1'));
    await user.selectOptions(field('separator'), '.');
    server.nextWrite = () => apiErrorResponse(409, 'STALE_VERSION');
    const reload = server.hold();
    await user.click(field('submit'));
    await screen.findByTestId('numbering-load-latest');
    await user.keyboard('{Escape}');
    await reload.ok(after);
    await user.click(field('edit-r2'));
    expect(field('identity')).toHaveTextContent('문서');
    expect(field('prefix')).toHaveValue('DOCX');
    expect(field('separator')).toHaveValue('-');
    expect(field('start')).toHaveValue('30');
    expect(field('preview')).toHaveTextContent('DOCX-20261231-0030');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-31');
    expect(field('editor-messages')).toBeEmptyDOMElement();
    expect(server.writes()).toHaveLength(1);

    await user.selectOptions(field('separator'), '_');
    server.nextWrite = () => jsonResponse(doc({ ...after.items[1], separator: '_', version: 6 }));
    await user.click(field('submit'));
    await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
    await settle();
    expect(sent(server)).toEqual([['PUT', path('r1'), '"1"'], ['PUT', path('r2'), '"5"']]);
    expect(server.writes()[1].body).toEqual({ prefix: 'DOCX', datePattern: 'yyyyMMdd', separator: '_', seqDigits: 4, startValue: 30, active: true });
    expect(server.issued()).toHaveLength(0);
  });

  it.each(['자동 목록 조회', '직접 최신 조회'])('이전 행의 응답이 늦게 와도 먼저 연 다른 행은 열 때의 값과 버전으로 한 번만 저장한다 (%s)', async (kind) => {
    const { server, user } = await openPage(before);
    await user.click(field('edit-r1'));
    let late: ReturnType<FakeServer['hold']>;
    if (kind === '직접 최신 조회') late = await requestLatest(server, user);
    else {
      server.nextWrite = () => apiErrorResponse(409, 'STALE_VERSION');
      late = server.hold();
      await user.click(field('submit'));
      await screen.findByTestId('numbering-load-latest');
    }
    await user.keyboard('{Escape}');
    await user.click(field('edit-r2'));
    await user.selectOptions(field('separator'), '_');
    await late.ok(after);
    expect(field('row-r2')).toHaveTextContent('DOCX-20261231-0030');
    expect(field('identity')).toHaveTextContent('문서');
    expect(field('prefix')).toHaveValue('DOC');
    expect(field('start')).toHaveValue('1');
    expect(field('preview')).toHaveTextContent('DOC_20261230_0003');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-30');
    expect(server.writes()).toHaveLength(1);

    // 늦은 목록에서 이 행의 새 버전을 이미 확인했으므로 이전 버전을 보내지 않고, 창의 값과 미리보기도 그대로 둔다.
    const latest = await requestLatestUnsent(server, user);
    expect(sent(server)).toEqual([['PUT', path('r1'), '"1"']]);
    expect(field('identity')).toHaveTextContent('문서');
    expect(field('prefix')).toHaveValue('DOC');
    expect(field('date')).toHaveValue('yyyyMMdd');
    expect(field('separator')).toHaveValue('_');
    expect(field('digits')).toHaveValue('4');
    expect(field('start')).toHaveValue('1');
    expect(field('active')).toBeChecked();
    expect(field('preview')).toHaveTextContent('DOC_20261230_0003');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-30');

    // 직접 읽은 뒤에는 고친 구분자만 남기고 그 행의 최신 값과 버전으로 한 번만 저장한다.
    await latest.ok(after);
    expect(field('identity')).toHaveTextContent('문서');
    expect(field('prefix')).toHaveValue('DOCX');
    expect(field('separator')).toHaveValue('_');
    expect(field('start')).toHaveValue('30');
    expect(field('preview')).toHaveTextContent('DOCX_20261231_0030');
    expect(modal()).toHaveTextContent('업무 기준일 2026-12-31');
    expect(server.writes()).toHaveLength(1);
    server.nextWrite = () => jsonResponse(doc({ ...after.items[1], separator: '_', version: 6 }));
    await user.click(field('submit'));
    await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
    await settle();
    expect(sent(server)).toEqual([['PUT', path('r1'), '"1"'], ['PUT', path('r2'), '"5"']]);
    expect(server.writes()[1].body).toEqual({ prefix: 'DOCX', datePattern: 'yyyyMMdd', separator: '_', seqDigits: 4, startValue: 30, active: true });
    expect(server.issued()).toHaveLength(0);
  });
});

/**
 * 응답을 act 밖에서 보내고, 목록 행이 새 값으로 커밋된 직후 passive effect가 돌기 전에 `interrupt`를 실행한다.
 * act는 effect를 미리 비우므로 쓰지 않는다.
 */
async function interruptAfterCommit(send: () => void, committed: () => boolean, interrupt: () => void) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    let observer!: MutationObserver;
    await new Promise<void>((resolve, reject) => {
      observer = new MutationObserver(() => {
        if (!committed()) return;
        observer.disconnect();
        try {
          // 조회 중 표시가 남아 있으면 응답을 처리하는 effect가 아직 돌지 않은 것이다.
          expect(modal()).toHaveTextContent('최신 상태를 불러오는 중입니다');
          interrupt();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      send();
    });
    await new Promise((r) => setTimeout(r, 40));
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  }
  await settle();
}

const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

describe('최신 응답이 화면에 반영된 직후의 닫기', () => {
  it.each<[string, () => void]>([
    ['Escape', escape],
    ['머리의 닫기 버튼', () => within(modal()).getByRole('button', { name: '모달 닫기' }).click()],
    ['아래의 닫기 버튼', () => within(modal()).getByRole('button', { name: '닫기' }).click()],
  ])('effect보다 먼저 닫은 창은 닫힌 채 남고 초점은 연 버튼에 있다 (%s)', async (_name, close) => {
    const { server, user } = await openEdited();
    const latest = await requestLatest(server, user);
    await interruptAfterCommit(() => latest.send(NEXT), () => field('row-r1').textContent!.includes('NEW-20261231-0012'), close);
    expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument();
    expect(field('edit-r1')).toHaveFocus();
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });

  const other = rule({ id: 'r2', targetType: 'ECO', prefix: 'ECO', version: 5, nextValues: { yyyyMMdd: 3 } });
  const two: NumberingRuleList = { businessDate: '2026-12-30', items: [rule(), other] };
  it.each<[string, NumberingRuleList]>([
    ['성공', { businessDate: '2026-12-31', items: [NEXT.items[0], other] }],
    ['규칙 없음', { businessDate: '2026-12-31', items: [other] }],
  ])('effect보다 먼저 닫고 다른 행을 열면 이전 창의 응답이 새 창을 바꾸지 않는다 (%s)', async (_name, body) => {
    const { server, user } = await openPage(two);
    await user.click(field('edit-r1'));
    const latest = await requestLatest(server, user);
    await interruptAfterCommit(
      () => latest.send(body),
      () => modal().ownerDocument.body.textContent!.includes('2026-12-31'),
      () => {
        escape();
        field('edit-r2').click();
      },
    );
    expect(field('identity')).toHaveTextContent('ECO');
    expect(field('prefix')).toHaveValue('ECO');
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expect(server.writes()).toHaveLength(1);
    expect(server.issued()).toHaveLength(0);
  });
});
