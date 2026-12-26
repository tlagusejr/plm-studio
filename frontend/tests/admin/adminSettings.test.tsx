import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SystemSetting } from '../../src/api/settings';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockHandler, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const banner: SystemSetting = {
  key: 'UI_NOTICE_BANNER', value: '', valueType: 'STRING', description: '전역 공지 배너', isPublic: true, version: 3,
};
const size: SystemSetting = {
  key: 'UI_DEFAULT_PAGE_SIZE', value: 20, valueType: 'INTEGER', description: '기본 페이지 크기', isPublic: true, version: 1,
};
const users = [{ id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const }, ...DEFAULT_DEMO_USERS];

function open(intercept?: MockHandler, login = 'admin') {
  const calls: MockRequest[] = [];
  const items = [{ ...banner }, { ...size }];
  stubFetch((req) => {
    calls.push(req);
    const response = intercept?.(req);
    if (response) return response;
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: items[0].value });
    if (req.apiPath === '/admin/settings') return jsonResponse({ items });
    const setting = items.find((item) => req.apiPath === `/admin/settings/${item.key}`);
    if (setting && req.method === 'PUT') {
      setting.value = req.body.value;
      setting.version += 1;
      return jsonResponse(setting);
    }
  }, { users, emptyProjects: true });
  renderApp('/admin/settings', login);
  return { user: userEvent.setup(), items, calls, writes: () => calls.filter((req) => req.method === 'PUT') };
}

