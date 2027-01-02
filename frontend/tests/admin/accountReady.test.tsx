import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { adminApi } from '../../src/api/admin';
import { authApi } from '../../src/api/auth';
import { ApiError } from '../../src/api/client';
import { renderApp } from '../lateWriteHarness';
import { adminUser, FakeAdminServer } from './adminHarness';

const field = screen.getByTestId;
const notice = () => field('admin-user-notice');
const secret = () => 'a1' + crypto.randomUUID();

async function open() {
  const server = new FakeAdminServer().install();
  renderApp('/admin/users', 'admin');
  await screen.findByRole('region', { name: '사용자 표' });
  const user = userEvent.setup();
  const start = async () => {
    await user.click(field('admin-user-create-btn'));
    await user.type(field('admin-create-login'), 'first');
    await user.type(field('admin-create-name'), '합성 사용자');
  };
  return { user, server, start };
}

it('입력 설명과 생략 후 안내에서 데모 전환과 비밀번호 로그인을 구별하고 새 창에서는 안내를 지운다', async () => {
  const { user, server, start } = await open();
  await start();
  expect(field('admin-create-password')).toHaveAccessibleDescription(/비밀번호 초기화.*첫 로그인.*데모/);
  await user.click(field('admin-create-submit'));
  await waitFor(() => expect(notice()).toHaveTextContent(/first.*로그인할 수 없습니다.*비밀번호 초기화.*데모/));
  expect(server.writes()[0].body).not.toHaveProperty('initialPassword');
  await user.click(field('admin-user-create-btn'));
  expect(notice()).toBeEmptyDOMElement();
  expect(field('admin-create-login')).toHaveValue('');
});

it('부여 성공 시 본인 변경을 안내하고 입력값을 결과, URL, 저장소에 남기지 않는다', async () => {
  const { user, start } = await open();
  const value = secret();
  vi.spyOn(adminApi, 'createUser').mockResolvedValue(adminUser('first'));
  await start();
  await user.type(field('admin-create-password'), value);
  await user.click(field('admin-create-submit'));
  await waitFor(() => expect(notice()).toHaveTextContent(/first.*초기 비밀번호로 로그인.*첫 로그인.*본인/));
  for (const text of [document.body.textContent, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]) {
    expect(text?.includes(value)).toBe(false);
  }
  await user.click(field('admin-user-create-btn'));
  expect(field('admin-create-password')).toHaveValue('');
});

