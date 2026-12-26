/// <reference types="vitest/jsdom" />
import { expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/App';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockHandler } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const admin = { id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const };
const banner = { key: 'UI_NOTICE_BANNER', value: '', description: '전역 공지 배너', valueType: 'STRING', isPublic: true, version: 1 };
const rows = Array.from({ length: 200 }, (_, i) => ({
  id: String(200 - i), actorId: admin.id, action: 'SETTING_UPDATED',
  subjectRef: { module: 'CORE', entityType: 'SETTING', entityId: banner.key, revisionId: null },
  occurredAt: '2026-12-25T01:02:03Z', beforeState: '', afterState: String(i),
}));
const auditRows = () => screen.getAllByTestId(/^admin-audit-row-/);
const more = (left: number) => screen.getByRole('button', { name: `더 보기 (${left}건 남음)` });

function demo(path: string, intercept: MockHandler) {
  const calls: string[] = [];
  stubFetch((req) => {
    calls.push(req.apiPath);
    const response = intercept(req);
    if (response) return response;
    if (req.apiPath === '/admin/settings') return jsonResponse({ items: [banner] });
    if (req.apiPath === '/admin/audit') return jsonResponse({ items: rows });
  }, { users: [admin, ...DEFAULT_DEMO_USERS], emptyProjects: true });
  renderApp(path, 'admin');
  return { user: userEvent.setup(), reads: () => calls.filter((path) => path === '/settings/public'), calls };
}

async function savePending(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText(banner.description), '새 공지');
  await user.click(screen.getByRole('button', { name: '전역 공지 배너 저장' }));
  expect(screen.getByText('저장 중…')).toBeVisible();
}

it('저장 응답 전 설정 화면을 떠나도 같은 로그인에서는 공지와 표시 건수를 함께 갱신한다', async () => {
  let finish!: () => void;
  let saved = false;
  const { user, reads, calls } = demo('/admin/settings', (req) => {
    if (req.apiPath === '/settings/public') return jsonResponse(saved ? { UI_NOTICE_BANNER: '새 공지', UI_DEFAULT_PAGE_SIZE: 10 } : {});
    if (req.method === 'PUT') return new Promise<Response>((resolve) => {
      finish = () => {
        saved = true;
        resolve(jsonResponse({ ...banner, value: '새 공지', version: 2 }));
      };
    });
  });
  await savePending(user);
  await user.click(within(screen.getByRole('navigation', { name: '관리자 화면' })).getByRole('link', { name: '변경 기록' }));
  await user.click(await screen.findByTestId('unsaved-leave-btn'));
  await screen.findByTestId('admin-audit-row-200');
  expect(screen.queryByTestId('admin-settings-page')).toBeNull();
  expect(reads()).toHaveLength(1);
  await act(async () => finish());
  expect(await screen.findByTestId('notice-banner')).toHaveTextContent('새 공지');
  expect(auditRows()).toHaveLength(10);
  expect(reads()).toHaveLength(2);
  expect(calls.filter((p) => p === '/admin/audit')).toHaveLength(1);
});

it('저장 중 사용자를 교체하면 이전 성공 응답으로 다시 읽거나 화면을 바꾸지 않는다', async () => {
  let finish!: () => void;
  const { user, reads } = demo('/admin/settings', (req) => {
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: req.demoUser });
    if (req.method === 'PUT') return new Promise<Response>((resolve) => {
      finish = () => resolve(jsonResponse({ ...banner, value: '새 공지', version: 2 }));
    });
  });
  await savePending(user);
  await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
  await user.click(await screen.findByTestId('unsaved-leave-btn'));
  await screen.findByTestId('admin-denied');
  await waitFor(() => expect(screen.getByTestId('notice-banner')).toHaveTextContent('pm'));
  await act(async () => finish());
  await settle();
  expect(reads()).toHaveLength(2);
  expect(screen.getByTestId('notice-banner')).toHaveTextContent('pm');
});

