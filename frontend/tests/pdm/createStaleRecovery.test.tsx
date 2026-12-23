import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { AppRoutes } from '../../src/App';
import type { PdmMember } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makePart,
  makeScope,
  renderWithProviders,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';

interface CreateCase {
  name: string;
  /** 화면 경로이자 목록·생성 API 경로. */
  path: 'parts' | 'documents' | 'boms';
  page: string;
  openButton: string;
  modal: string;
  submit: string;
  /** 입력 testid와 사용자가 넣는 값. */
  draft: Array<[testId: string, value: string]>;
  payload: Record<string, unknown>;
}

const CASES: CreateCase[] = [
  {
    name: '품목',
    path: 'parts',
    page: '/pdm/parts',
    openButton: 'pdm-open-create-part-btn',
    modal: 'pdm-create-part-modal',
    submit: 'pdm-create-part-submit',
    draft: [
      ['pdm-part-number-input', 'P-99'],
      ['pdm-part-name-input', '신규 품목'],
      ['pdm-part-description-input', '충돌 뒤에도 남을 설명'],
    ],
    payload: { number: 'P-99', name: '신규 품목', description: '충돌 뒤에도 남을 설명' },
  },
  {
    name: '문서',
    path: 'documents',
    page: '/pdm/documents',
    openButton: 'pdm-open-create-doc-btn',
    modal: 'pdm-create-doc-modal',
    submit: 'pdm-create-doc-submit',
    draft: [
      ['pdm-doc-number-input', 'DOC-99'],
      ['pdm-doc-title-input', '신규 문서'],
    ],
    payload: { number: 'DOC-99', title: '신규 문서' },
  },
  {
    name: 'BOM',
    path: 'boms',
    page: '/pdm/bom',
    openButton: 'pdm-open-create-bom-btn',
    modal: 'pdm-create-bom-modal',
    submit: 'pdm-bom-create-submit',
    draft: [['pdm-bom-create-part', 'part-1']],
    payload: { rootPartId: 'part-1', rootPartRevisionId: 'rev-a1', usage: 'EBOM' },
  },
];

/** If-Match가 현재 범위 버전과 다르면 실제 서버처럼 409 STALE_VERSION으로 거절한다. */
function setupCreate({ path }: CreateCase) {
  const server = { version: 10, listFails: false };
  const posts: Array<{ login: string | null; ifMatch: string | null; body: unknown }> = [];
  let members = [
    { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
    { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
  ] as PdmMember[];
  const stale = () => apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경');

  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ scopeVersion: server.version })] });
    }
    if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: server.version, items: members });
    if (req.pathname.startsWith(`${BASE}/members/`)) {
      if (req.headers.get('If-Match') !== `"${server.version}"`) return stale();
      const userId = req.pathname.split('/').at(-1);
      members = members.map((m) => (m.userId === userId ? { ...m, role: req.body.role } : m));
      server.version += 1;
      return jsonResponse({
        scopeId: 'scope-1',
        scopeVersion: server.version,
        result: members.find((m) => m.userId === userId),
      });
    }
    if (req.pathname === `${BASE}/${path}` && req.method === 'POST') {
      const ifMatch = req.headers.get('If-Match');
      posts.push({ login: req.demoUser, ifMatch, body: req.body });
      if (ifMatch !== `"${server.version}"`) return stale();
      server.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: { id: 'created-1' } }, 201);
    }
    if (req.pathname === `${BASE}/${path}` && server.listFails) {
      return apiErrorResponse(503, 'UNAVAILABLE', '목록 재조회 실패');
    }
    if (req.pathname === `${BASE}/parts`) {
      return jsonResponse({ scopeVersion: server.version, items: path === 'boms' ? [makePart()] : [] });
    }
    if (req.pathname === `${BASE}/${path}`) return jsonResponse({ scopeVersion: server.version, items: [] });
    return undefined;
  });
  return { server, posts };
}

async function renderPage(testCase: CreateCase) {
  renderWithProviders(<AppRoutes />, { entries: [`${testCase.page}?scope=scope-1`], login: 'pm' });
  await waitFor(() => expect(screen.getByTestId(testCase.openButton)).toBeEnabled());
  return userEvent.setup();
}

async function openCreate(user: UserEvent, testCase: CreateCase) {
  await waitFor(() => expect(screen.getByTestId(testCase.openButton)).toBeEnabled());
  await user.click(screen.getByTestId(testCase.openButton));
  return screen.findByTestId(testCase.modal);
}

async function fillDraft(user: UserEvent, modal: HTMLElement, { draft }: CreateCase) {
  for (const [testId, value] of draft) {
    const input = within(modal).getByTestId(testId);
    if (input instanceof HTMLSelectElement) {
      await waitFor(() => expect(input.querySelector(`option[value="${value}"]`)).not.toBeNull());
      await user.selectOptions(input, value);
    } else {
      await user.click(input);
      await user.paste(value);
    }
  }
}

function expectDraft(modal: HTMLElement, { draft }: CreateCase) {
  for (const [testId, value] of draft) expect(within(modal).getByTestId(testId)).toHaveValue(value);
}

async function submit(user: UserEvent, modal: HTMLElement, testCase: CreateCase) {
  await waitFor(() => expect(within(modal).getByTestId(testCase.submit)).toBeEnabled());
  await user.click(within(modal).getByTestId(testCase.submit));
}

