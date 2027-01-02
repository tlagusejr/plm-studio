import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import type { Eco, EcoItem, Ecr, PdmDocument, PdmScope } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeRevision,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const ON = { documentFileRequired: true, checkoutRecovery: true, ecoCancellation: true };

function makeDocument(overrides: Partial<PdmDocument> = {}): PdmDocument {
  const revision = makeRevision();
  return {
    id: 'doc-1',
    number: 'DOC-1',
    title: '도면',
    ownerId: 'u-engineer',
    revision,
    latestRevisionId: revision.revisionId,
    file: null,
    checkout: { userId: 'u-engineer', checkedOutAt: '2026-12-23T01:02:03.456789Z', baseRevisionId: revision.revisionId },
    ...overrides,
  };
}

const docItem = (fileAttached: boolean | null | undefined, id = 'doc-1'): EcoItem => ({
  entityType: 'DOCUMENT',
  entityId: id,
  number: id.toUpperCase(),
  name: '도면',
  from: null,
  to: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' },
  ...(fileAttached === undefined ? {} : { fileAttached }),
});

function makeEco(overrides: Partial<Eco> = {}): Eco {
  return {
    id: 'eco-1',
    number: 'ECO-1',
    title: '변경',
    reason: null,
    ownerId: 'u-engineer',
    status: 'DRAFT',
    items: [],
    lastApprovalId: null,
    ecnId: null,
    ecrId: 'ecr-1',
    ...overrides,
  };
}

function server(options: {
  scope?: Partial<PdmScope>;
  document?: PdmDocument;
  eco?: Eco;
  ecr?: Ecr;
  onWrite?: (req: MockRequest, state: { document?: PdmDocument; eco?: Eco; version: number }) => Response;
  /** 읽기를 붙잡거나 실패로 답한다. */
  onRead?: (req: MockRequest) => Promise<void> | Response | undefined;
}) {
  const state = { document: options.document, eco: options.eco, version: 5 };
  const writes: { path: string; ifMatch: string | null; body: unknown }[] = [];
  installMockFetch(async (req) => {
    const early = req.method === 'GET' ? await options.onRead?.(req) : undefined;
    if (early) return early;
    if (req.method !== 'GET') {
      writes.push({ path: req.pathname.replace(BASE, ''), ifMatch: req.headers.get('If-Match'), body: req.body });
      return options.onWrite?.(req, state);
    }
    const one = (item: unknown) => jsonResponse({ scopeVersion: state.version, item });
    const many = (items: unknown[]) => jsonResponse({ scopeVersion: state.version, items });
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ scopeVersion: state.version, ...options.scope })] });
    }
    if (req.pathname === `${BASE}/documents`) return many(state.document ? [state.document] : []);
    if (req.pathname === `${BASE}/documents/doc-1`) return one(state.document);
    if (req.pathname === `${BASE}/documents/doc-1/revisions`) {
      return many(state.document ? [{ revision: state.document.revision, file: state.document.file }] : []);
    }
    if (req.pathname === `${BASE}/ecos`) return many(state.eco ? [state.eco] : []);
    if (req.pathname === `${BASE}/ecos/eco-1`) return one(state.eco);
    if (req.pathname === `${BASE}/ecos/eco-1/impact`) return one({ ecoId: 'eco-1', partial: false, items: [] });
    if (req.pathname === `${BASE}/ecrs`) return many(options.ecr ? [options.ecr] : []);
    if (req.pathname === `${BASE}/ecrs/ecr-1`) return one(options.ecr);
    return undefined;
  });
  return { state, writes };
}

const openDocument = (login: string) =>
  renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login });
const openEco = (login = 'engineer') =>
  renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login });

beforeEach(() => window.localStorage.removeItem(LOCALE_STORAGE_KEY));

/** 누르고 있는 Enter의 반복 한 번. 막지 않으면 브라우저는 입력 칸에서는 양식을 보내고, 단추에서는 그 단추를 누른다. */
const repeatEnter = () => {
  const target = document.activeElement as HTMLElement;
  if (!fireEvent.keyDown(target, { key: 'Enter', code: 'Enter', repeat: true })) return;
  if (target instanceof HTMLButtonElement) fireEvent.click(target);
  else if (target instanceof HTMLInputElement && target.form) fireEvent.submit(target.form);
};

