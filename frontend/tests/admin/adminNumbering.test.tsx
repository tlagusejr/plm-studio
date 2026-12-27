import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { previewNumber, type NumberingFormat, type NumberingRule } from '../../src/api/numbering';
import type { Audit } from '../../src/api/types';
import { apiErrorResponse, jsonResponse, stubFetch, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';
import { FakeAdminServer } from './adminHarness';

const DATE = '2026-12-27';
const rule = (id: string, over: Partial<NumberingRule> = {}): NumberingRule => ({
  id, targetType: 'PART', scopeId: null, prefix: 'P', datePattern: 'yyyyMM', seqDigits: 4, startValue: 1, separator: '-',
  active: true, version: 0, nextNumber: 'P-202612-0001', nextValues: {}, ...over,
});

/** AdminNumberingController의 계약대로 답하는 서버 대역. */
class FakeNumberingServer {
  rules = [rule('r1', { nextNumber: 'P-202612-0008', nextValues: { yyyyMM: 8 } }), rule('r2', { targetType: 'ECO', scopeId: 's1', prefix: 'E', active: false, version: 3 })];
  calls: MockRequest[] = [];
  /** 다음 쓰기 한 번을 대신 답한다. */
  nextWrite: (() => Response | Promise<Response>) | null = null;
  scopesFail = false;

  install(): this {
    const users = ['admin', 'pm'].map((login) => ({ id: `u-${login}`, login, displayName: login, systemRole: login === 'pm' ? 'USER' as const : 'ADMIN' as const }));
    stubFetch((req) => {
      if (req.apiPath === '/pdm/scopes') {
        return this.scopesFail ? apiErrorResponse(500, 'INTERNAL_ERROR') : jsonResponse({ items: [{ id: 's1', code: 'PDM-1', name: '첫 범위' }] });
      }
      if (!req.apiPath.startsWith('/admin/numbering-rules')) return undefined;
      this.calls.push(req);
      if (req.method === 'GET') return jsonResponse({ businessDate: DATE, items: this.rules });
      const override = this.nextWrite;
      if (override) {
        this.nextWrite = null;
        return Promise.resolve(override());
      }
      if (req.method === 'POST') {
        this.rules = [...this.rules, rule('new', req.body)];
        return jsonResponse(this.rules.at(-1), 201);
      }
      const id = req.apiPath.split('/').at(-1);
      const found = this.rules.find((r) => r.id === id)!;
      if (req.ifMatch !== `"${found.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
      this.change(found.id, req.body);
      return jsonResponse(this.rules.find((r) => r.id === id));
    }, { users });
    return this;
  }
  change(id: string, over: Partial<NumberingRule>) {
    this.rules = this.rules.map((r) => (r.id === id ? { ...r, ...over, version: r.version + 1 } : r));
  }
  writes = () => this.calls.filter((c) => c.method !== 'GET');
}

async function openPage(server = new FakeNumberingServer()) {
  server.install();
  renderApp('/admin/numbering', 'admin');
  await screen.findByTestId('numbering-row-r1');
  return { server, user: userEvent.setup() };
}
const field = (name: string) => screen.getByTestId(`numbering-${name}`);
const set = async (user: ReturnType<typeof userEvent.setup>, name: string, value: string) => {
  await user.clear(field(name));
  await user.type(field(name), value);
};

afterEach(() => localStorage.removeItem('plm_studio_locale'));

describe('채번 번호 미리보기', () => {
  const base: NumberingFormat = { prefix: 'P', datePattern: 'NONE', seqDigits: 4, startValue: 1, separator: '-' };
  it.each<[string, Partial<NumberingFormat>, NumberingRule['nextValues'], string | null]>([
    ['날짜 없음', {}, {}, 'P-0001'],
    ['연월', { datePattern: 'yyyyMM' }, {}, 'P-202612-0001'],
    ['구분자 없음', { datePattern: 'yyyyMMdd', separator: '' }, {}, 'P202612270001'],
    ['시작값', { startValue: 2001 }, {}, 'P-2001'],
    ['발급한 다음 순번이 더 큼', { startValue: 5 }, { NONE: 9 }, 'P-0009'],
    ['다른 기간의 순번은 무관', { datePattern: 'yyyy' }, { NONE: 9 }, 'P-2026-0001'],
    ['자릿수 초과', { seqDigits: 1 }, { NONE: 10 }, null],
  ])('%s', (_name, over, nextValues, expected) => {
    expect(previewNumber({ ...base, ...over }, DATE, nextValues)).toBe(expected);
  });
});

describe('채번 규칙 화면', () => {
  it('비관리자에게는 관리자 API를 한 번도 부르지 않는다', async () => {
    const server = new FakeNumberingServer().install();
    renderApp('/admin/numbering', 'pm');
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
    await settle();
    expect(server.calls).toHaveLength(0);
  });

  it.each([
    ['ko', /이미 쓴 번호가 다시 나올 수 있으니 시작값을 확인하세요/, /지난 순번을 이어 갑니다/],
    ['en', /check the start value because a number already in use can come up again/, /continues the sequence of the same period/],
  ])('형식을 바꾸면 시작값부터, 되돌리면 지난 순번부터 미리 보고 시작값 확인을 안내한다 (%s)', async (lang, check, back) => {
    localStorage.setItem('plm_studio_locale', lang);
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    expect(field('date')).toHaveAccessibleDescription(check);
    expect(field('date')).toHaveAccessibleDescription(back);
    expect(field('date')).toHaveAccessibleDescription(/NONE → yyyyMM → NONE/);
    expect(field('date')).toHaveAccessibleDescription(/ALL.*409/);
    expect(field('preview')).toHaveTextContent('P-202612-0008');
    await user.selectOptions(field('date'), 'NONE');
    await set(user, 'prefix', 'P-202612');
    // 새 기간 키는 시작값부터 세므로 연월 규칙이 이미 쓴 번호와 같아진다.
    expect(field('preview')).toHaveTextContent('P-202612-0001');
    await user.selectOptions(field('date'), 'yyyyMM');
    await set(user, 'prefix', 'P');
    expect(field('preview')).toHaveTextContent('P-202612-0008');
    expect(server.writes()).toHaveLength(0);
  });

  it('NONE으로 돌아오면 기존 ALL 순번을 이어 가고 올린 시작값도 반영한다', async () => {
    const server = new FakeNumberingServer();
    server.rules[0] = rule('r1', { datePattern: 'NONE', nextNumber: 'P-0012', nextValues: { NONE: 12, yyyyMM: 3 } });
    const { user } = await openPage(server);
    await user.click(field('edit-r1'));
    await user.selectOptions(field('date'), 'yyyyMM');
    expect(field('preview')).toHaveTextContent('P-202612-0003');
    await user.selectOptions(field('date'), 'NONE');
    expect(field('preview')).toHaveTextContent('P-0012');
    await set(user, 'start', '20');
    expect(field('preview')).toHaveTextContent('P-0020');
    expect(server.writes()).toHaveLength(0);
  });

  it('범위와 다음 번호를 보여 주고 범위 규칙을 미리 본 대로 추가한다', async () => {
    const { server, user } = await openPage();
    expect(screen.getByTestId('numbering-row-r1')).toHaveTextContent('전역 (모든 범위)P-202612-0008');
    expect(screen.getByTestId('numbering-row-r2')).toHaveTextContent('첫 범위 (PDM-1)');
    await user.click(field('create-btn'));
    expect(field('preview')).toHaveTextContent('값을 바르게 입력하면');
    await user.selectOptions(field('target'), 'DOCUMENT');
    await user.selectOptions(field('scope'), 's1');
    await user.type(field('prefix'), 'DOC');
    await user.selectOptions(field('date'), 'yyyy');
    await user.selectOptions(field('separator'), '_');
    await set(user, 'start', '2001');
    expect(field('preview')).toHaveTextContent('DOC_2026_2001');
    expect(server.writes()).toHaveLength(0);
    await user.click(field('submit'));
    await waitFor(() => expect(screen.queryByTestId('numbering-editor-modal')).not.toBeInTheDocument());
    expect(server.writes()[0].body).toEqual({
      targetType: 'DOCUMENT', scopeId: 's1', prefix: 'DOC', datePattern: 'yyyy', separator: '_', seqDigits: 4, startValue: 2001, active: true,
    });
    expect(field('notice')).toHaveTextContent('추가했습니다');
    expect(await screen.findByTestId('numbering-row-new')).toBeInTheDocument();
  });

  it.each([
    ['prefix', 'p1', '접두사 형식'], ['prefix', '-P', '접두사 형식'], ['digits', '10', '자릿수는 1부터 9'], ['digits', '0', '자릿수는 1부터 9'],
    ['start', '0', '1부터 9999'], ['start', '10000', '1부터 9999'], ['start', '1.5', '1부터 9999'],
  ])('%s 값 %s은 보내지 않고 안내한다', async (name, value, message) => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    await set(user, name, value);
    await user.click(field('submit'));
    expect(within(field('editor-messages')).getByRole('alert')).toHaveTextContent(message);
    expect(server.writes()).toHaveLength(0);
  });

  it('수정은 대상과 범위를 보내지 않고 이미 발급한 순번과 자릿수 초과를 미리 보여 준다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    expect(screen.queryByTestId('numbering-target')).not.toBeInTheDocument();
    expect(field('identity')).toHaveTextContent('품목 · 전역');
    expect(field('preview')).toHaveTextContent('P-202612-0008');
    server.change('r1', { version: 0, nextValues: { yyyyMM: 10 } });
    await set(user, 'digits', '1');
    expect(field('preview')).toHaveTextContent('P-202612-8');
    await user.click(field('submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0].ifMatch).toBe('"0"');
    expect(server.writes()[0].body).toEqual({ prefix: 'P', datePattern: 'yyyyMM', separator: '-', seqDigits: 1, startValue: 1, active: true });
  });

  it('순번이 자릿수를 넘은 규칙은 목록과 미리보기에 발급할 수 없다고 알린다', async () => {
    const server = new FakeNumberingServer();
    server.change('r1', { seqDigits: 1, nextNumber: null, nextValues: { yyyyMM: 10 } });
    const { user } = await openPage(server);
    expect(field('row-r1')).toHaveTextContent('발급할 수 없습니다');
    await user.click(field('edit-r1'));
    expect(field('preview')).toHaveTextContent('발급할 수 없습니다');
    await set(user, 'digits', '2');
    expect(field('preview')).toHaveTextContent('P-202612-10');
  });

  it('충돌하면 고친 값만 남기고 최신 값과 버전으로 다시 저장한다', async () => {
    const { server, user } = await openPage();
    await user.click(field('edit-r1'));
    await set(user, 'prefix', 'MINE');
    server.change('r1', { prefix: 'THEIRS', separator: '.' });
    await user.click(field('submit'));
    const load = await screen.findByTestId('numbering-load-latest');
    await user.click(field('submit'));
    expect(server.writes()).toHaveLength(1);
    await user.click(load);
    const latest = await screen.findByTestId('numbering-latest');
    expect(latest).toHaveTextContent('접두사: THEIRS');
    expect(field('prefix')).toHaveValue('MINE');
    expect(field('separator')).toHaveValue('.');
    await user.click(field('submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(2));
    expect(server.writes()[1].ifMatch).toBe('"1"');
    expect(server.writes()[1].body).toMatchObject({ prefix: 'MINE', separator: '.' });
  });

  it('활성 규칙이 겹치면 목록을 다시 읽고 값을 바꾸지 않는다', async () => {
    const { server, user } = await openPage();
    server.nextWrite = () => apiErrorResponse(409, 'DUPLICATE');
    await user.click(field('toggle-r2'));
    expect(await screen.findByRole('alert')).toHaveTextContent('활성 규칙이 이미 있습니다');
    await waitFor(() => expect(server.calls.filter((c) => c.method === 'GET')).toHaveLength(2));
    expect(field('row-r2')).toHaveTextContent('비활성');
    await user.click(field('toggle-r2'));
    await waitFor(() => expect(field('notice')).toHaveTextContent('재활성화했습니다'));
    expect(server.writes()[1].body).toMatchObject({ active: true, prefix: 'E' });
    expect(server.writes()[1].ifMatch).toBe('"3"');
  });

  it('저장 결과를 모르면 창과 입력을 남기고 목록 확인을 안내한다', async () => {
    const { server, user } = await openPage();
    server.nextWrite = () => Promise.reject(new TypeError('Failed to fetch'));
    await user.click(field('edit-r1'));
    await set(user, 'prefix', 'KEEP');
    await user.click(field('submit'));
    expect(await screen.findByText(/저장 결과를 확인할 수 없습니다/)).toBeInTheDocument();
    expect(field('prefix')).toHaveValue('KEEP');
    expect(server.writes()).toHaveLength(1);
  });

  it('저장이 403이면 관리자 화면을 닫는다', async () => {
    const { server, user } = await openPage();
    server.nextWrite = () => apiErrorResponse(403, 'FORBIDDEN');
    await user.click(field('toggle-r1'));
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
  });

  it('범위 이름을 못 읽어도 규칙을 보여 준다', async () => {
    const server = new FakeNumberingServer();
    server.scopesFail = true;
    const { user } = await openPage(server);
    expect(await screen.findByText(/범위 이름을 읽지 못해/)).toBeInTheDocument();
    expect(field('row-r2')).toHaveTextContent('범위 s1');
    server.scopesFail = false;
    await user.click(field('scopes-retry'));
    await waitFor(() => expect(field('row-r2')).toHaveTextContent('첫 범위'));
  });

  it('영어로 전환하면 목록과 편집 창에 한국어가 남지 않는다', async () => {
    const { server, user } = await openPage();
    server.nextWrite = () => apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    await user.click(within(screen.getByTestId('language-toggle')).getByText('EN'));
    const korean = (el: HTMLElement) => el.textContent!.replaceAll('첫 범위', '').match(/\p{Script=Hangul}+/gu);
    const page = screen.getByTestId('admin-numbering-page');
    expect(page).toHaveAttribute('lang', 'en');
    expect(page).toHaveTextContent('Global (all scopes)');
    expect(korean(page)).toBeNull();
    await user.click(field('edit-r1'));
    await user.click(field('submit'));
    const modal = screen.getByTestId('numbering-editor-modal');
    expect(await within(modal).findByRole('alert')).toHaveTextContent('Another administrator changed this rule first');
    expect(modal).toHaveAttribute('lang', 'en');
    expect(korean(modal)).toBeNull();
    expect(within(modal).getByRole('button', { name: 'Close dialog' })).toBeInTheDocument();
  });

  it('변경 기록에 규칙 변경을 한국어로 보여 준다', async () => {
    const server = new FakeAdminServer();
    server.audit = ['CREATED', 'UPDATED', 'DEACTIVATED', 'REACTIVATED'].map((action, i) => ({
      id: `a${i}`, actorId: 'id-admin', action: `NUMBERING_RULE_${action}`, occurredAt: '2026-12-27T00:00:00Z', traceId: null,
      subjectRef: { module: 'CORE', entityType: 'NUMBERING_RULE', entityId: 'r1', revisionId: null },
      beforeState: null, afterState: i === 3 ? null : `PART, ${i === 0 ? 'GLOBAL' : 'SCOPE'}, active=true, v${i}`,
    }) as unknown as Audit);
    server.install();
    renderApp('/admin/audit', 'admin');
    expect(await screen.findByTestId('admin-audit-row-a0')).toHaveTextContent('채번 규칙 (품목, 전역)채번 규칙 추가');
    expect(screen.getByTestId('admin-audit-row-a1')).toHaveTextContent('채번 규칙 (품목, 범위별)채번 규칙 수정');
    expect(screen.getByTestId('admin-audit-row-a2')).toHaveTextContent('채번 규칙 비활성화');
    // #196 합류 뒤에는 변경 전후 값이 비어 올 수 있다.
    expect(screen.getByTestId('admin-audit-row-a3')).toHaveTextContent('채번 규칙 (r1)채번 규칙 재활성화');
  });
});