it('저장 실패시 성공을 알리지 않고 닫은 창의 입력은 폐기한다', async () => {
  const { user, server, start } = await open();
  server.failNext('POST', /^\/admin\/users$/, 500, 'INTERNAL_ERROR');
  await start();
  await user.type(field('admin-create-password'), secret());
  await user.click(field('admin-create-submit'));
  await screen.findByRole('alert');
  expect(notice()).toBeEmptyDOMElement();
  await user.keyboard('{Escape}');
  await user.click(field('admin-user-create-btn'));
  expect(field('admin-create-password')).toHaveValue('');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it.each(['reopen', 'switch'])('추가 응답이 늦어도 다른 창이나 관리자에게 안내하지 않는다 (%s)', async (mode) => {
  const { user, server, start } = await open();
  const held = server.hold('POST', /^\/admin\/users$/);
  await start();
  await user.click(field('admin-create-submit'));
  await waitFor(() => expect(held.arrived()).toBe(true));
  await user.keyboard('{Escape}');
  if (mode === 'switch') {
    await user.selectOptions(field('demo-user-select'), 'admin2');
    await screen.findByRole('region', { name: '사용자 표' });
  }
  await user.click(field('admin-user-create-btn'));
  await user.type(field('admin-create-login'), 'second');
  await held.release();
  expect(field('admin-create-login')).toHaveValue('second');
  expect(notice()).toBeEmptyDOMElement();
});

it('닫은 초기화 창의 늦은 응답이 다시 연 창을 닫거나 결과를 덮지 않는다', async () => {
  const { user } = await open();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  vi.spyOn(authApi, 'resetUserPassword').mockReturnValueOnce(pending);
  await user.click(field('admin-user-reset-password-kim'));
  const value = secret();
  await user.type(field('admin-reset-password-input'), value);
  await user.type(field('admin-reset-password-confirm'), value);
  await user.click(field('admin-reset-password-submit'));
  await user.keyboard('{Escape}');
  await user.click(field('admin-user-reset-password-kim'));
  await act(async () => finish());
  expect(field('admin-reset-password-input')).toHaveValue('');
  expect(notice()).toBeEmptyDOMElement();
});

/** kim의 비밀번호를 초기화하는 요청을 보내고 답이 오기 전에 창을 닫는다. */
async function resetAndClose() {
  const opened = await open();
  const { user } = opened;
  let answer!: { ok: () => void; fail: (error: Error) => void };
  const pending = new Promise<void>((resolve, reject) => { answer = { ok: resolve, fail: reject }; });
  vi.spyOn(authApi, 'resetUserPassword').mockReturnValueOnce(pending);
  await user.click(field('admin-user-reset-password-kim'));
  const value = secret();
  await user.type(field('admin-reset-password-input'), value);
  await user.type(field('admin-reset-password-confirm'), value);
  await user.click(field('admin-reset-password-submit'));
  await user.keyboard('{Escape}');
  expect(screen.queryByTestId('admin-password-reset-modal')).not.toBeInTheDocument();
  return { ...opened, value, ok: () => act(async () => answer.ok()), fail: (error: Error) => act(async () => answer.fail(error)) };
}

it('초기화 창을 먼저 닫아도 거절되면 알린다', async () => {
  const { fail } = await resetAndClose();
  await fail(new ApiError(400, { code: 'INVALID_INPUT', message: '비밀번호 규칙에 맞지 않습니다.', traceId: '', violations: [] }));
  expect(screen.getByRole('alert')).toHaveTextContent('비밀번호 규칙에 맞지 않습니다.');
  expect(notice()).toBeEmptyDOMElement();
});

it('초기화 창을 먼저 닫아도 성공하면 대상과 함께 알리고 비밀번호는 보이지 않는다', async () => {
  const { ok, value } = await resetAndClose();
  await ok();
  expect(notice()).toHaveTextContent(/kim.*비밀번호를 초기화했습니다/);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(document.body.textContent?.includes(value)).toBe(false);
});

it('늦게 성공한 초기화는 다시 연 창을 닫은 뒤에 알린다', async () => {
  const { user, ok } = await resetAndClose();
  await user.click(field('admin-user-reset-password-kim'));
  await ok();
  expect(field('admin-password-reset-modal')).toBeInTheDocument();
  expect(notice()).toBeEmptyDOMElement();
  await user.keyboard('{Escape}');
  expect(notice()).toHaveTextContent(/kim.*비밀번호를 초기화했습니다/);
});

it('다른 관리자로 바꾼 뒤에는 이전 초기화의 결과를 알리지 않는다', async () => {
  const { user, ok } = await resetAndClose();
  await user.selectOptions(field('demo-user-select'), 'admin2');
  await screen.findByRole('region', { name: '사용자 표' });
  await ok();
  expect(notice()).toBeEmptyDOMElement();
});

it('초기 부여와 관리자 초기화는 대상과 작업명만 표시하고 상태 원문을 표시하지 않는다', async () => {
  const server = new FakeAdminServer().install();
  server.audit = ['AUTH_INITIAL_PASSWORD_SET', 'AUTH_PASSWORD_RESET'].map((action) => ({
    action, id: action, actorId: 'id-admin', occurredAt: '2026-12-25T00:00:00Z', traceId: null,
    subjectRef: { module: 'CORE', entityType: 'USER', entityId: 'id-kim', revisionId: null },
    beforeState: 'internal-before', afterState: 'internal-after',
  }));
  renderApp('/admin/audit', 'admin');
  const table = await screen.findByRole('region', { name: '변경 기록 표' });
  expect(table).toHaveTextContent(/admin.*kim.*초기 비밀번호 부여.*admin.*kim.*관리자 비밀번호 초기화/);
  expect(table).not.toHaveTextContent(/internal|AUTH_/);
});

it.each(['edit', 'reopen'])('추가 대기 중 옮긴 초점을 늦은 실패가 빼앗지 않는다 (%s)', async (mode) => {
  const { user, start } = await open();
  let reject!: (error: Error) => void;
  vi.spyOn(adminApi, 'createUser').mockImplementationOnce(() =>
    new Promise((_, fail) => { reject = fail; }));
  await start();
  await user.click(field('admin-create-submit'));
  await waitFor(() => expect(field('admin-create-submit')).toBeDisabled());
  if (mode === 'reopen') {
    await user.keyboard('{Escape}');
    await user.click(field('admin-user-create-btn'));
  }
  const input = field('admin-create-name');
  await user.click(input);
  await act(async () => reject(new Error('저장 실패')));
  expect(input).toHaveFocus();
  expect(notice()).toBeEmptyDOMElement();
  if (mode === 'edit') expect(screen.getByRole('alert')).toHaveTextContent('저장 실패');
  else expect(field('user-create-modal').querySelector('[role="alert"]')).toBeNull();
});