describe('시스템 설정', () => {
  it('키보드로 공지를 게시하고 빈 값으로 제거할 때 각각 편집을 시작한 버전을 보낸다', async () => {
    const { user, writes } = open();
    const input = await screen.findByLabelText(banner.description);
    expect(input).toHaveAttribute('maxlength', '300');
    expect(screen.queryByTestId('notice-banner')).toBeNull();
    await user.type(input, '정기 점검');
    await user.tab();
    expect(screen.getByRole('button', { name: '전역 공지 배너 저장' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('notice-banner')).toHaveTextContent('정기 점검');
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: '전역 공지 배너 저장' }));
    await waitFor(() => expect(screen.queryByTestId('notice-banner')).toBeNull());
    expect(writes().map((w) => [w.apiPath, w.ifMatch, w.body])).toEqual([
      ['/admin/settings/UI_NOTICE_BANNER', '"3"', { value: '정기 점검' }],
      ['/admin/settings/UI_NOTICE_BANNER', '"4"', { value: '' }],
    ]);
  });

  it('페이지 크기는 정수로 보내고 범위를 넘으면 보내지 않는다', async () => {
    const { user, writes } = open();
    const input = await screen.findByRole('spinbutton');
    await user.clear(input);
    await user.type(input, '101');
    const save = screen.getByRole('button', { name: '기본 페이지 크기 저장' });
    await user.click(save);
    expect(writes()).toHaveLength(0);
    await user.clear(input);
    await user.type(input, '100');
    await user.click(save);
    expect(await screen.findByText('저장했습니다.')).toBeVisible();
    expect(writes()[0]).toMatchObject({ ifMatch: '"1"', body: { value: 100 } });
  });

  it('409 뒤 자동 저장 없이 초안을 보존하고 사용자가 최신 값을 선택할 수 있다', async () => {
    const { user, items, writes } = open((req) => req.method === 'PUT' ? apiErrorResponse(409, 'STALE_VERSION') : undefined);
    const input = await screen.findByLabelText(banner.description);
    await user.type(input, '작성 중');
    items[0] = { ...banner, value: '다른 공지', version: 4 };
    await user.click(screen.getByRole('button', { name: '전역 공지 배너 저장' }));
    await user.click(await screen.findByTestId('stale-reload-btn'));
    const discard = await screen.findByRole('button', { name: '내 변경 버리고 최신 값 사용' });
    expect(input).toHaveValue('작성 중');
    await user.click(discard);
    expect(input).toHaveValue('다른 공지');
    expect(writes()).toHaveLength(1);
  });

  it('비관리자는 관리자 API를 전혀 호출하지 않는다', async () => {
    const { calls } = open(undefined, 'pm');
    await screen.findByTestId('admin-denied');
    await settle();
    expect(calls.filter((req) => req.apiPath.startsWith('/admin/'))).toEqual([]);
  });

  it('이전 사용자의 늦은 공지와 설정 조회는 사용자 전환 뒤에 표시하지 않는다', async () => {
    const pending: Array<() => void> = [];
    const { user } = open((req) => {
      if (req.demoUser !== 'admin') return;
      if (req.apiPath === '/settings/public' || req.apiPath === '/admin/settings') {
        const data = req.apiPath === '/settings/public' ? { UI_NOTICE_BANNER: '이전 공지' } : { items: [banner] };
        return new Promise<Response>((resolve) => pending.push(() => resolve(jsonResponse(data))));
      }
    });
    await waitFor(() => expect(pending).toHaveLength(2));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await screen.findByTestId('admin-denied');
    pending.forEach((resolve) => resolve());
    await settle();
    expect(screen.queryByTestId('notice-banner')).toBeNull();
    expect(screen.queryByLabelText(banner.description)).toBeNull();
  });

  it('설정을 불러오는 중에도 전체 공개와 입력 금지 안내를 보여 준다', async () => {
    open((req) => req.apiPath === '/admin/settings' ? new Promise<Response>(() => {}) : undefined);
    const note = await screen.findByRole('note');
    expect(note).toBeVisible();
    expect(note).toHaveTextContent('로그인한 모든 사용자가 볼 수 있습니다');
    expect(note).toHaveTextContent('비밀값, 개인정보, 내부용 문구를 입력하지 마세요');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each([
    ['UI_NOTICE_BANNER', '전역 공지 배너', ['내 화면 위쪽에 바로 나타나고', '다른 사용자에게는 화면을 새로 열 때']],
    ['UI_DEFAULT_PAGE_SIZE', '기본 페이지 크기', ['제조 BOM 원본 비교', '관리자 변경 기록', '더 보기', '조회 상한과 내보내기 범위는 바뀌지 않습니다']],
    ['UPLOAD_POLICY_NOTICE', '파일 업로드 정책 안내', ['문서 체크인', '파일 선택란에 표시', '20MB 용량 제한과 업로드 정책은 바뀌지 않습니다']],
    ['SESSION_IDLE_NOTICE', '세션 만료 안내', ['실제 로그인 후', '화면 상단에서 펼쳐', '데모에서는 숨깁니다', '세션 만료 시각과 자동 로그아웃 정책은 바뀌지 않습니다']],
  ] as const)('%s 입력칸은 저장 전에 공개 범위와 실제 효과를 화면과 접근성 설명으로 알린다', async (key, description, effects) => {
    const { writes } = open((req) => {
      if (req.method !== 'GET' || req.apiPath !== '/admin/settings') return;
      const numeric = key === 'UI_DEFAULT_PAGE_SIZE';
      return jsonResponse({ items: [{ ...(numeric ? size : banner), key, description }] });
    });
    const input = await screen.findByLabelText(description);
    for (const text of ['로그인한 모든 사용자가 볼 수 있습니다', '비밀번호나 토큰 같은 비밀값, 개인정보', '저장하면 내 화면에는 바로 반영', '앱을 다시 열거나 새로고침', ...effects]) {
      expect(input).toHaveAccessibleDescription(expect.stringContaining(text));
    }
    expect(screen.getByText(new RegExp(effects[0]))).toBeVisible();
    expect(writes()).toHaveLength(0);
  });

  it.each([{}, { items: [] }, { UI_NOTICE_BANNER: '  ' }, null, 404, 500])('공개 설정 응답 %j에서는 조용히 배너를 숨긴다', async (body) => {
    const { calls } = open((req) => {
      if (req.apiPath === '/settings/public') return typeof body === 'number' ? apiErrorResponse(body, 'ERROR') : jsonResponse(body);
    });
    await screen.findByLabelText(banner.description);
    await settle();
    expect(calls.some((req) => req.apiPath === '/settings/public')).toBe(true);
    expect(screen.queryByTestId('notice-banner')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