describe.each([
  {
    name: '체크아웃 복구', id: 'pdm-doc-recover-checkout', number: 'DOC-1', detail: /\/documents\/doc-1$/,
    options: { scope: { policies: ON }, document: makeDocument() }, show: () => openDocument('pm'),
  },
  {
    name: 'ECO 취소', id: 'pdm-eco-cancel', number: 'ECO-1', detail: /\/ecos\/eco-1$/,
    options: { scope: { myRole: 'EDITOR' as const, policies: ON }, eco: makeEco() }, show: () => openEco(),
  },
])('$name에서 누르고 있는 Enter', ({ id, number, detail, options, show }) => {
  it.each(['confirm', 'submit'])('거절된 요청을 되풀이하지 않고, 다시 읽은 뒤 초점을 오류로 옮긴다 (%s)', async (from) => {
    let release: (() => void) | null = null;
    let hold = false;
    const { writes } = server({
      ...options,
      onWrite: () => {
        hold = true;
        return apiErrorResponse(409, 'STALE_VERSION', '먼저 바뀌었습니다.');
      },
      onRead: (req) => (hold && detail.test(req.pathname) ? new Promise<void>((resolve) => { release = resolve; }) : undefined),
    });
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId(`${id}-btn`));
    await user.type(screen.getByTestId(`${id}-reason`), '정리');
    await user.type(screen.getByTestId(`${id}-confirm`), number);
    screen.getByTestId(`${id}-${from}`).focus();
    await user.keyboard('{Enter>}');
    await waitFor(() => expect(release).not.toBeNull());
    repeatEnter();
    expect(writes).toHaveLength(1);
    expect(screen.getByTestId(`${id}-modal`)).toBeInTheDocument();

    hold = false;
    await act(async () => release!());
    await waitFor(() => expect(document.activeElement).toContainElement(screen.getByTestId('stale-version-banner')));
    repeatEnter();
    repeatEnter();
    await user.keyboard('{/Enter}');
    expect(writes).toHaveLength(1);
    expect(screen.getByTestId(`${id}-reason`)).toHaveValue('정리');

    // 손을 떼고 새로 누르면 보낸다.
    screen.getByTestId(`${id}-confirm`).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toHaveLength(2));
  });
});

describe('체크아웃 복구', () => {
  it('정책을 켠 범위의 관리자가 사유와 문서 번호를 입력해야 본 체크아웃 그대로 보낸다', async () => {
    const { writes } = server({
      scope: { policies: ON },
      document: makeDocument(),
      onWrite: (_req, state) => {
        state.version += 1;
        state.document = { ...state.document!, checkout: null };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.document });
      },
    });
    openDocument('pm');
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-doc-recover-checkout-btn'));
    const modal = await screen.findByTestId('pdm-doc-recover-checkout-modal');
    const submit = within(modal).getByTestId('pdm-doc-recover-checkout-submit');
    expect(submit).toBeDisabled();
    await user.type(within(modal).getByTestId('pdm-doc-recover-checkout-reason'), '퇴사자 정리');
    await user.type(within(modal).getByTestId('pdm-doc-recover-checkout-confirm'), 'DOC-2');
    expect(submit).toBeDisabled();
    await user.clear(within(modal).getByTestId('pdm-doc-recover-checkout-confirm'));
    await user.type(within(modal).getByTestId('pdm-doc-recover-checkout-confirm'), 'doc-1');
    await user.click(submit);
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-recover-checkout-modal')).not.toBeInTheDocument());
    expect(writes).toEqual([
      {
        path: '/documents/doc-1/recover-checkout',
        ifMatch: '"5"',
        body: {
          holderId: 'u-engineer',
          baseRevisionId: 'rev-a1',
          checkedOutAt: '2026-12-23T01:02:03.456789Z',
          reason: '퇴사자 정리',
          confirmNumber: 'doc-1',
        },
      },
    ]);
  });

  it('거절된 사이 보유자가 바뀌면 사유를 남긴 채 다시 보내지 못하게 한다', async () => {
    const { writes } = server({
      scope: { policies: ON },
      document: makeDocument(),
      onWrite: (_req, state) => {
        state.version += 1;
        state.document = makeDocument({
          checkout: { userId: 'u-qa', checkedOutAt: '2026-12-23T05:00:00Z', baseRevisionId: 'rev-a1' },
        });
        return apiErrorResponse(409, 'STALE_VERSION', '체크아웃 상태가 바뀌었습니다.');
      },
    });
    openDocument('pm');
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-doc-recover-checkout-btn'));
    await user.type(screen.getByTestId('pdm-doc-recover-checkout-reason'), '정리');
    await user.type(screen.getByTestId('pdm-doc-recover-checkout-confirm'), 'DOC-1');
    await user.click(screen.getByTestId('pdm-doc-recover-checkout-submit'));
    expect(await screen.findByTestId('pdm-doc-recover-checkout-changed')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-recover-checkout-submit')).toBeDisabled();
    expect(screen.getByTestId('pdm-doc-recover-checkout-reason')).toHaveValue('정리');
    expect(writes).toHaveLength(1);
  });

  it.each([
    ['정책이 없는 범위', { }, 'pm'],
    ['편집자', { policies: ON, myRole: 'EDITOR' as const }, 'pm'],
    ['체크아웃 본인', { policies: ON }, 'engineer'],
  ])('%s에게는 버튼을 보이지 않는다', async (_name, scope, login) => {
    server({ scope, document: makeDocument() });
    openDocument(login);
    // 번호는 목록에도 있다. 상세를 받은 뒤에만 나오는 상세의 번호를 기다린다.
    await within(await screen.findByTestId('pdm-doc-detail')).findByText('DOC-1', { selector: 'span' });
    expect(screen.queryByTestId('pdm-doc-recover-checkout-btn')).not.toBeInTheDocument();
  });
});

