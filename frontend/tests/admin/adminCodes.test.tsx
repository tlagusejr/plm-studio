import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CodeGroup, CodeItem } from '../../src/api/codes';
import type { Audit } from '../../src/api/types';
import { apiErrorResponse, jsonResponse, stubFetch } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';
import { FakeAdminServer, type AdminCall } from './adminHarness';

const group = (code: string, over: Partial<CodeGroup> = {}): CodeGroup => ({
  code, nameKo: `그룹 ${code}`, nameEn: `Group ${code}`, description: null, systemLocked: false, active: true, version: 0, ...over,
});
const item = (groupCode: string, code: string, sortOrder: number, over: Partial<CodeItem> = {}): CodeItem => ({
  id: `id-${code}`, groupCode, code, nameKo: `이름 ${code}`, nameEn: `Name ${code}`, sortOrder, extraJson: null, active: true, version: 0, ...over,
});

/** AdminCodeController의 계약대로 답하는 서버 대역. */
class FakeCodeServer {
  groups = [group('COLOR'), group('DOC_TYPE', { systemLocked: true })];
  items = [item('COLOR', 'RED', 10), item('COLOR', 'BLUE', 20, { active: false, version: 4 }), item('DOC_TYPE', 'DRAWING', 10)];
  calls: AdminCall[] = [];
  private overrides: Array<{ method: string; path: RegExp; take: (respond: () => Response) => Promise<Response> }> = [];

  install(): this {
    stubFetch(
      (req) => {
        const call = { method: req.method, path: req.apiPath, user: req.demoUser, ifMatch: req.ifMatch, body: req.body };
        this.calls.push(call);
        const index = this.overrides.findIndex((o) => o.method === call.method && o.path.test(call.path));
        if (index >= 0) return this.overrides.splice(index, 1)[0].take(() => this.respond(call));
        return this.respond(call);
      },
      { users: false },
    );
    return this;
  }
  failNext(method: string, path: RegExp, status: number, code: string) {
    this.overrides.push({ method, path, take: () => Promise.resolve(apiErrorResponse(status, code)) });
  }
  /** 취소 신호를 무시하므로 늦은 응답이 실제로 화면까지 간다. 내용은 요청이 온 때의 값이다. */
  hold(method: string, path: RegExp) {
    let finish: (() => void) | null = null;
    this.overrides.push({
      method,
      path,
      take: (respond) => {
        const early = respond();
        return new Promise((resolve) => (finish = () => resolve(early)));
      },
    });
    return {
      arrived: () => finish !== null,
      release: async () => {
        finish!();
        await settle();
      },
    };
  }
  writes = () => this.calls.filter((c) => c.method !== 'GET');
  codeCalls = () => this.calls.filter((c) => c.path.startsWith('/admin/code-groups'));
  changeItem(code: string, over: Partial<CodeItem>) {
    this.items = this.items.map((i) => (i.code === code ? { ...i, ...over, version: i.version + 1 } : i));
    return this.items.find((i) => i.code === code)!;
  }

  private respond({ method, path, user, ifMatch, body }: AdminCall): Response {
    const users = ['admin', 'admin2', 'pm'].map((login) => ({
      id: `u-${login}`, login, displayName: login, systemRole: login === 'pm' ? 'USER' : 'ADMIN',
    }));
    if (path === '/demo/users') return jsonResponse({ items: users, inactiveItems: [] });
    const me = users.find((u) => u.login === user);
    if (!me) return apiErrorResponse(401, 'UNAUTHENTICATED');
    if (path === '/me') return jsonResponse(me);
    const [, , , groupCode, section, itemId] = path.split('/');
    if (!path.startsWith('/admin/code-groups')) return jsonResponse({ items: [], projects: [] });
    if (me.systemRole !== 'ADMIN') return apiErrorResponse(403, 'FORBIDDEN');
    const stale = (version: number) => ifMatch !== `"${version}"`;
    if (!groupCode) {
      if (method === 'GET') return jsonResponse({ items: this.groups });
      if (this.groups.some((g) => g.code === body.code)) return apiErrorResponse(409, 'DUPLICATE', '이미 있는 코드입니다.');
      const created = group(body.code, body);
      this.groups = [...this.groups, created];
      return jsonResponse(created, 201);
    }
    const target = this.groups.find((g) => g.code === groupCode);
    if (!target) return apiErrorResponse(404, 'NOT_FOUND');
    if (!section) {
      if (stale(target.version)) return apiErrorResponse(409, 'STALE_VERSION');
      const saved = { ...target, ...body, version: target.version + 1 };
      this.groups = this.groups.map((g) => (g === target ? saved : g));
      return jsonResponse(saved);
    }
    if (!itemId) {
      if (method === 'GET') {
        return jsonResponse({ items: this.items.filter((i) => i.groupCode === groupCode).sort((a, b) => a.sortOrder - b.sortOrder) });
      }
      const created = item(groupCode, body.code, body.sortOrder, body);
      this.items = [...this.items, created];
      return jsonResponse(created, 201);
    }
    const found = this.items.find((i) => i.id === itemId)!;
    if (stale(found.version)) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    return jsonResponse(this.changeItem(found.code, body));
  }
}