it.each([10, 25, 100])('변경 기록을 %i건씩 키보드로 펼쳐도 서버가 보낸 200건의 순서와 요청 수를 유지한다', async (size) => {
  const { user, reads, calls } = demo('/admin/audit', (req) => {
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_DEFAULT_PAGE_SIZE: size, SESSION_IDLE_NOTICE: '데모에서 숨김' });
  });
  await screen.findByText(`${size} / 200건 표시 중`);
  expect(screen.getByText('최근 200건')).toBeVisible();
  expect(screen.queryByText('데모에서 숨김')).toBeNull();
  expect(auditRows()).toHaveLength(size);
  more(200 - size).focus();
  await user.keyboard('{Enter}');
  expect(auditRows()).toHaveLength(size * 2);
  expect(auditRows().map((r) => r.dataset.testid)).toEqual(rows.slice(0, size * 2).map((r) => `admin-audit-row-${r.id}`));
  if (size === 100) expect(screen.queryByRole('button', { name: /더 보기/ })).toBeNull();
  expect(reads()).toHaveLength(1);
  expect(calls.filter((p) => p.startsWith('/admin/audit'))).toEqual(['/admin/audit']);
});

it.each([null, {}, 404, 500, ...[9, 101, 24.5, '25', true].map((size) => ({
  UI_DEFAULT_PAGE_SIZE: size, UI_NOTICE_BANNER: '유효한 공지', UPLOAD_POLICY_NOTICE: 42,
}))])('공개 설정 %j에서 표시 건수만 기본값으로 처리한다', async (body) => {
  const { reads } = demo('/admin/audit', (req) => {
    if (req.apiPath === '/settings/public') return typeof body === 'number' ? apiErrorResponse(body, 'ERROR') : jsonResponse(body);
  });
  await screen.findByText('20 / 200건 표시 중');
  await settle();
  expect(auditRows()).toHaveLength(20);
  expect(more(180)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  if (body && typeof body === 'object' && 'UI_NOTICE_BANNER' in body) expect(screen.getByTestId('notice-banner')).toHaveTextContent('유효한 공지');
  else expect(screen.queryByTestId('notice-banner')).toBeNull();
  expect(reads()).toHaveLength(1);
});

it('공개 설정이 늦게 와도 먼저 펼친 기록을 유지하고 다음부터 10건을 더한다', async () => {
  let finish!: () => void;
  const { user } = demo('/admin/audit', (req) => {
    if (req.apiPath === '/settings/public') return new Promise<Response>((resolve) => {
      finish = () => resolve(jsonResponse({ UI_DEFAULT_PAGE_SIZE: 10, UI_NOTICE_BANNER: '도착' }));
    });
  });
  await screen.findByText('20 / 200건 표시 중');
  await user.click(more(180));
  await act(async () => finish());
  await screen.findByText('도착');
  expect(auditRows()).toHaveLength(40);
  await user.click(more(160));
  expect(auditRows()).toHaveLength(50);
});

it('권한 회수로 저장이 거절되면 설정 입력을 숨기고 미저장 공지를 반영하지 않는다', async () => {
  const { user } = demo('/admin/settings', (req) => {
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: '기존 공지' });
    if (req.method === 'PUT') return apiErrorResponse(403, 'FORBIDDEN');
  });
  await user.type(await screen.findByLabelText(banner.description), '새 공지');
  await user.click(screen.getByRole('button', { name: '전역 공지 배너 저장' }));
  expect(await screen.findByTestId('admin-denied')).toHaveTextContent('관리자만 볼 수 있습니다');
  expect(screen.queryByLabelText(banner.description)).toBeNull();
  expect(screen.getByTestId('notice-banner')).toHaveTextContent('기존 공지');
});