describe('쓰지 않은 ECO 취소', () => {
  it('영어 화면에서도 사유와 번호를 받아 취소하고 취소 이력을 보여 준다', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const { writes } = server({
      scope: { myRole: 'EDITOR', policies: ON },
      eco: makeEco(),
      onWrite: (_req, state) => {
        state.version += 1;
        state.eco = makeEco({
          status: 'CANCELLED',
          cancellation: { reason: 'Wrong approach', cancelledBy: 'u-engineer', cancelledAt: '2026-12-23T00:00:00Z' },
        });
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.eco });
      },
    });
    openEco();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cancel ECO' }));
    await user.type(screen.getByLabelText('Reason (required, up to 500 characters)'), 'Wrong approach');
    await user.type(screen.getByLabelText('Type the number ECO-1 to confirm'), 'ECO-1');
    await user.click(screen.getByTestId('pdm-eco-cancel-submit'));
    expect(await screen.findByTestId('pdm-eco-cancellation')).toHaveTextContent('Wrong approach');
    expect(writes).toEqual([{ path: '/ecos/eco-1/cancel', ifMatch: '"5"', body: { reason: 'Wrong approach', confirmNumber: 'ECO-1' } }]);
    expect(screen.queryByTestId('pdm-eco-cancel-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-eco-submit-btn')).toBeDisabled();
  });

  it.each([
    ['ko', 'ECO ECO-1을(를) 취소했습니다.', /취소했습니다.*최신 상태를 불러오지 못했습니다/, '다시 시도'],
    ['en', 'ECO ECO-1 was cancelled.', /was cancelled.*latest state could not be loaded/, 'Retry'],
  ])('취소했다고 알리고, 다시 읽지 못하면 그 사실과 다시 시도를 함께 보여 준다 (%s)', async (locale, done, unread, retry) => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    let fail = true;
    let cancelled = false;
    const { writes } = server({
      scope: { myRole: 'EDITOR', policies: ON },
      eco: makeEco(),
      onWrite: (_req, state) => {
        cancelled = true;
        state.version += 1;
        state.eco = makeEco({ status: 'CANCELLED', cancellation: { reason: '정리', cancelledBy: 'u-engineer', cancelledAt: '2026-12-23T00:00:00Z' } });
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.eco });
      },
      onRead: (req) => (cancelled && fail && req.pathname.endsWith('/ecos/eco-1') ? apiErrorResponse(503, 'UNAVAILABLE', '잠시 뒤') : undefined),
    });
    openEco();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-eco-cancel-btn'));
    await user.type(screen.getByTestId('pdm-eco-cancel-reason'), '정리');
    await user.type(screen.getByTestId('pdm-eco-cancel-confirm'), 'ECO-1');
    await user.keyboard('{Enter}');
    const notice = await screen.findByTestId('pdm-eco-cancel-done');
    await waitFor(() => expect(notice).toHaveTextContent(unread));
    expect(notice).toHaveFocus();
    expect(notice).toHaveAttribute('lang', locale);
    expect(screen.queryByText(/변경은 저장됐지만/)).toBeNull();
    fail = false;
    await user.click(screen.getByRole('button', { name: retry }));
    expect(await screen.findByTestId('pdm-eco-cancellation')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-eco-cancel-done')).toHaveTextContent(done);
    expect(screen.getByTestId('pdm-eco-cancel-done')).not.toHaveTextContent(unread);
    expect(writes).toHaveLength(1);
  });

  it('대상이 있으면 막고, 상신한 적이 있거나 정책이 꺼져 있으면 보이지 않는다', async () => {
    server({ scope: { myRole: 'EDITOR', policies: ON }, eco: makeEco({ items: [docItem(true)] }) });
    const first = openEco();
    expect(await screen.findByTestId('pdm-eco-cancel-btn')).toBeDisabled();
    first.unmount();

    server({ scope: { myRole: 'EDITOR', policies: ON }, eco: makeEco({ lastApprovalId: 'appr-1' }) });
    const second = openEco();
    await screen.findByTestId('pdm-eco-edit-form');
    expect(screen.queryByTestId('pdm-eco-cancel-btn')).not.toBeInTheDocument();
    second.unmount();

    server({ scope: { myRole: 'EDITOR' }, eco: makeEco() });
    openEco();
    await screen.findByTestId('pdm-eco-edit-form');
    expect(screen.queryByTestId('pdm-eco-cancel-btn')).not.toBeInTheDocument();
  });

  it('ECR은 취소한 이전 ECO를 보여 주고 새 ECO를 만들 수 있다', async () => {
    const ecr: Ecr = {
      id: 'ecr-1',
      number: 'ECR-1',
      title: '요청',
      reason: '강도 부족',
      ownerId: 'u-engineer',
      status: 'APPROVED',
      draftRevision: 1,
      items: [],
      lastApprovalId: 'appr-1',
      ecoId: null,
      ecoNumber: null,
      ecoStatus: null,
      cancelledEcos: [{ ecoId: 'eco-1', ecoNumber: 'ECO-1', cancelledAt: '2026-12-23T00:00:00Z' }],
    };
    server({ scope: { myRole: 'EDITOR', policies: ON }, ecr });
    renderWithProviders(<PdmEcrPage />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-1'], login: 'engineer' });
    const previous = await screen.findByTestId('pdm-ecr-cancelled-ecos');
    expect(within(previous).getByRole('link', { name: /ECO-1/ })).toHaveAttribute('href', '/pdm/eco?scope=scope-1&eco=eco-1');
    expect(screen.getByTestId('pdm-ecr-create-eco-btn')).toBeEnabled();
  });
});

