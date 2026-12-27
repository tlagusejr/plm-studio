import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserWorkGroup, UserWorkItem } from '../../src/api/types';
import { renderApp, settle } from '../lateWriteHarness';
import { adminUser, FakeAdminServer } from './adminHarness';

const row = (login: string) => screen.getByTestId(`admin-user-row-${login}`);
const switcher = () => screen.getByTestId('demo-user-select');
const switcherLogins = () => [...(switcher() as HTMLSelectElement).options].map((o) => o.value);
const NO_WORK = '남은 일이 없습니다';

async function openUsers(server = new FakeAdminServer(), login = 'admin') {
  server.install();
  const app = renderApp('/admin/users', login);
  await screen.findByRole('region', { name: '사용자 표' });
  return { server, app, user: userEvent.setup() };
}

async function openManage(login: string, server?: FakeAdminServer) {
  const opened = await openUsers(server);
  await opened.user.click(screen.getByTestId(`admin-user-manage-${login}`));
  return { ...opened, modal: await screen.findByTestId('user-manage-modal') };
}

function items(count: number): UserWorkItem[] {
  return Array.from({ length: count }, (_, i) => ({
    subjectRef: { module: 'PDM', entityType: 'PART', entityId: `part-${i + 1}`, revisionId: null },
    scopeRef: { module: 'PDM', id: 'scope-1' },
    title: `P-00${i + 1} 품목`,
    context: 'SCOPE-1',
  }));
}
const group = (kind: UserWorkGroup['kind'], entity: string, total = 1): UserWorkGroup => {
  const [module, entityType] = entity.split('/');
  return { kind, module, entityType, total, samples: items(Math.min(total, 5)) };
};