it('실제 로그인에서만 1000자 세션 안내를 펼치고 동일 계정 재로그인 후 이전 저장 응답을 버린다', async () => {
  const user = userEvent.setup();
  const message = '<b>안내</b>\n'.padEnd(1000, 'x');
  let reads = 0;
  let finish!: () => void;
  stubFetch((req) => {
    if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (req.apiPath === '/auth/me' || req.apiPath === '/auth/login') return jsonResponse(admin);
    if (req.apiPath === '/auth/logout') return new Response(null, { status: 204 });
    if (req.apiPath === '/admin/settings') return jsonResponse({ items: [banner] });
    if (req.apiPath === '/settings/public') return jsonResponse({
      UI_NOTICE_BANNER: `공지 ${++reads}`, SESSION_IDLE_NOTICE: reads === 1 ? message : '  ',
    });
    if (req.method === 'PUT') return new Promise<Response>((resolve) => {
      finish = () => resolve(jsonResponse({ ...banner, value: '새 공지', version: 2 }));
    });
  }, { users: false, emptyProjects: true });
  render(<MemoryRouter initialEntries={['/admin/settings']}><App /></MemoryRouter>);
  const summary = await screen.findByText('세션 만료 안내');
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  await user.click(summary);
  expect(details.open).toBe(true);
  expect(details.querySelector('p')?.textContent).toBe(message);
  expect(details.querySelector('b')).toBeNull();
  await user.click(summary);
  expect(details.open).toBe(false);
  await savePending(user);
  await user.click(screen.getByTestId('logout-btn'));
  await user.click(await screen.findByTestId('unsaved-leave-btn'));
  await screen.findByTestId('login-page');
  expect(screen.queryByText('세션 만료 안내')).toBeNull();
  await user.type(screen.getByTestId('login-username-input'), admin.login);
  await user.type(screen.getByTestId('login-password-input'), crypto.randomUUID());
  await user.click(screen.getByTestId('login-submit-btn'));
  await screen.findByText('공지 2');
  await act(async () => finish());
  await settle();
  expect(reads).toBe(2);
  expect(screen.getByTestId('notice-banner')).toHaveTextContent('공지 2');
  expect(screen.queryByText('세션 만료 안내')).toBeNull();
});

it('영어 셸에서 공지와 세션 안내의 제목만 번역하고 관리자가 쓴 글의 언어는 지정하지 않는다', async ({ onTestFinished }) => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  onTestFinished(() => {
    localStorage.removeItem('plm_studio_locale');
    vi.unstubAllGlobals();
    document.documentElement.lang = 'ko';
  });
  localStorage.setItem('plm_studio_locale', 'en');
  stubFetch((req) => {
    if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (req.apiPath === '/auth/me') return jsonResponse(admin);
    if (req.apiPath === '/settings/public') return jsonResponse({
      UI_NOTICE_BANNER: '점검 중', SESSION_IDLE_NOTICE: '자리를 비울 때 로그아웃하세요',
    });
  }, { users: false, emptyProjects: true });
  render(<MemoryRouter initialEntries={['/projects']}><App /></MemoryRouter>);
  const notice = await screen.findByTestId('notice-banner');
  expect(within(notice).getByText('Notice')).toBeVisible();
  expect(within(notice).getByText('점검 중')).toHaveAttribute('lang', '');
  await userEvent.setup().click(screen.getByText('Session expiration notice'));
  expect(screen.getByText('자리를 비울 때 로그아웃하세요')).toHaveAttribute('lang', '');
});

