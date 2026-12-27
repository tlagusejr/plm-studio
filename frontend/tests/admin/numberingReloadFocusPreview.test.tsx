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
      const latest = await requestLatest(server, user);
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

    const latest = await requestLatest(server, user);
    expect(server.writes().at(-1)!.ifMatch).toBe('"1"');
    await latest.ok(next);
    expect(field('preview')).toHaveTextContent(after.replaceAll('-', '_'));
    expect(modal()).toHaveTextContent(`업무 기준일 ${nextDay}`);
    expect(field('start')).toHaveValue('12');
    expect(field('separator')).toHaveValue('_');
    await user.click(field('submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(3));
    expect(server.writes()[2].ifMatch).toBe('"2"');
    expect(server.writes()[2].body).toMatchObject({ separator: '_', startValue: 12 });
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
    const own = await requestLatest(server, user);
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