describe('관리자 화면의 접근', () => {
  it('ADMIN-01 /me를 읽는 동안은 로딩만 보이고 관리자 요청과 메뉴가 없다', async () => {
    const server = new FakeAdminServer();
    const me = server.hold('GET', /^\/me$/);
    server.install();
    renderApp('/admin/users', 'admin');
    await settle();

    expect(screen.getByText('사용자 정보를 확인하는 중입니다...')).toBeInTheDocument();
    expect(server.adminCalls()).toEqual([]);
    expect(screen.queryByTestId('admin-nav')).not.toBeInTheDocument();

    await me.release();
    expect(await screen.findByRole('region', { name: '사용자 표' })).toBeInTheDocument();
    expect(within(screen.getByTestId('admin-nav')).getAllByRole('link').map((a) => a.textContent)).toEqual(['사용자', '변경 기록', '운영·모니터링', '캐시 관리', '공통 코드', '시스템 설정', '권한 매트릭스', '채번 규칙']);
  });

  it('ADMIN-02 /me가 실패하면 오류를 보이고 다시 시도할 수 있다', async () => {
    const server = new FakeAdminServer();
    server.failNext('GET', /^\/me$/, 500, 'INTERNAL_ERROR');
    server.install();
    renderApp('/admin/users', 'admin');

    expect(await screen.findByTestId('api-error-banner')).toBeInTheDocument();
    expect(server.adminCalls()).toEqual([]);
    await userEvent.setup().click(screen.getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByRole('region', { name: '사용자 표' })).toBeInTheDocument();
  });

  it.each(['/admin', '/admin/users', '/admin/audit'])('ADMIN-03 USER가 %s를 열면 안내만 보이고 관리자 요청이 없다', async (path) => {
    const server = new FakeAdminServer().install();
    const app = renderApp(path, 'pm');

    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await settle();
    expect(app.path()).toBe(path === '/admin' ? '/admin/users' : path);
    expect(within(screen.getByTestId('admin-denied')).getByRole('link')).toHaveAttribute('href', '/dashboard');
    expect(screen.queryByTestId('admin-nav')).not.toBeInTheDocument();
    expect(server.adminCalls()).toEqual([]);
  });

  it('ADMIN-04 ADMIN에서 USER로 바꾸는 순간에도 USER 이름으로 관리자 요청이 나가지 않는다', async () => {
    const { server, user } = await openUsers();
    const me = server.hold('GET', /^\/me$/);
    const before = server.adminCalls().length;

    await user.selectOptions(switcher(), 'pm');
    await settle();
    expect(screen.queryByRole('region', { name: '사용자 표' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-nav')).not.toBeInTheDocument();
    expect(server.adminCalls()).toHaveLength(before);

    await me.release();
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(server.adminCalls()).toHaveLength(before);
  });

  it('ADMIN-05 보는 중에 권한을 잃어 403이 오면 표와 창과 메뉴를 치우고 안내한다', async () => {
    const { server, user } = await openUsers();
    server.change('admin', { systemRole: 'USER' });

    await user.click(screen.getByTestId('admin-user-manage-kim'));
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '사용자 표' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('user-manage-modal')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('admin-nav')).not.toBeInTheDocument());

    // 다른 ADMIN으로 바꾸면 이전 거절이 남지 않는다.
    await user.selectOptions(switcher(), 'admin2');
    expect(await screen.findByRole('region', { name: '사용자 표' })).toBeInTheDocument();
  });

  it('ADMIN-07 403 뒤 /me를 다시 읽는 동안 표가 바로 사라지고, 다른 관리자 메뉴를 눌러도 요청이 없다', async () => {
    const { server, user } = await openUsers();
    server.change('admin', { systemRole: 'USER' });
    const me = server.hold('GET', /^\/me$/);
    await user.click(screen.getByTestId('admin-user-manage-kim'));
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await waitFor(() => expect(me.arrived()).toBe(true));
    expect(screen.queryByRole('region', { name: '사용자 표' })).not.toBeInTheDocument();

    const before = server.adminCalls().length;
    await user.click(within(screen.getByTestId('admin-nav')).getByRole('link', { name: '변경 기록' }));
    await settle();
    expect(screen.getByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await me.release();
    expect(screen.getByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(server.adminCalls()).toHaveLength(before);
  });

  it('ADMIN-08 403 뒤 새로 읽은 /me가 ADMIN이면 다른 메뉴는 열리고, 거절된 요청은 저절로 되풀이하지 않는다', async () => {
    const server = new FakeAdminServer();
    server.failNext('GET', /^\/admin\/users$/, 403, 'FORBIDDEN');
    server.install();
    renderApp('/admin/users', 'admin');
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    await settle();
    expect(server.adminCalls()).toHaveLength(1);
    const nav = within(screen.getByTestId('admin-nav'));
    await userEvent.setup().click(nav.getByRole('link', { name: '변경 기록' }));
    expect(await screen.findByText('변경 기록이 없습니다.')).toBeInTheDocument();
    await userEvent.setup().click(nav.getByRole('link', { name: '사용자' }));
    expect(await screen.findByRole('region', { name: '사용자 표' })).toBeInTheDocument();
    expect(screen.queryByText('관리자만 볼 수 있습니다')).not.toBeInTheDocument();
    expect(server.adminCalls().length).toBeLessThan(5);
  });

  it('ADMIN-09 전환 목록에 없는 ADMIN이 기본 사용자로 바뀌면, 이전 /me로 관리자 요청을 보내지 않는다', async () => {
    const server = new FakeAdminServer();
    const list = server.hold('GET', /^\/demo\/users$/);
    await openUsers(server);
    server.change('admin', { active: false });
    const me = server.hold('GET', /^\/me$/);
    await list.release();
    await waitFor(() => expect(me.arrived()).toBe(true));
    expect(switcher()).toHaveValue('pm');
    expect(screen.queryByRole('region', { name: '사용자 표' })).not.toBeInTheDocument();
    await me.release();
    expect(await screen.findByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(server.adminCalls().filter((c) => c.user !== 'admin')).toEqual([]);
  });

  it('ADMIN-06 모바일 메뉴도 ADMIN에게만 관리자 묶음을 보인다', async () => {
    const { user } = await openUsers();
    await user.click(screen.getByTestId('mobile-menu-button'));
    expect(within(screen.getByTestId('mobile-nav-drawer')).getByTestId('admin-nav')).toBeInTheDocument();

    await user.selectOptions(switcher(), 'pm');
    await screen.findByText('관리자만 볼 수 있습니다');
    await user.click(screen.getByTestId('mobile-menu-button'));
    expect(within(screen.getByTestId('mobile-nav-drawer')).queryByTestId('admin-nav')).not.toBeInTheDocument();
  });
});

describe('사용자 목록과 추가', () => {
  it('ADMIN-10 검색과 상태 선택은 받은 목록 안에서 한다', async () => {
    const { server, user } = await openUsers();
    const reads = server.adminCalls().length;
    expect(within(row('old')).getByText('비활성')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '비활성' }));
    expect(screen.getAllByTestId(/^admin-user-row-/)).toEqual([row('old')]);
    await user.click(screen.getByRole('button', { name: '활성' }));
    expect(screen.queryByTestId('admin-user-row-old')).not.toBeInTheDocument();
    await user.type(screen.getByTestId('admin-user-search'), 'KIM');
    expect(screen.getAllByTestId(/^admin-user-row-/)).toEqual([row('kim')]);
    await user.type(screen.getByTestId('admin-user-search'), 'x');
    expect(screen.getByText('조건에 맞는 사용자가 없습니다.')).toBeInTheDocument();
    expect(server.adminCalls()).toHaveLength(reads);
  });

  it('ADMIN-11 추가한 사용자가 새로고침 없이 목록과 전환 목록에 나온다', async () => {
    const { server, user } = await openUsers();
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), ' New.One ');
    await user.type(screen.getByTestId('admin-create-name'), '새 사람');
    await user.click(screen.getByTestId('admin-create-submit'));

    await waitFor(() => expect(switcherLogins()).toContain('new.one'));
    expect(row('new.one')).toHaveTextContent('새 사람');
    expect(screen.queryByTestId('user-create-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-user-notice')).toHaveTextContent('새 사람 (new.one)을(를) 추가했습니다.');
    expect(server.writes()).toMatchObject([
      { method: 'POST', path: '/admin/users', ifMatch: null, body: { login: 'new.one', displayName: '새 사람', systemRole: 'USER' } },
    ]);
  });

  it('ADMIN-12 형식이 틀리거나 이름이 비면 보내지 않고, ADMIN으로 추가하려면 확인해야 한다', async () => {
    const { server, user } = await openUsers();
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), '한글');
    await user.click(screen.getByTestId('admin-create-submit'));
    expect(screen.getByRole('alert')).toHaveTextContent('login은');
    await user.clear(screen.getByTestId('admin-create-login'));
    await user.type(screen.getByTestId('admin-create-login'), 'boss');
    await user.click(screen.getByTestId('admin-create-submit'));
    expect(screen.getByRole('alert')).toHaveTextContent('표시 이름을 입력하세요.');
    expect(server.writes()).toEqual([]);

    await user.type(screen.getByTestId('admin-create-name'), '새 관리자');
    await user.selectOptions(screen.getByTestId('admin-create-role'), 'ADMIN');
    expect(screen.getByTestId('admin-create-submit')).toBeDisabled();
    await user.click(screen.getByTestId('admin-grant-confirm'));
    await user.click(screen.getByTestId('admin-create-submit'));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
  });

  it('ADMIN-13 비활성 login과 겹치면 재활성화하라고 안내하고, 활성 login이면 서버 문구를 보인다', async () => {
    const server = new FakeAdminServer();
    const { user } = await openUsers(server);
    // 목록을 읽은 뒤 다른 관리자가 비활성화했어도 최신 목록으로 안내한다.
    server.change('kim', { active: false });
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), 'kim');
    await user.type(screen.getByTestId('admin-create-name'), '김');
    await user.click(screen.getByTestId('admin-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('kim을(를) 찾아 재활성화하세요.'));

    await user.clear(screen.getByTestId('admin-create-login'));
    await user.type(screen.getByTestId('admin-create-login'), 'pm');
    await user.click(screen.getByTestId('admin-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('이미 사용 중인 login입니다.'));
    expect(screen.getByRole('alert')).not.toHaveTextContent('재활성화');
  });

  it('ADMIN-14 추가를 두 번 눌러도 한 번만 보낸다', async () => {
    const { server, user } = await openUsers();
    const held = server.hold('POST', /^\/admin\/users$/);
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), 'twice');
    await user.type(screen.getByTestId('admin-create-name'), '두 번{Enter}{Enter}');
    await user.click(screen.getByTestId('admin-create-submit'));
    await held.release();
    expect(server.writes()).toHaveLength(1);
    expect(row('twice')).toBeInTheDocument();
  });
});