it('403 뒤 사용자 재확인이 끝날 때까지 이전 공지를 숨기고 공개 설정을 다시 읽지 않는다', async () => {
  let checks = 0;
  let reads = 0;
  let confirm!: () => void;
  stubFetch((req) => {
    if (req.apiPath === '/demo/users') return jsonResponse({ items: [admin] });
    if (req.apiPath === '/me') {
      if (++checks === 1) return jsonResponse(admin);
      return new Promise<Response>((resolve) => {
        confirm = () => resolve(jsonResponse({ ...admin, systemRole: 'USER' }));
      });
    }
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: '공지 ' + ++reads });
    if (req.method === 'PUT') return apiErrorResponse(403, 'FORBIDDEN');
    if (req.apiPath === '/admin/settings') return jsonResponse({ items: [banner] });
  }, { users: false, emptyProjects: true });
  renderApp('/admin/settings', 'admin');
  await screen.findByText('공지 1');
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(banner.description), '새 공지');
  await user.click(screen.getByRole('button', { name: '전역 공지 배너 저장' }));
  await waitFor(() => expect(checks).toBe(2));
  expect(reads).toBe(1);
  expect(screen.queryByTestId('notice-banner')).toBeNull();
  await act(async () => confirm());
  expect(await screen.findByText('공지 2')).toBeVisible();
  expect(reads).toBe(2);
});

it('새 탭에서 실제 계정으로 로그인명이 바뀌면 연속된 사용자 확인을 마친 뒤 공개 설정을 한 번만 읽는다', async () => {
  let checks = 0;
  let reads = 0;
  let confirm!: () => void;
  stubFetch((req) => {
    if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    if (req.apiPath === '/auth/me') {
      if (++checks === 1) return jsonResponse(admin);
      return new Promise<Response>((resolve) => {
        confirm = () => resolve(jsonResponse(admin));
      });
    }
    if (req.apiPath === '/settings/public') {
      reads++;
      return jsonResponse({ UI_NOTICE_BANNER: '확인 후 공지' });
    }
  }, { users: false, emptyProjects: true });
  render(<MemoryRouter initialEntries={['/projects']}><App /></MemoryRouter>);
  await waitFor(() => expect(checks).toBe(2));
  expect(reads).toBe(0);
  expect(screen.queryByTestId('notice-banner')).toBeNull();
  await act(async () => confirm());
  expect(await screen.findByText('확인 후 공지')).toBeVisible();
  expect(reads).toBe(1);
});

it.each([false, true])('같은 사용자 재확인 중 저장 성공 여부에 따라 기존 공지를 재사용하거나 한 번 갱신한다 (저장 %s)', async (save) => {
  let checks = 0;
  let reads = 0;
  let confirm!: () => void;
  let finish!: () => void;
  stubFetch((req) => {
    if (req.apiPath === '/demo/users') return jsonResponse({ items: [admin] });
    if (req.apiPath === '/me') {
      if (++checks === 1) return jsonResponse(admin);
      return new Promise<Response>((resolve) => {
        confirm = () => resolve(jsonResponse(admin));
      });
    }
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: '공지 ' + ++reads });
    if (req.apiPath === '/admin/audit') return apiErrorResponse(403, 'FORBIDDEN');
    if (req.apiPath === '/admin/settings') return jsonResponse({ items: [banner] });
    if (req.method === 'PUT') return new Promise<Response>((resolve) => {
      finish = () => resolve(jsonResponse({ ...banner, value: '새 공지', version: 2 }));
    });
  }, { users: false, emptyProjects: true });
  renderApp('/admin/settings', 'admin');
  await screen.findByText('공지 1');
  const user = userEvent.setup();
  if (save) await savePending(user);
  await user.click(within(screen.getByRole('navigation', { name: '관리자 화면' })).getByRole('link', { name: '변경 기록' }));
  if (save) await user.click(await screen.findByTestId('unsaved-leave-btn'));
  await waitFor(() => expect(checks).toBe(2));
  if (save) await act(async () => finish());
  await settle();
  expect(screen.queryByTestId('notice-banner')).toBeNull();
  expect(reads).toBe(1);
  await act(async () => confirm());
  expect(await screen.findByText(save ? '공지 2' : '공지 1')).toBeVisible();
  await settle();
  expect(reads).toBe(save ? 2 : 1);
});
