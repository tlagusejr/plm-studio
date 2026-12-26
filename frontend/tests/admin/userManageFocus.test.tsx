import { Profiler } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppRoutes } from '../../src/App';
import { SessionProvider } from '../../src/context/SessionContext';
import { FakeAdminServer } from './adminHarness';

async function openConflict() {
  const server = new FakeAdminServer().install();
  const user = userEvent.setup();
  // ADMIN-27에서 재활성화가 처음 보이는 커밋의 초점을 기록한다. 이후 effect가 옮긴 초점과 구분한다.
  let firstFocus: Element | null | undefined;
  const recordFocus = () => {
    if (firstFocus === undefined && screen.queryByTestId('admin-user-reactivate')) {
      firstFocus = document.activeElement;
    }
  };
  render(
    <MemoryRouter initialEntries={['/admin/users']}>
      <SessionProvider initialLogin="admin">
        <Profiler id="users" onRender={recordFocus}>
          <AppRoutes />
        </Profiler>
      </SessionProvider>
    </MemoryRouter>,
  );
  await user.click(await screen.findByTestId('admin-user-manage-kim'));
  await screen.findByText('남은 일이 없습니다');
  server.change('kim', { active: false });
  await user.click(screen.getByTestId('admin-user-deactivate'));
  const reload = await screen.findByTestId('stale-reload-btn');
  return { server, user, reload, firstFocus: () => firstFocus };
}

describe('사용자 관리 창에서 충돌 뒤 최신 상태를 읽을 때의 초점', () => {
  it('재활성화가 처음 보일 때 이미 안내에 초점이 있고 Tab과 Escape로 이동한다', async () => {
    const { server, user, reload, firstFocus } = await openConflict();
    const latest = server.hold('GET', /^\/admin\/users$/);
    await user.tab();
    expect(reload).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(reload).toHaveFocus();
    await latest.release();

    expect(screen.getByTestId('admin-user-reactivate')).toBeEnabled();
    const messages = screen.getByTestId('user-manage-messages');
    expect(messages).toHaveFocus();
    expect(firstFocus()).toBe(messages);
    await user.tab();
    expect(screen.getByTestId('admin-user-role')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('admin-user-manage-kim')).toHaveFocus();
  });

  it('조회 대기 중 Tab으로 옮긴 초점을 응답이 빼앗지 않는다', async () => {
    const { server, user, reload } = await openConflict();
    const latest = server.hold('GET', /^\/admin\/users$/);
    await user.click(reload);
    await user.tab();
    const role = screen.getByTestId('admin-user-role');
    expect(role).toHaveFocus();
    await latest.release();

    expect(screen.getByTestId('user-manage-latest')).toBeVisible();
    expect(role).toHaveFocus();
  });

  it('조회 실패 안내에서 키보드로 재시도하면 최신 안내로 돌아온다', async () => {
    const { server, user, reload } = await openConflict();
    server.failNext('GET', /^\/admin\/users$/, 500, 'INTERNAL_ERROR');
    await user.click(reload);
    const messages = screen.getByTestId('user-manage-messages');
    await within(messages).findByTestId('api-error-banner');
    expect(messages).toHaveFocus();
    await user.tab();
    expect(reload).toHaveFocus();
    await user.keyboard('{Enter}');
    await within(messages).findByTestId('user-manage-latest');
    expect(messages).toHaveFocus();
  });

  it.each(['kim', 'pm'])('닫은 창의 조회가 늦게 끝나도 다시 연 %s 창의 초점을 지킨다', async (login) => {
    const { server, user, reload } = await openConflict();
    const latest = server.hold('GET', /^\/admin\/users$/);
    await user.click(reload);
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId(`admin-user-manage-${login}`));
    await user.tab();
    const role = screen.getByTestId('admin-user-role');
    expect(role).toHaveFocus();
    await latest.release();

    expect(screen.queryByTestId('user-manage-latest')).toBeNull();
    expect(role).toHaveFocus();
  });
});