describe('사용자 관리 창', () => {
  it('ADMIN-20 자신의 행은 역할과 비활성화를 막고 이유를 보인다', async () => {
    const { server, modal } = await openManage('admin');
    expect(within(modal).getByTestId('user-manage-self')).toHaveTextContent('다른 관리자가 바꿔야 합니다.');
    expect(within(modal).getByTestId('admin-user-role')).toBeDisabled();
    expect(within(modal).getByTestId('admin-user-role-save')).toBeDisabled();
    expect(within(modal).getByTestId('admin-user-deactivate')).toBeDisabled();
    expect(server.calls.some((c) => c.path.endsWith('/work'))).toBe(false);
  });

  it('ADMIN-21 ADMIN으로 올릴 때는 확인을 받고, 내릴 때는 받지 않는다', async () => {
    const { server, user } = await openManage('kim');
    expect(screen.getByTestId('admin-user-role-save')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'ADMIN');
    expect(screen.getByText(/모든 프로젝트와 PDM 범위를 읽을 수 있게 됩니다. 쓰기는 멤버 역할을 따릅니다/)).toBeInTheDocument();
    expect(screen.getByTestId('admin-user-role-save')).toBeDisabled();
    await user.click(screen.getByTestId('admin-grant-confirm'));
    await user.click(screen.getByTestId('admin-user-role-save'));
    await waitFor(() => expect(row('kim')).toHaveTextContent('관리자 (ADMIN)'));
    expect(server.writes()).toMatchObject([{ method: 'PUT', path: '/admin/users/id-kim/role', ifMatch: '"0"', body: { systemRole: 'ADMIN' } }]);

    // 방금 저장한 버전으로 이어서 저장한다.
    await user.click(screen.getByTestId('admin-user-manage-kim'));
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'USER');
    expect(screen.queryByTestId('admin-grant-confirm')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('admin-user-role-save'));
    await waitFor(() => expect(server.writes()).toHaveLength(2));
    expect(server.writes()[1].ifMatch).toBe('"1"');
  });

  it('ADMIN-22 남은 일을 읽는 동안에는 비활성화할 수 없고 없다고 말하지 않는다', async () => {
    const server = new FakeAdminServer();
    const held = server.hold('GET', /\/work$/);
    const { user } = await openManage('kim', server);
    expect(screen.getByText('남은 일을 읽는 중입니다...')).toBeInTheDocument();
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();

    await held.release();
    expect(screen.getByText(NO_WORK)).toBeInTheDocument();
    await user.click(screen.getByTestId('admin-user-deactivate'));
    await waitFor(() => expect(switcherLogins()).not.toContain('kim'));
    expect(within(row('kim')).getByText('비활성')).toBeInTheDocument();
    expect(server.writes()).toMatchObject([{ path: '/admin/users/id-kim/active', ifMatch: '"0"', body: { active: false } }]);
  });

  it('ADMIN-23 남은 일을 읽지 못하면 막고, 다시 읽는 동안에도 없다고 말하지 않는다', async () => {
    const server = new FakeAdminServer();
    server.failNext('GET', /\/work$/, 500, 'INTERNAL_ERROR');
    const { user } = await openManage('kim', server);
    expect(await screen.findByTestId('user-work-error')).toBeInTheDocument();
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();

    const held = server.hold('GET', /\/work$/);
    await user.click(screen.getByTestId('user-work-retry'));
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();
    await held.release();
    expect(screen.getByText(NO_WORK)).toBeInTheDocument();
    expect(screen.getByTestId('admin-user-deactivate')).toBeEnabled();
  });

  it('ADMIN-24 6건이면 5건과 외 1건을 보이고 전체 합계는 없으며, 남은 일이 있어도 비활성화한다', async () => {
    const server = new FakeAdminServer();
    server.work.kim = [group('OWNERSHIP', 'PDM/PART', 6), group('CHECKOUT', 'PDM/DOCUMENT'), group('DECISION', 'CORE/APPROVAL', 2)];
    const { user } = await openManage('kim', server);

    const parts = await screen.findByRole('region', { name: '진행 중인 소유 항목 · 품목' });
    expect(parts).toHaveTextContent('6건');
    expect(within(parts).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      ...items(5).map((i) => `SCOPE-1${i.title}`),
      '외 1건',
    ]);
    expect(screen.getByRole('region', { name: '체크아웃 · 문서' })).toHaveTextContent('본인만 풀 수 있습니다. 필요하면 재활성화하세요.');
    expect(screen.getByTestId('user-work')).not.toHaveTextContent('9건');
    expect(screen.queryByTestId('user-work-sole-manager')).not.toBeInTheDocument();
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();

    await user.click(screen.getByTestId('admin-user-deactivate'));
    await waitFor(() => expect(server.find('kim').active).toBe(false));
  });

  it('ADMIN-25 유일한 관리자 경고는 서버 순서와 상관없이 맨 위에 나온다', async () => {
    const server = new FakeAdminServer();
    server.work.kim = [group('OWNERSHIP', 'PMS/PROJECT'), group('SOLE_MANAGER', 'PDM/SCOPE'), group('SOLE_MANAGER', 'PMS/PROJECT')];
    await openManage('kim', server);

    const work = await screen.findByTestId('user-work');
    expect(work.firstElementChild).toHaveTextContent(
      '이 사람이 유일한 관리자입니다. 비활성화하면 멤버와 소유자를 바꿀 사람이 없습니다.',
    );
    expect(within(work).getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      '유일한 관리자 · PDM 범위',
      '유일한 관리자 · 프로젝트',
      '진행 중인 소유 항목 · 프로젝트',
    ]);
  });

  it('ADMIN-26 낡은 버전이면 창과 고른 값을 두고, 최신 상태를 부른 뒤 직접 눌러야 다시 저장한다', async () => {
    const { server, user } = await openManage('kim');
    server.change('kim', { displayName: '바뀐 이름' });
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'ADMIN');
    await user.click(screen.getByTestId('admin-grant-confirm'));
    await user.click(screen.getByTestId('admin-user-role-save'));

    expect(await screen.findByTestId('stale-version-banner')).toBeInTheDocument();
    expect(screen.getByTestId('admin-user-role')).toHaveValue('ADMIN');
    expect(screen.getByTestId('admin-user-role-save')).toBeDisabled();
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();

    // 최신 상태를 못 읽으면 충돌 안내가 남는다.
    server.failNext('GET', /^\/admin\/users$/, 500, 'INTERNAL_ERROR');
    await user.click(screen.getByTestId('stale-reload-btn'));
    await waitFor(() => expect(within(screen.getByTestId('user-manage-modal')).getByTestId('api-error-banner')).toBeInTheDocument());
    expect(screen.getByTestId('stale-version-banner')).toBeInTheDocument();

    await user.click(screen.getByTestId('stale-reload-btn'));
    expect(await screen.findByTestId('user-manage-latest')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '바뀐 이름 관리' })).toBeInTheDocument();
    expect(screen.getByTestId('admin-user-role')).toHaveValue('ADMIN');
    expect(server.writes()).toHaveLength(1);

    await user.click(screen.getByTestId('admin-user-role-save'));
    await waitFor(() => expect(server.find('kim').systemRole).toBe('ADMIN'));
    expect(server.writes().map((c) => c.ifMatch)).toEqual(['"0"', '"1"']);
  });

  it('ADMIN-27 다른 관리자가 이미 비활성화했으면 최신 상태에서 재활성화를 보인다', async () => {
    const { server, user } = await openManage('kim');
    await screen.findByText(NO_WORK);
    server.change('kim', { active: false });
    await user.click(screen.getByTestId('admin-user-deactivate'));
    // 안내가 창 맨 위에 있어도 아래에서 누른 사람이 볼 수 있게 초점을 옮긴다.
    await screen.findByTestId('stale-reload-btn');
    expect(screen.getByTestId('user-manage-messages')).toHaveFocus();
    await user.click(screen.getByTestId('stale-reload-btn'));
    expect(await screen.findByTestId('admin-user-reactivate')).toBeEnabled();
    expect(screen.getByTestId('user-manage-messages')).toHaveFocus();
    expect(screen.queryByTestId('admin-user-deactivate')).not.toBeInTheDocument();
  });

  it.each(['읽는 중', '실패'])('ADMIN-36 충돌 뒤 남은 일을 다시 읽는다. %s이면 이전 결과로 비활성화하지 않는다', async (outcome) => {
    const { server, user } = await openManage('kim');
    await screen.findByText(NO_WORK);
    server.change('kim', { displayName: '바뀐 이름' });
    server.work.kim = [group('OWNERSHIP', 'PDM/PART', 2)];
    await user.click(screen.getByTestId('admin-user-deactivate'));
    await screen.findByTestId('stale-reload-btn');
    if (outcome === '실패') server.failNext('GET', /\/work$/, 500, 'INTERNAL_ERROR');
    const held = server.hold('GET', /\/work$/);

    await user.click(screen.getByTestId('stale-reload-btn'));
    await screen.findByTestId('user-manage-latest');
    if (outcome === '실패') await screen.findByTestId('user-work-error');
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();

    if (outcome === '실패') await user.click(screen.getByTestId('user-work-retry'));
    await held.release();
    expect(screen.getByRole('region', { name: '진행 중인 소유 항목 · 품목' })).toHaveTextContent('2건');
    expect(screen.getByTestId('admin-user-deactivate')).toBeEnabled();
  });

  it('ADMIN-37 고르지 않은 역할은 최신 상태를 따라가 저장할 변경으로 남지 않는다', async () => {
    const { server, user } = await openManage('kim');
    await screen.findByText(NO_WORK);
    server.change('kim', { systemRole: 'ADMIN' });
    await user.click(screen.getByTestId('admin-user-deactivate'));
    await user.click(await screen.findByTestId('stale-reload-btn'));
    await screen.findByTestId('user-manage-latest');
    expect(screen.getByTestId('admin-user-role')).toHaveValue('ADMIN');
    expect(screen.getByTestId('admin-user-role-save')).toBeDisabled();
    await user.click(screen.getByTestId('admin-user-role-save'));
    expect(server.writes()).toHaveLength(1);
  });

  it('ADMIN-28 재활성화하면 전환 목록에 돌아온다', async () => {
    const { server, user } = await openManage('old');
    expect(server.calls.some((c) => c.path.endsWith('/work'))).toBe(false);
    expect(switcherLogins()).not.toContain('old');
    await user.click(screen.getByTestId('admin-user-reactivate'));
    await waitFor(() => expect(switcherLogins()).toContain('old'));
    expect(server.writes()).toMatchObject([{ path: '/admin/users/id-old/active', ifMatch: '"3"', body: { active: true } }]);
  });

  it('ADMIN-29 역할을 저장하는 동안에는 역할도 활성 상태도 다시 보낼 수 없다', async () => {
    const { server, user } = await openManage('admin2');
    await screen.findByText(NO_WORK);
    const held = server.hold('PUT', /\/role$/);
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'USER');
    await user.dblClick(screen.getByTestId('admin-user-role-save'));
    expect(screen.getByTestId('admin-user-deactivate')).toBeDisabled();
    await user.click(screen.getByTestId('admin-user-deactivate'));
    await held.release();
    expect(server.writes()).toHaveLength(1);
  });
});

