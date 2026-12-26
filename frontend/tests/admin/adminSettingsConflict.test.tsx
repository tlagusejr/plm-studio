import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SettingKey, SystemSetting } from '../../src/api/settings';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockHandler, type MockRequest } from '../httpMocks';
import { renderApp, settle } from '../lateWriteHarness';

const BANNER = '전역 공지 배너';
const SIZE = '기본 페이지 크기';
const UPLOAD = '파일 업로드 정책 안내';
const KEEP = '내 변경 유지';
const USE_LATEST = '내 변경 버리고 최신 값 사용';
const users = [{ id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const }, ...DEFAULT_DEMO_USERS];

/** If-Match를 지키는 서버. rival은 다른 관리자가 먼저 저장한 상황을 만든다. */
async function open(initial: Partial<Record<SettingKey, string | number>> = {}, intercept?: MockHandler) {
  const calls: MockRequest[] = [];
  const row = (key: SettingKey, description: string, fallback: string | number, version: number): SystemSetting => ({
    key, description, value: initial[key] ?? fallback, valueType: typeof fallback === 'number' ? 'INTEGER' : 'STRING', isPublic: true, version,
  });
  const items = [row('UI_NOTICE_BANNER', BANNER, '', 3), row('UI_DEFAULT_PAGE_SIZE', SIZE, 20, 1), row('UPLOAD_POLICY_NOTICE', UPLOAD, '', 7)];
  const find = (key: string) => items.find((item) => item.key === key)!;
  stubFetch(async (req) => {
    calls.push(req);
    const response = await intercept?.(req);
    if (response) return response;
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: items[0].value });
    if (req.apiPath === '/admin/settings') return jsonResponse({ items });
    if (req.method === 'PUT') {
      const setting = find(req.apiPath.split('/').pop()!);
      if (req.ifMatch !== `"${setting.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
      if (setting.value !== req.body.value) Object.assign(setting, { value: req.body.value, version: setting.version + 1 });
      return jsonResponse(setting);
    }
  }, { users, emptyProjects: true });
  renderApp('/admin/settings', 'admin');
  await screen.findByLabelText(BANNER);
  const form = (label: string) => within(screen.getByLabelText(label).closest('form')!);
  return {
    user: userEvent.setup(),
    form,
    input: (label: string) => screen.getByLabelText<HTMLInputElement>(label),
    save: (label: string) => screen.getByRole('button', { name: `${label} 저장` }),
    rival: (key: SettingKey, value: string | number) => Object.assign(find(key), { value, version: find(key).version + 1 }),
    writes: () => calls.filter((req) => req.method === 'PUT').map((req) => [req.ifMatch, req.body.value]),
  };
}

type Page = Awaited<ReturnType<typeof open>>;

/** 다른 관리자가 먼저 저장한 뒤 내 초안을 저장해 409를 받는다. */
async function conflict({ user, input, save, form, rival }: Page, draft: string, theirs: string) {
  await user.clear(input(BANNER));
  await user.type(input(BANNER), draft);
  rival('UI_NOTICE_BANNER', theirs);
  await user.click(save(BANNER));
  await form(BANNER).findByTestId('stale-version-banner');
}

const reload = ({ user, form }: Page, label = BANNER) => user.click(form(label).getByTestId('stale-reload-btn'));

describe('시스템 설정의 충돌 복구', () => {
  it.each([['다른 값', '다른 공지'], ['편집 시작 값과 같은 값', '']])(
    '409 뒤 초안을 편집 시작 값으로 되돌려도 더 새로운 버전의 %s을 읽으면 잠금이 풀린다',
    async (_, theirs) => {
      const page = await open();
      const { user, input, save, form, writes } = page;
      await conflict(page, '작성 중', theirs);
      await user.clear(input(BANNER));
      await reload(page);
      await waitFor(() => expect(form(BANNER).queryByTestId('stale-version-banner')).toBeNull());
      expect(input(BANNER)).toHaveValue(theirs);
      expect(input(BANNER)).toHaveFocus();
      expect(form(BANNER).getByRole('status')).toHaveTextContent('최신 값을 불러왔습니다');
      expect(writes()).toEqual([['"3"', '작성 중']]);

      await user.clear(input(BANNER));
      await user.type(input(BANNER), '다시 작성');
      await user.click(save(BANNER));
      expect(await form(BANNER).findByText('저장했습니다.')).toBeVisible();
      expect(writes().slice(1)).toEqual([['"4"', '다시 작성']]);
    },
  );

  it('두 번 연속 충돌해도 내 변경을 유지하고, 직접 저장할 때만 확인한 최신 버전으로 보낸다', async () => {
    const page = await open();
    const { user, input, save, form, rival, writes } = page;
    await conflict(page, '내 공지', '상대 공지 1');
    expect(input(BANNER)).toHaveFocus();
    for (const [round, version] of [[1, 4], [2, 5]] as const) {
      await reload(page);
      const panel = await form(BANNER).findByRole('alert');
      expect(panel).toHaveTextContent(`상대 공지 ${round}`);
      expect(panel).toHaveFocus();
      expect(input(BANNER)).toHaveValue('내 공지');
      expect(save(BANNER)).toBeDisabled();
      await user.tab();
      expect(form(BANNER).getByRole('button', { name: KEEP })).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(input(BANNER)).toHaveFocus();
      expect(input(BANNER)).toHaveValue('내 공지');
      expect(form(BANNER).queryByRole('alert')).toBeNull();
      await settle();
      expect(writes()).toHaveLength(round);
      if (round === 1) rival('UI_NOTICE_BANNER', '상대 공지 2');
      await user.click(save(BANNER));
      if (round === 1) await form(BANNER).findByTestId('stale-version-banner');
      expect(writes()[round]).toEqual([`"${version}"`, '내 공지']);
    }
    expect(await form(BANNER).findByText('저장했습니다.')).toBeVisible();
    expect(save(BANNER)).toBeDisabled();
    expect(writes()).toHaveLength(3);
  });

  it('최신 값을 고르면 저장하지 않고 입력칸으로 돌아가며, 이어서 편집한 값은 그 버전으로 저장한다', async () => {
    const page = await open();
    const { user, input, save, form, writes } = page;
    await conflict(page, '내 공지', '상대 공지');
    await reload(page);
    await user.click(await form(BANNER).findByRole('button', { name: USE_LATEST }));
    expect(input(BANNER)).toHaveValue('상대 공지');
    expect(input(BANNER)).toHaveFocus();
    expect(save(BANNER)).toBeDisabled();
    expect(writes()).toHaveLength(1);
    await user.type(input(BANNER), ' 보완');
    await user.click(save(BANNER));
    await form(BANNER).findByText('저장했습니다.');
    expect(writes()[1]).toEqual(['"4"', '상대 공지 보완']);
  });

  it.each([['같은 버전', 3], ['오래된 버전', 2]])('%s의 답으로는 저장을 열지 않고 다시 읽도록 안내한다', async (_, version) => {
    let old = true;
    let reads = 0;
    const page = await open({}, (req) => {
      if (req.apiPath !== '/admin/settings' || ++reads === 1 || !old) return;
      return jsonResponse({ items: [{ key: 'UI_NOTICE_BANNER', description: BANNER, value: '예전 공지', valueType: 'STRING', isPublic: true, version }] });
    });
    const { user, input, save, form, writes } = page;
    await conflict(page, '내 공지', '상대 공지');
    await reload(page);
    expect(await form(BANNER).findByText(/아직 최신 값을 확인하지 못했습니다/)).toBeVisible();
    expect(input(BANNER)).toHaveValue('내 공지');
    await user.type(input(BANNER), '!');
    expect(save(BANNER)).toBeDisabled();
    old = false;
    await reload(page);
    await user.click(await form(BANNER).findByRole('button', { name: KEEP }));
    expect(form(BANNER).queryByText(/아직 최신 값을 확인하지 못했습니다/)).toBeNull();
    await user.click(save(BANNER));
    await form(BANNER).findByText('저장했습니다.');
    expect(writes()).toEqual([['"3"', '내 공지'], ['"4"', '내 공지!']]);
  });

  it('다시 읽기가 실패하면 초안과 잠금을 유지하고 다시 시도할 수 있다', async () => {
    let reads = 0;
    const page = await open({}, (req) => {
      if (req.apiPath === '/admin/settings' && ++reads === 2) return apiErrorResponse(500, 'INTERNAL_ERROR');
    });
    const { input, save, form, writes } = page;
    await conflict(page, '내 공지', '상대 공지');
    await reload(page);
    expect(await form(BANNER).findByText(/아직 최신 값을 확인하지 못했습니다/)).toBeVisible();
    expect(input(BANNER)).toHaveValue('내 공지');
    expect(save(BANNER)).toBeDisabled();
    await reload(page);
    expect(await form(BANNER).findByRole('button', { name: KEEP })).toBeVisible();
    expect(input(BANNER)).toHaveValue('내 공지');
    expect(writes()).toHaveLength(1);
  });

  it('충돌은 키마다 따로 처리하고 다른 항목의 초안과 버전을 바꾸지 않는다', async () => {
    const page = await open();
    const { user, input, save, form, writes } = page;
    await user.type(input(UPLOAD), '업로드 초안');
    await conflict(page, '내 공지', '상대 공지');
    expect(save(UPLOAD)).toBeEnabled();
    await reload(page);
    await form(BANNER).findByRole('button', { name: KEEP });
    expect(input(UPLOAD)).toHaveValue('업로드 초안');
    expect(form(UPLOAD).queryByRole('alert')).toBeNull();
    await user.click(save(UPLOAD));
    await form(UPLOAD).findByText('저장했습니다.');
    expect(writes()[1]).toEqual(['"7"', '업로드 초안']);
    expect(form(BANNER).getByRole('button', { name: KEEP })).toBeVisible();
    expect(input(BANNER)).toHaveValue('내 공지');
  });

  it('늦게 온 앞선 조회의 답은 이미 고른 초안을 덮지 않는다', async () => {
    let reads = 0;
    let answerLate!: () => void;
    const page = await open({}, (req) => {
      if (req.apiPath !== '/admin/settings' || ++reads !== 2) return;
      return new Promise<Response>((resolve) => {
        answerLate = () => resolve(jsonResponse({ items: [{ key: 'UI_NOTICE_BANNER', description: BANNER, value: '늦은 공지', valueType: 'STRING', isPublic: true, version: 9 }] }));
      });
    });
    const { user, input, save, form } = page;
    await conflict(page, '내 공지', '상대 공지');
    await reload(page);
    await reload(page);
    await user.click(await form(BANNER).findByRole('button', { name: KEEP }));
    await act(async () => answerLate());
    await settle();
    expect(input(BANNER)).toHaveValue('내 공지');
    expect(form(BANNER).queryByRole('alert')).toBeNull();
    expect(save(BANNER)).toBeEnabled();
  });

  it.each([['성공', true], ['409', false]])('저장 응답보다 목록이 먼저 와도 %s 결과에 맞게 초안을 지킨다', async (_, success) => {
    let answer!: () => void;
    let held = false;
    const page = await open({}, (req) => {
      if (req.method !== 'PUT' || !req.apiPath.endsWith('/UI_NOTICE_BANNER')) return;
      held = true;
      return new Promise<Response>((resolve) => {
        answer = () => resolve(success
          ? jsonResponse({ key: 'UI_NOTICE_BANNER', description: BANNER, value: '내 공지', valueType: 'STRING', isPublic: true, version: 4 })
          : apiErrorResponse(409, 'STALE_VERSION'));
      });
    });
    const { user, input, save, form, rival, writes } = page;
    await user.type(input(UPLOAD), '업로드 초안');
    rival('UPLOAD_POLICY_NOTICE', '상대 업로드');
    await user.click(save(UPLOAD));
    await form(UPLOAD).findByTestId('stale-reload-btn');
    await user.type(input(BANNER), '내 공지');
    await user.click(save(BANNER));
    await waitFor(() => expect(held).toBe(true));
    rival('UI_NOTICE_BANNER', success ? '내 공지' : '상대 공지');
    await reload(page, UPLOAD);
    await form(UPLOAD).findByRole('button', { name: KEEP });
    expect(form(BANNER).queryByRole('button', { name: KEEP })).toBeNull();
    await act(async () => answer());
    await settle();
    expect(input(BANNER)).toHaveValue('내 공지');
    expect(input(UPLOAD)).toHaveValue('업로드 초안');
    if (success) {
      expect(form(BANNER).getByText('저장했습니다.')).toBeVisible();
      expect(form(BANNER).queryByRole('alert')).toBeNull();
    } else {
      expect(form(BANNER).getByRole('alert')).toHaveTextContent('상대 공지');
      expect(form(BANNER).getByRole('button', { name: KEEP })).toBeVisible();
    }
    expect(save(BANNER)).toBeDisabled();
    expect(writes()).toHaveLength(2);
  });

  it('유지한 변경이 최신 값과 같으면 저장할 것이 없고, 다르면 화면을 떠날 때 묻는다', async () => {
    const page = await open();
    const { user, form, save, writes, input } = page;
    const nav = within(screen.getByRole('navigation', { name: '관리자 화면' }));
    await conflict(page, '같은 공지', '같은 공지');
    await reload(page);
    await user.click(await form(BANNER).findByRole('button', { name: KEEP }));
    expect(form(BANNER).getByRole('status')).toHaveTextContent('저장할 변경이 없습니다');
    expect(save(BANNER)).toBeDisabled();
    await user.type(input(BANNER), '!');
    await user.click(nav.getByRole('link', { name: '변경 기록' }));
    await user.click(await screen.findByTestId('unsaved-stay-btn'));
    expect(input(BANNER)).toHaveValue('같은 공지!');
    await user.type(input(BANNER), '{Backspace}');
    await user.click(nav.getByRole('link', { name: '변경 기록' }));
    expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('admin-settings-page')).toBeNull());
    expect(writes()).toHaveLength(1);
  });
});

describe('페이지 크기 입력의 정리', () => {
  it('037은 저장된 37과 같은 값이므로 저장과 미저장 경고 없이 37로 정리한다', async () => {
    const { user, input, save, writes } = await open({ UI_DEFAULT_PAGE_SIZE: 37 });
    await user.clear(input(SIZE));
    await user.type(input(SIZE), '037');
    expect(save(SIZE)).toBeDisabled();
    fireEvent.submit(input(SIZE).closest('form')!);
    await user.tab();
    expect(input(SIZE).value).toBe('37');
    await user.click(within(screen.getByRole('navigation', { name: '관리자 화면' })).getByRole('link', { name: '변경 기록' }));
    await waitFor(() => expect(screen.queryByTestId('admin-settings-page')).toBeNull());
    expect(screen.queryByTestId('unsaved-changes-modal')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it.each([['단추', false], ['Enter', true]])('20을 037로 바꿔 %s로 저장하면 37을 한 번만 보낸다', async (_, enter) => {
    const { user, input, save, form, writes } = await open();
    await user.clear(input(SIZE));
    await user.type(input(SIZE), enter ? '037{Enter}' : '037');
    if (!enter) await user.click(save(SIZE));
    await form(SIZE).findByText('저장했습니다.');
    expect(input(SIZE).value).toBe('37');
    expect(save(SIZE)).toBeDisabled();
    expect(writes()).toEqual([['"1"', 37]]);
  });

  it.each(['', '37.5', '9', '101'])('잘못된 값 %j은 정리하지도 보내지도 않는다', async (value) => {
    const { user, input, save, writes } = await open();
    await user.clear(input(SIZE));
    if (value) await user.type(input(SIZE), value);
    await user.tab();
    expect(input(SIZE).value).toBe(value);
    await user.click(save(SIZE));
    await settle();
    expect(writes()).toEqual([]);
  });
});