describe('파일 없는 문서 표시', () => {
  it('초안 목록은 없다고 확인된 대상에만 표시하고 정책에 맞는 설명을 붙인다', async () => {
    server({
      scope: { myRole: 'EDITOR', policies: ON },
      eco: makeEco({ items: [docItem(false), docItem(true, 'doc-2'), docItem(null, 'doc-3'), docItem(undefined, 'doc-4')] }),
    });
    openEco();
    const list = await screen.findByTestId('pdm-eco-item-list');
    const notices = within(list).getAllByTestId('pdm-missing-file');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent('파일 없음');
    expect(notices[0]).toHaveTextContent('파일을 체크인해야 상신과 최종 승인을 할 수 있습니다.');
    expect(within(list).getAllByRole('listitem')[0]).toContainElement(notices[0]);
  });

  it('검토 표에도 표시한다', async () => {
    server({ scope: { myRole: 'VIEWER' }, eco: makeEco({ status: 'IN_REVIEW', items: [docItem(false)] }) });
    openEco('viewer');
    expect(within(await screen.findByTestId('pdm-eco-items-table')).getByTestId('pdm-missing-file')).toHaveTextContent('파일 없음');
  });

  it('대상을 고를 때 고른 개정의 파일 여부를 알린다', async () => {
    server({ scope: { myRole: 'EDITOR' }, document: makeDocument({ checkout: null }), eco: makeEco() });
    openEco();
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByTestId('pdm-eco-item-type'), 'DOCUMENT');
    await screen.findByRole('option', { name: /DOC-1/ });
    await user.selectOptions(screen.getByTestId('pdm-eco-item-entity'), 'doc-1');
    expect(await screen.findByTestId('pdm-eco-picker-missing-file')).toHaveTextContent('이대로 상신하면 파일 없이 발행됩니다.');
    expect(screen.getByTestId('pdm-eco-item-to')).toHaveTextContent('파일 없음');
  });
});