describe('저장 뒤의 갱신과 늦은 응답', () => {
  it('ADMIN-30 전환 목록을 못 읽어도 기존 목록을 두고 성공으로 알린다', async () => {
    const { server, user } = await openManage('kim');
    await screen.findByText(NO_WORK);
    server.failNext('GET', /^\/demo\/users$/, 500, 'INTERNAL_ERROR');
    await user.click(screen.getByTestId('admin-user-deactivate'));

    await waitFor(() => expect(screen.getByTestId('admin-user-notice')).toHaveTextContent('전환 목록은 갱신하지 못했습니다.'));
    expect(screen.getByTestId('admin-user-notice')).toHaveTextContent('이름 kim (kim)을(를) 비활성화했습니다.');
    expect(switcherLogins()).toEqual(['admin', 'admin2', 'kim', 'pm']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(row('kim')).getByText('비활성')).toBeInTheDocument();
  });

  it('ADMIN-38 추가 뒤에 늦게 온 처음 전환 목록이 새 목록을 덮지 않는다', async () => {
    const server = new FakeAdminServer();
    const first = server.hold('GET', /^\/demo\/users$/, { frozen: true });
    const { user } = await openUsers(server);
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), 'late');
    await user.type(screen.getByTestId('admin-create-name'), '늦은 목록');
    await user.click(screen.getByTestId('admin-create-submit'));
    await waitFor(() => expect(switcherLogins()).toContain('late'));
    await first.release();
    expect(switcherLogins()).toContain('late');
  });

  it('ADMIN-31 저장 뒤 사용자 목록을 못 읽어도 저장한 값과 버전이 남는다', async () => {
    const { server, user } = await openManage('old');
    server.failNext('GET', /^\/admin\/users$/, 500, 'INTERNAL_ERROR');
    await user.click(screen.getByTestId('admin-user-reactivate'));
    expect(await screen.findByTestId('admin-users-retry')).toBeInTheDocument();
    expect(within(row('old')).getByText('활성')).toBeInTheDocument();
    await user.click(screen.getByTestId('admin-user-manage-old'));
    await user.click(await screen.findByTestId('admin-user-deactivate'));
    await waitFor(() => expect(server.writes().map((c) => c.ifMatch)).toEqual(['"3"', '"4"']));
  });

  it('ADMIN-32 사용자를 바꾸면 창이 닫히고, 늦게 온 목록과 남은 일이 새 화면에 나오지 않는다', async () => {
    const server = new FakeAdminServer();
    const work = server.hold('GET', /\/work$/);
    const { user, app } = await openManage('kim', server);
    await waitFor(() => expect(work.arrived()).toBe(true));

    await user.selectOptions(switcher(), 'admin2');
    await screen.findByRole('region', { name: '사용자 표' });
    expect(screen.queryByTestId('user-manage-modal')).not.toBeInTheDocument();
    await work.release();
    expect(screen.queryByText(NO_WORK)).not.toBeInTheDocument();
    expect(app.path()).toBe('/admin/users');

    // 이전 사용자의 목록이 새 사용자의 목록보다 늦게 온다.
    server.users = [...server.users, adminUser('zzz')];
    const list = server.hold('GET', /^\/admin\/users$/);
    await user.selectOptions(switcher(), 'admin');
    await waitFor(() => expect(list.arrived()).toBe(true));
    await user.selectOptions(switcher(), 'pm');
    await screen.findByText('관리자만 볼 수 있습니다');
    await list.release();
    expect(screen.queryByTestId('admin-user-row-zzz')).not.toBeInTheDocument();
  });

  it('ADMIN-33 저장을 보내고 다른 사용자의 창을 열면, 늦은 성공은 목록만 바꾸고 그 창은 그대로다', async () => {
    const { server, user } = await openManage('admin2');
    const held = server.hold('PUT', /\/role$/);
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'USER');
    await user.click(screen.getByTestId('admin-user-role-save'));
    await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    await user.click(screen.getByTestId('admin-user-manage-kim'));
    await screen.findByText(NO_WORK);

    await held.release();
    expect(screen.getByRole('dialog', { name: '이름 kim 관리' })).toBeInTheDocument();
    expect(screen.getByTestId('admin-user-role')).toHaveValue('USER');
    expect(screen.getByTestId('admin-user-deactivate')).toBeEnabled();
    expect(screen.queryByText(/바꿨습니다/)).not.toBeInTheDocument();
    expect(row('admin2')).toHaveTextContent('일반 사용자 (USER)');
  });

  it('ADMIN-34 저장 중에 사용자를 바꾸면 늦은 성공은 전환 목록에만 반영된다', async () => {
    const { server, user } = await openManage('kim');
    await screen.findByText(NO_WORK);
    const held = server.hold('PUT', /\/active$/);
    await user.click(screen.getByTestId('admin-user-deactivate'));
    await user.selectOptions(switcher(), 'pm');
    await screen.findByText('관리자만 볼 수 있습니다');
    const before = server.adminCalls().length;

    await held.release();
    await waitFor(() => expect(switcherLogins()).not.toContain('kim'));
    expect(screen.getByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(server.adminCalls()).toHaveLength(before);
  });

  it('ADMIN-35 키보드로 열고 닫으면 누른 버튼으로 초점이 돌아오고, 행이 빠지면 결과 안내로 간다', async () => {
    const { user } = await openUsers();
    await user.click(screen.getByRole('button', { name: '활성' }));
    const manage = screen.getByTestId('admin-user-manage-kim');
    manage.focus();
    await user.keyboard('{Enter}');
    await screen.findByText(NO_WORK);
    await user.keyboard('{Escape}');
    expect(manage).toHaveFocus();

    await user.keyboard('{Enter}');
    await screen.findByText(NO_WORK);
    screen.getByTestId('admin-user-deactivate').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('admin-user-row-kim')).not.toBeInTheDocument());
    expect(screen.getByTestId('admin-user-notice')).toHaveFocus();
  });

  it('ADMIN-39 모달을 닫은 뒤 진행 중이던 저장이 실패하면 페이지 상단 오류 배너에 알린다', async () => {
    const { server, user } = await openManage('admin2');
    const held = server.hold('PUT', /\/role$/);
    await user.selectOptions(screen.getByTestId('admin-user-role'), 'USER');
    await user.click(screen.getByTestId('admin-user-role-save'));
    await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    expect(screen.queryByTestId('user-manage-modal')).not.toBeInTheDocument();

    // 저장 응답이 오기 전에 다른 관리자가 먼저 바꿔 409로 실패한다.
    server.change('admin2', { displayName: '먼저 바뀜' });
    await held.release();
    const staleBanner = await screen.findByTestId('stale-version-banner');
    expect(staleBanner).toHaveTextContent('다른 사용자가 먼저 변경했습니다.');
    await user.click(within(staleBanner).getByRole('button', { name: '닫기' }));
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();

    // 사용자 추가 모달도 닫은 뒤 저장이 실패하면 페이지 상단 오류 배너에 알린다.
    const createHeld = server.hold('POST', /^\/admin\/users$/);
    await user.click(screen.getByTestId('admin-user-create-btn'));
    await user.type(screen.getByTestId('admin-create-login'), 'latefail');
    await user.type(screen.getByTestId('admin-create-name'), '실패 테스트');
    await user.click(screen.getByTestId('admin-create-submit'));
    await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    expect(screen.queryByTestId('user-create-modal')).not.toBeInTheDocument();

    server.users = [...server.users, adminUser('latefail')];
    await createHeld.release();
    const banner = await screen.findByTestId('api-error-banner');
    expect(banner).toHaveTextContent('DUPLICATE');
    expect(banner).toHaveTextContent('이미 사용 중인 login입니다.');
  });
});