async function openCodes(server = new FakeCodeServer()) {
  server.install();
  renderApp('/admin/codes', 'admin');
  await screen.findByTestId('code-item-row-RED');
  return { server, user: userEvent.setup() };
}
const rowCodes = () => screen.getAllByTestId(/^code-item-row-/).map((r) => r.getAttribute('data-testid')!.replace('code-item-row-', ''));
const field = (name: string) => screen.getByTestId(`code-editor-${name}`) as HTMLInputElement;
async function fill(user: ReturnType<typeof userEvent.setup>, name: string, value: string) {
  await user.clear(field(name));
  if (value) await user.click(field(name)).then(() => user.paste(value));
}

describe('공통 코드 화면', () => {
  it('CODES-01 ADMIN이 아니면 접근을 막고 공통 코드 요청을 보내지 않는다', async () => {
    const server = new FakeCodeServer().install();
    renderApp('/admin/codes', 'pm');
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
    await settle();
    expect(server.codeCalls()).toEqual([]);
  });

  it('CODES-02 첫 그룹의 항목을 순서대로 보이고, 고른 그룹으로 바꾼다', async () => {
    const { user } = await openCodes();
    expect(rowCodes()).toEqual(['RED', 'BLUE']);
    expect(within(screen.getByTestId('code-item-row-BLUE')).getByText('비활성')).toBeInTheDocument();
    expect(screen.getByTestId('code-group-COLOR')).toHaveAttribute('aria-current', 'true');

    await user.click(screen.getByTestId('code-group-DOC_TYPE'));
    expect(await screen.findByTestId('code-item-row-DRAWING')).toBeInTheDocument();
    expect(rowCodes()).toEqual(['DRAWING']);
    expect(screen.getByTestId('code-group-toggle-btn')).toBeDisabled();
    expect(screen.getByTestId('code-group-toggle-btn')).toHaveAttribute('title', '시스템 그룹은 비활성화할 수 없습니다.');
  });

  it('CODES-03 항목을 추가하면 정리한 값을 보내고 목록을 다시 읽는다. 잘못된 값은 보내지 않는다', async () => {
    const { server, user } = await openCodes();
    await user.click(screen.getByTestId('code-item-create-btn'));
    expect(field('sortOrder').value).toBe('30');
    const reject = async (name: string, bad: string, message: RegExp, good: string) => {
      await fill(user, name, bad);
      await user.click(screen.getByTestId('code-editor-submit'));
      expect(await screen.findByText(message)).toBeInTheDocument();
      await fill(user, name, good);
    };
    await reject('code', 'bad/code', /코드는 영문이나 숫자로/, ' green ');
    await reject('nameKo', ' ', /한국어 이름을 입력/, ' 초록 ');
    await reject('nameEn', '', /영어 이름을 입력/, 'Green');
    await reject('sortOrder', '1.5', /정수로 입력/, '15');
    await reject('extraJson', '{"hex":', /올바른 JSON/, '{"hex":"#0f0"}');
    expect(server.writes()).toEqual([]);

    await user.click(screen.getByTestId('code-editor-submit'));
    await waitFor(() => expect(rowCodes()).toEqual(['RED', 'GREEN', 'BLUE']));
    expect(server.writes()).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/admin/code-groups/COLOR/items',
        body: { code: 'GREEN', nameKo: '초록', nameEn: 'Green', sortOrder: 15, extraJson: '{"hex":"#0f0"}', active: true },
      }),
    ]);
    expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-notice')).toHaveTextContent('코드 항목 GREEN을(를) 추가했습니다.');
  });

  it('CODES-04 순서 수정과 재활성화는 화면에서 본 버전으로 보낸다', async () => {
    const { server, user } = await openCodes();
    await user.click(screen.getByTestId('code-item-edit-BLUE'));
    await fill(user, 'sortOrder', '5');
    await user.click(screen.getByTestId('code-editor-submit'));
    await waitFor(() => expect(rowCodes()).toEqual(['BLUE', 'RED']));
    await user.click(screen.getByTestId('code-item-toggle-BLUE'));
    await waitFor(() => expect(screen.getByTestId('code-item-toggle-BLUE')).toHaveTextContent('비활성화'));

    expect(server.writes().map((c) => [c.method, c.path, c.ifMatch, c.body.sortOrder, c.body.active])).toEqual([
      ['PUT', '/admin/code-groups/COLOR/items/id-BLUE', '"4"', 5, false],
      ['PUT', '/admin/code-groups/COLOR/items/id-BLUE', '"5"', 5, true],
    ]);
    // 목록을 다시 읽어도 누른 버튼에 초점이 남아 키보드로 이어서 쓸 수 있다.
    expect(screen.getByTestId('code-item-toggle-BLUE')).toHaveFocus();
  });

  it('CODES-05 수정 충돌은 자동으로 다시 보내지 않고, 최신 값을 읽어 고친 칸만 유지한다', async () => {
    const { server, user } = await openCodes();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    await fill(user, 'nameKo', '내 이름');
    server.changeItem('RED', { nameKo: '남의 이름', nameEn: 'Theirs' });
    await user.click(screen.getByTestId('code-editor-submit'));

    expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
    expect(screen.getByTestId('code-editor-submit')).toBeDisabled();
    expect(server.writes()).toHaveLength(1);
    await user.click(screen.getByTestId('stale-reload-btn'));
    expect(await screen.findByTestId('code-editor-latest')).toHaveTextContent('다른 사용자가 저장한 한국어 이름: 남의 이름');
    expect(field('nameKo').value).toBe('내 이름');
    expect(field('nameEn').value).toBe('Theirs');

    await user.click(screen.getByTestId('code-editor-submit'));
    await waitFor(() => expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument());
    expect(server.writes()[1]).toMatchObject({ ifMatch: '"1"', body: { nameKo: '내 이름', nameEn: 'Theirs' } });
  });

  it('CODES-06 목록에서 바꾸다 충돌하면 알리고, 다시 읽은 버전으로 저장할 수 있다', async () => {
    const { server, user } = await openCodes();
    server.changeItem('RED', { nameKo: '새 이름' });
    await user.click(screen.getByTestId('code-item-toggle-RED'));
    await user.click(await screen.findByTestId('stale-reload-btn'));
    expect(await screen.findByText('새 이름')).toBeInTheDocument();
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('code-item-toggle-RED'));
    await waitFor(() => expect(screen.getByTestId('code-item-toggle-RED')).toHaveTextContent('재활성화'));
    expect(server.writes().map((c) => [c.ifMatch, c.body.nameKo, c.body.active])).toEqual([
      ['"0"', '이름 RED', false],
      ['"1"', '새 이름', false],
    ]);
  });

  it('CODES-07 그룹을 바꾼 뒤 늦게 온 이전 그룹의 항목은 버린다', async () => {
    const { server, user } = await openCodes();
    const late = server.hold('GET', /\/DOC_TYPE\/items$/);
    await user.click(screen.getByTestId('code-group-DOC_TYPE'));
    await waitFor(() => expect(late.arrived()).toBe(true));
    expect(screen.queryByTestId('code-item-row-RED')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('code-group-COLOR'));
    await screen.findByTestId('code-item-row-RED');
    await late.release();
    expect(rowCodes()).toEqual(['RED', 'BLUE']);
  });

  it('CODES-08 사용자를 바꾼 뒤 늦게 온 이전 사용자의 저장 결과는 새 화면에 나타나지 않는다', async () => {
    const { server, user } = await openCodes();
    const late = server.hold('PUT', /\/id-RED$/);
    await user.click(screen.getByTestId('code-item-toggle-RED'));
    await waitFor(() => expect(late.arrived()).toBe(true));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'admin2');
    await waitFor(() => expect(server.calls.some((c) => c.user === 'admin2' && c.path.endsWith('/COLOR/items'))).toBe(true));
    await screen.findByTestId('code-item-row-RED');
    await late.release();
    expect(screen.getByTestId('code-notice')).toBeEmptyDOMElement();
    expect(server.codeCalls().slice(-1)[0].user).toBe('admin2');
  });

  it('CODES-09 그룹 코드가 겹치면 창에 알리고, 추가한 그룹을 고른 상태로 보여 준다', async () => {
    const { server, user } = await openCodes();
    await user.click(screen.getByTestId('code-group-create-btn'));
    await fill(user, 'code', 'color');
    await fill(user, 'nameKo', '크기');
    await fill(user, 'nameEn', 'Size');
    await user.click(screen.getByTestId('code-editor-submit'));
    expect(await screen.findByText('이미 있는 코드입니다.')).toBeInTheDocument();
    await fill(user, 'code', 'size');
    await user.click(screen.getByTestId('code-editor-submit'));

    await waitFor(() => expect(screen.getByTestId('code-group-SIZE')).toHaveAttribute('aria-current', 'true'));
    expect(await screen.findByText('등록된 코드 항목이 없습니다.')).toBeInTheDocument();
    expect(server.writes().map((c) => c.body.code)).toEqual(['COLOR', 'SIZE']);

    await user.click(screen.getByTestId('code-group-edit-btn'));
    expect(field('code')).toBeDisabled();
    await fill(user, 'description', '제품 크기');
    await user.click(screen.getByTestId('code-editor-submit'));
    expect(await screen.findByText('제품 크기')).toBeInTheDocument();
    await user.click(screen.getByTestId('code-group-toggle-btn'));
    expect(await screen.findByText('비활성 그룹의 코드는 다른 화면에서 조회되지 않습니다.')).toBeInTheDocument();
    expect(server.writes().slice(2).map((c) => [c.path, c.ifMatch, c.body.active])).toEqual([
      ['/admin/code-groups/SIZE', '"0"', true],
      ['/admin/code-groups/SIZE', '"1"', false],
    ]);
  });

  it('CODES-10 저장 중에는 창을 닫거나 두 번 보내지 않아 늦은 실패도 창에 보인다', async () => {
    const { server, user } = await openCodes();
    await user.click(screen.getByTestId('code-item-edit-RED'));
    server.changeItem('RED', {});
    const late = server.hold('PUT', /\/id-RED$/);
    await user.click(screen.getByTestId('code-editor-submit'));
    await waitFor(() => expect(late.arrived()).toBe(true));
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('code-editor-modal')).toBeInTheDocument();
    await late.release();
    expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
    expect(server.writes()).toHaveLength(1);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('code-editor-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-item-edit-RED')).toHaveFocus();
  });

  it('CODES-11 보는 중에 403을 받으면 화면을 닫고, 항목을 못 읽으면 다시 읽을 수 있다', async () => {
    const { server, user } = await openCodes();
    server.failNext('GET', /\/DOC_TYPE\/items$/, 500, 'INTERNAL_ERROR');
    await user.click(screen.getByTestId('code-group-DOC_TYPE'));
    await user.click(await screen.findByTestId('code-items-retry'));
    await screen.findByTestId('code-item-row-DRAWING');
    server.failNext('PUT', /\/id-DRAWING$/, 403, 'FORBIDDEN');
    await user.click(screen.getByTestId('code-item-toggle-DRAWING'));
    expect(await screen.findByTestId('admin-denied')).toBeInTheDocument();
  });

  it('CODES-12 변경 기록은 코드 그룹과 항목의 변경을 한국어로 보인다', async () => {
    const server = new FakeAdminServer();
    const audit = (id: string, action: string, entityType: string, entityId: string, afterState: string): Audit => ({
      id, actorId: 'id-admin', action, beforeState: null, afterState, occurredAt: '2026-12-26T01:02:03Z', traceId: null,
      subjectRef: { module: 'CORE', entityType, entityId, revisionId: null },
    });
    server.audit = [
      audit('c2', 'CODE_ITEM_DEACTIVATED', 'CODE_ITEM', 'some-uuid', 'COLOR/RED, sort=10, active=false, v1'),
      audit('c1', 'CODE_GROUP_CREATED', 'CODE_GROUP', 'COLOR', 'COLOR, active=true, v0'),
    ];
    server.install();
    renderApp('/admin/audit', 'admin');
    await screen.findByRole('region', { name: '변경 기록 표' });
    const cells = (id: string) =>
      within(screen.getByTestId(`admin-audit-row-${id}`)).getAllByRole('cell').slice(2).map((c) => c.textContent);
    expect(cells('c2')).toEqual(['코드 항목 (COLOR/RED)', '코드 항목 비활성화']);
    expect(cells('c1')).toEqual(['코드 그룹 (COLOR)', '코드 그룹 추가']);
  });
});