async function expectCreated(testCase: CreateCase) {
  await waitFor(() => expect(screen.queryByTestId(testCase.modal)).not.toBeInTheDocument());
}

describe.each(CASES)('C-M1 $name 만들기 창의 버전 충돌 복구', (testCase) => {
  it('409 뒤 다시 불러오면 입력을 지키고 오류를 지우며 새 If-Match로 만든다', async () => {
    const { server, posts } = setupCreate(testCase);
    const user = await renderPage(testCase);
    server.version = 11;
    const modal = await openCreate(user, testCase);
    await fillDraft(user, modal, testCase);
    await submit(user, modal, testCase);

    const banner = await within(modal).findByTestId('stale-version-banner');
    expectDraft(modal, testCase);
    await user.click(within(banner).getByTestId('stale-reload-btn'));
    await waitFor(() => expect(within(modal).queryByRole('alert')).not.toBeInTheDocument());
    await waitFor(() => expect(within(modal).getByTestId(testCase.submit)).toBeEnabled());
    expectDraft(modal, testCase);
    // 거절된 만들기를 자동으로 다시 보내지 않는다.
    expect(posts.map((p) => p.ifMatch)).toEqual(['"10"']);

    await submit(user, modal, testCase);
    await expectCreated(testCase);
    expect(posts.map((p) => p.ifMatch)).toEqual(['"10"', '"11"']);
    expect(posts[1].body).toMatchObject(testCase.payload);
  });

  it('멤버를 바꾼 직후에는 새 버전으로 보내고, 그 사이 또 충돌해도 다시 불러와 만든다', async () => {
    const { server, posts } = setupCreate(testCase);
    const user = await renderPage(testCase);
    await user.click(screen.getByTestId('pdm-open-manage-scope-btn'));
    const role = await screen.findByTestId('pdm-member-role-u-engineer');
    await waitFor(() => expect(role).toBeEnabled());
    await user.selectOptions(role, 'VIEWER');
    await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent('v11'));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('pdm-scope-manage-modal')).not.toBeInTheDocument());

    const modal = await openCreate(user, testCase);
    await fillDraft(user, modal, testCase);
    server.version = 12;
    await submit(user, modal, testCase);
    await within(modal).findByTestId('stale-version-banner');
    expect(posts.map((p) => p.ifMatch)).toEqual(['"11"']);

    await user.click(within(modal).getByTestId('stale-reload-btn'));
    await submit(user, modal, testCase);
    await expectCreated(testCase);
    expect(posts.map((p) => p.ifMatch)).toEqual(['"11"', '"12"']);
  });

  it('헤더의 범위 새로고침으로 받은 새 버전을 다음 만들기에 쓴다', async () => {
    const { server, posts } = setupCreate(testCase);
    const user = await renderPage(testCase);
    server.version = 11;
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent('v11'));

    const modal = await openCreate(user, testCase);
    await fillDraft(user, modal, testCase);
    await submit(user, modal, testCase);
    await expectCreated(testCase);
    expect(posts.map((p) => p.ifMatch)).toEqual(['"11"']);
  });

  it('다시 불러오기가 실패하면 그 오류를 보여 주고, 다음 시도에서 복구한다', async () => {
    const { server, posts } = setupCreate(testCase);
    const user = await renderPage(testCase);
    const modal = await openCreate(user, testCase);
    await fillDraft(user, modal, testCase);
    server.version = 11;
    server.listFails = true;
    await submit(user, modal, testCase);
    await user.click(await within(modal).findByTestId('stale-reload-btn'));
    await waitFor(() => expect(within(modal).getByRole('alert')).toHaveTextContent('목록 재조회 실패'));
    expectDraft(modal, testCase);

    server.listFails = false;
    await submit(user, modal, testCase);
    await user.click(await within(modal).findByTestId('stale-reload-btn'));
    await waitFor(() => expect(within(modal).queryByRole('alert')).not.toBeInTheDocument());
    await submit(user, modal, testCase);
    await expectCreated(testCase);
    expect(posts.map((p) => p.ifMatch)).toEqual(['"10"', '"10"', '"11"']);
  });

  it('충돌을 다시 불러온 뒤에도 사용자를 바꾸면 이전 입력과 오류가 남지 않는다 (UI-01)', async () => {
    const { server, posts } = setupCreate(testCase);
    const user = await renderPage(testCase);
    server.version = 11;
    const modal = await openCreate(user, testCase);
    await fillDraft(user, modal, testCase);
    await submit(user, modal, testCase);
    await user.click(await within(modal).findByTestId('stale-reload-btn'));
    await waitFor(() => expect(within(modal).queryByRole('alert')).not.toBeInTheDocument());
    await user.click(within(modal).getByRole('button', { name: '취소' }));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await waitFor(() => expect(screen.getByTestId('demo-user-select')).toHaveValue('qa'));

    const reopened = await openCreate(user, testCase);
    for (const [testId] of testCase.draft) expect(within(reopened).getByTestId(testId)).toHaveValue('');
    expect(within(reopened).queryByRole('alert')).not.toBeInTheDocument();
    expect(posts.filter((p) => p.login === 'qa')).toEqual([]);
  });
});
