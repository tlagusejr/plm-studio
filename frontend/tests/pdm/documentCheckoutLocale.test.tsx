import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentFile, DocumentVersion, PdmDocument, PdmScope } from '../../src/api/types';
import { LanguageToggle } from '../../src/components/LanguageToggle';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { renderApp } from '../lateWriteHarness';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** The document checkout, file and details sections follow the selected language. Expected text is written out on purpose. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const HANGUL = /\p{Script=Hangul}/u;
// User data that contains words the screen itself translates. It must stay as entered.
const TITLE = '체크아웃 절차서';
const FILE_NAME = '체크인 사양.txt';
const NOTE = '최신 메모 {user}';
const UPLOAD_NOTICE = '공개용 파일만 올리세요.';

const TEXT = {
  ko: {
    section: '체크아웃과 체크인', heading: '체크아웃 · 체크인', fileSection: '문서 파일과 체크인 이력',
    checkout: '체크아웃', checkingOut: '체크아웃 중...', cancel: '체크아웃 취소', none: '현재 체크아웃 없음',
    holder: '체크아웃 사용자: 김설계 (engineer)', base: '기준 개정 A.1',
    other: '박피엠 (pm)님이 체크아웃했습니다. 그 사용자가 취소하거나 체크인할 때까지 다른 사용자는 체크아웃·체크인할 수 없습니다.',
    file: '파일 (최대 20MB)', note: '메모 (선택, 1000자 이하)', checkin: '체크인', selected: `선택: ${FILE_NAME} (5 B)`,
    fileRequired: '체크인할 파일을 선택하세요.', tooLarge: '파일 크기는 20MB를 초과할 수 없습니다. (FILE_TOO_LARGE)',
    empty: '파일 없음 이 개정에는 아직 파일이 없습니다. 체크아웃 후 체크인하면 첨부됩니다.',
    editHeading: '문서 정보 편집', title: '제목', save: '저장', titleRequired: '제목을(를) 입력하세요.',
    download: '다운로드', downloaded: `A.1 최신 버전 다운로드를 시작했습니다: ${FILE_NAME}`,
    newRevision: '새 개정', revisionTitle: '새 개정 만들기', revisionNote: '메모 (선택)', create: '만들기', close: '모달 닫기', dismiss: '오류 닫기',
  },
  en: {
    section: 'Checkout and check-in', heading: 'Checkout · Check-in', fileSection: 'Document file and check-in history',
    checkout: 'Check out', checkingOut: 'Checking out...', cancel: 'Cancel checkout', none: 'Not checked out',
    holder: 'Checked out by: 김설계 (engineer)', base: 'Base revision A.1',
    other: '박피엠 (pm) has checked out this document. Until they cancel or check in, no one else can check it out or in.',
    file: 'File (up to 20 MB)', note: 'Note (optional, up to 1000 characters)', checkin: 'Check in', selected: `Selected: ${FILE_NAME} (5 B)`,
    fileRequired: 'Select a file to check in.', tooLarge: 'The file cannot be larger than 20 MB. (FILE_TOO_LARGE)',
    empty: 'No file This revision has no file yet. Check out the document, then check in a file to attach it.',
    editHeading: 'Edit document details', title: 'Title', save: 'Save', titleRequired: 'Enter a title.',
    download: 'Download', downloaded: `Started downloading the latest version, A.1: ${FILE_NAME}`,
    newRevision: 'New revision', revisionTitle: 'Create a new revision', revisionNote: 'Note (optional)', create: 'Create', close: 'Close dialog', dismiss: 'Dismiss error',
  },
};
type Lang = keyof typeof TEXT;
const LANGS: Lang[] = ['ko', 'en'];

const held = (userId: string) => ({ userId, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: 'rev-a1' });
const stored: DocumentFile = { fileName: FILE_NAME, sizeBytes: 5, sha256: 'sha-1', mimeType: 'text/plain' };

function makeDocument(overrides: Partial<PdmDocument> = {}): PdmDocument {
  const revision = overrides.revision ?? makeRevision();
  return {
    id: 'doc-1', number: 'D-051', title: TITLE, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file: null, checkout: null, ...overrides,
  };
}

async function open(
  lang: Lang,
  options: { document?: Partial<PdmDocument>; scope?: Partial<PdmScope>; login?: string; toggle?: boolean; app?: boolean; checkVersion?: boolean } = {},
) {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, lang);
  const state = { version: 5, reject: false as boolean | 'STALE_VERSION', gate: null as Promise<void> | null, doc: makeDocument(options.document) };
  /** Every request that is not a read. */
  const writes: string[] = [];
  const notes: unknown[] = [];
  const versions: Array<string | null> = [];
  installMockFetch(async (req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', ...options.scope })] });
    if (req.method !== 'GET') {
      const action = req.pathname.replace(`${BASE}/documents/`, '');
      writes.push(`${req.method} ${action}`);
      versions.push(req.ifMatch);
      await state.gate;
      if (options.checkVersion && req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.reject === 'STALE_VERSION') return apiErrorResponse(409, 'STALE_VERSION', '버전이 바뀌었습니다.');
      if (state.reject) return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '다른 사용자가 먼저 체크아웃했습니다.');
      if (action === 'doc-1/checkin') {
        notes.push((req.rawBody as FormData).get('note'));
        state.doc = { ...state.doc, file: stored, checkout: null };
      } else {
        state.doc = { ...state.doc, checkout: action === 'doc-1/checkout' ? held(ME) : null };
      }
      state.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.doc });
    }
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === `${BASE}/documents`) return reply({ items: [state.doc] });
    if (req.pathname === `${BASE}/documents/doc-1`) return reply({ item: state.doc });
    if (req.pathname === `${BASE}/documents/doc-1/revisions`) {
      const version: DocumentVersion = { revision: { ...state.doc.revision, note: NOTE }, file: state.doc.file };
      return reply({ items: [version] });
    }
    if (req.pathname === `${BASE}/documents/doc-1/revisions/rev-a1/content`) return new Response(new Blob(['hello']), { status: 200 });
    if (options.app && req.apiPath === '/settings/public') return jsonResponse({ UPLOAD_POLICY_NOTICE: UPLOAD_NOTICE });
    return options.app && !req.pathname.startsWith('/api/v1/pdm/') ? jsonResponse({ items: [] }) : undefined;
  });
  const user = userEvent.setup();
  const entry = '/pdm/documents?scope=scope-1&doc=doc-1';
  if (options.app) renderApp(entry, options.login ?? 'engineer');
  else renderWithProviders(
    options.toggle ? <I18nProvider><LanguageToggle /><PdmDocumentsPage /></I18nProvider> : <PdmDocumentsPage />,
    { entries: [entry], login: options.login ?? 'engineer' },
  );
  await screen.findByTestId('pdm-doc-checkout-status');
  await screen.findByTestId('pdm-doc-versions-list');
  const enter = async (id: string) => {
    const button = screen.getByTestId(id);
    await waitFor(() => expect(button).toBeEnabled());
    button.focus();
    await user.keyboard('{Enter}');
  };
  const hold = () => {
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state.gate = null; release(); });
  };
  return { state, writes, notes, versions, user, enter, hold };
}

const status = () => screen.getByTestId('pdm-doc-checkout-status');
const region = (name: string) => within(screen.getByTestId('pdm-doc-detail')).getByRole('region', { name });

/** Text and accessible names of an element without the user data shown in it. */
function ownText(element: HTMLElement) {
  const names = [element, ...element.querySelectorAll('*')].flatMap((node) =>
    ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name) ?? ''));
  return ['김설계', '박피엠', FILE_NAME, NOTE].reduce((text, data) => text.replaceAll(data, ''), [element.textContent, ...names].join('\n'));
}

afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

describe.each(LANGS)('document checkout text in %s', (lang) => {
  const text = TEXT[lang];

  it('checks out and cancels by keyboard with one request each and keeps focus on the status', async () => {
    const { writes, user, enter, hold } = await open(lang);
    expect(within(region(text.section)).getByRole('heading', { name: text.heading })).toBeInTheDocument();
    expect(status()).toHaveTextContent(text.none);
    expect(await screen.findByTestId('pdm-doc-checkout-btn')).toHaveAccessibleName(text.checkout);

    const release = hold();
    await enter('pdm-doc-checkout-btn');
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-btn')).toHaveAccessibleName(text.checkingOut));
    expect(screen.getByTestId('pdm-doc-checkout-btn')).toBeDisabled();
    await release();

    expect(await screen.findByTestId('pdm-doc-cancel-checkout-btn')).toHaveAccessibleName(text.cancel);
    await waitFor(() => expect(status()).toHaveFocus());
    await waitFor(() => expect(status()).toHaveTextContent(text.holder));
    expect(status()).toHaveTextContent(text.base);
    await user.keyboard('{Enter}');
    expect(writes).toEqual(['POST doc-1/checkout']);

    await enter('pdm-doc-cancel-checkout-btn');
    expect(await screen.findByTestId('pdm-doc-checkout-btn')).toHaveAccessibleName(text.checkout);
    await waitFor(() => expect(status()).toHaveFocus());
    expect(status()).toHaveTextContent(text.none);
    expect(writes).toEqual(['POST doc-1/checkout', 'POST doc-1/cancel-checkout']);
  });

  it('keeps focus on the command and the server message after a rejected checkout', async () => {
    const { state, writes, enter } = await open(lang);
    state.reject = true;
    await screen.findByTestId('pdm-doc-checkout-btn');
    await enter('pdm-doc-checkout-btn');
    const banner = await screen.findByTestId('api-error-banner');
    expect(banner).toHaveTextContent('다른 사용자가 먼저 체크아웃했습니다.');
    expect(within(banner).getByRole('button', { name: text.dismiss })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-doc-checkout-btn')).toHaveFocus());
    expect(screen.getByTestId('pdm-doc-checkout-btn')).toHaveAccessibleName(text.checkout);
    expect(writes).toEqual(['POST doc-1/checkout']);
  });

  it('explains a missing or oversized file without a request, then checks in once', async () => {
    const { writes, notes, user } = await open(lang, { document: { checkout: held(ME) } });
    const submit = await screen.findByTestId('pdm-doc-checkin-submit');
    expect(submit).toHaveAccessibleName(text.checkin);
    await user.click(submit);
    expect(screen.getByTestId('pdm-doc-validation-error')).toHaveTextContent(text.fileRequired);

    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: 20 * 1024 * 1024 + 1 });
    await user.upload(screen.getByLabelText(text.file), big);
    await user.click(submit);
    expect(screen.getByTestId('pdm-doc-validation-error')).toHaveTextContent(text.tooLarge);
    expect(writes).toEqual([]);

    await user.upload(screen.getByLabelText(text.file), new File(['hello'], FILE_NAME, { type: 'text/plain' }));
    expect(screen.getByText(text.selected)).toBeInTheDocument();
    await user.type(screen.getByLabelText(text.note), '원문 메모');
    await user.click(submit);
    expect(await screen.findByTestId('pdm-doc-current-file')).toHaveTextContent(FILE_NAME);
    expect(writes).toEqual(['POST doc-1/checkin']);
    expect(notes).toEqual(['원문 메모']);
  });

  it('names the other holder and offers no command', async () => {
    const { writes } = await open(lang, { document: { checkout: held('u-pm') } });
    await waitFor(() => expect(screen.getByTestId('pdm-doc-other-checkout')).toHaveTextContent(text.other));
    for (const id of ['pdm-doc-checkout-btn', 'pdm-doc-cancel-checkout-btn', 'pdm-doc-checkin-form', 'pdm-doc-recover-checkout-btn']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    expect(writes).toEqual([]);
  });

  it('shows the missing file line in one language', async () => {
    await open(lang);
    expect(screen.getByTestId('pdm-doc-missing-file').closest('p')).toHaveTextContent(text.empty);
  });

  it('labels the details form, rejects an empty title without a request and leaves the document name as entered', async () => {
    const { writes, user } = await open(lang);
    const form = await screen.findByTestId('pdm-doc-edit-form');
    expect(within(form).getByRole('heading', { name: text.editHeading })).toBeInTheDocument();
    expect(within(screen.getByTestId('pdm-doc-detail')).getByRole('heading', { name: TITLE })).toBeInTheDocument();
    const title = within(form).getByLabelText(text.title);
    expect(title).toHaveValue(TITLE);
    await user.clear(title);
    await user.click(within(form).getByRole('button', { name: text.save }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(text.titleRequired);
    expect(writes).toEqual([]);
  });

  it('reports the download with the stored file name', async () => {
    const { writes, user } = await open(lang, { document: { file: stored } });
    const button = screen.getByTestId('pdm-doc-download-rev-a1');
    expect(button).toHaveAccessibleName(text.download);
    await user.click(button);
    expect(await screen.findByTestId('pdm-doc-download-status')).toHaveTextContent(text.downloaded);
    expect(writes).toEqual([]);
  });

  it('marks the language of the new revision dialog and closes it without a request', async () => {
    const { writes, user } = await open(lang, { document: { file: stored, revision: makeRevision({ state: 'RELEASED' }) } });
    const opener = await screen.findByTestId('pdm-doc-new-revision-btn');
    expect(opener).toHaveAccessibleName(text.newRevision);
    await user.click(opener);
    const dialog = await screen.findByRole('dialog', { name: text.revisionTitle });
    expect(dialog.closest('[lang]')).toHaveAttribute('lang', lang);
    expect(within(dialog).getByLabelText(text.revisionNote)).toBeInTheDocument();
    expect(within(dialog).getByTestId('pdm-doc-revision-confirm')).toHaveAccessibleName(text.create);
    await user.click(within(dialog).getByRole('button', { name: text.close }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
    expect(writes).toEqual([]);
  });
});

describe('English sections contain no Korean except user data', () => {
  it.each<[string, Parameters<typeof open>[1]]>([
    ['not checked out', {}],
    ['held by me', { document: { checkout: held(ME), file: stored } }],
    ['held by me on another base', { document: { checkout: { ...held(ME), baseRevisionId: 'rev-a0' } } }],
    ['held by someone else', { document: { checkout: held('u-pm') } }],
    ['released', { document: { file: stored, revision: makeRevision({ state: 'RELEASED' }) } }],
    ['viewer', { scope: { myRole: 'VIEWER' }, login: 'viewer' }],
  ])('%s', async (_name, options) => {
    await open('en', options);
    await waitFor(() => {
      expect(ownText(region(TEXT.en.section))).not.toMatch(HANGUL);
      expect(ownText(region(TEXT.en.fileSection))).not.toMatch(HANGUL);
    });
    for (const id of ['pdm-doc-edit-form', 'pdm-doc-readonly-reason', 'pdm-doc-readonly-note']) {
      const element = screen.queryByTestId(id);
      if (element) expect(ownText(element)).not.toMatch(HANGUL);
    }
  });
});

it('changes visible feedback with the language and keeps the draft, the file and the focus', async () => {
  const { writes, user } = await open('ko', { document: { checkout: held(ME) }, toggle: true });
  const title = await screen.findByTestId('pdm-doc-edit-title');
  const note = await screen.findByTestId('pdm-doc-checkin-note');
  const file = screen.getByTestId<HTMLInputElement>('pdm-doc-checkin-file');
  await user.type(title, ' 2');
  await user.type(note, '원문 메모');
  await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
  await user.upload(file, new File(['hello'], FILE_NAME, { type: 'text/plain' }));
  expect(screen.getByTestId('pdm-doc-validation-error')).toHaveTextContent(TEXT.ko.fileRequired);

  for (const lang of ['en', 'ko'] as const) {
    const toggle = screen.getByTestId(`lang-toggle-${lang}`);
    await user.click(toggle);
    expect(toggle).toHaveFocus();
    expect(screen.getByTestId('pdm-doc-validation-error')).toHaveTextContent(TEXT[lang].fileRequired);
    expect(screen.getByText(TEXT[lang].selected)).toBeInTheDocument();
    expect(screen.getByTestId('pdm-doc-cancel-checkout-btn')).toHaveAccessibleName(TEXT[lang].cancel);
    expect(screen.getByTestId('pdm-doc-edit-title')).toBe(title);
    expect(title).toHaveValue(`${TITLE} 2`);
    expect(screen.getByTestId('pdm-doc-checkin-note')).toBe(note);
    expect(note).toHaveValue('원문 메모');
    expect(screen.getByTestId('pdm-doc-checkin-file')).toBe(file);
    expect(file.files).toHaveLength(1);
  }
  expect(writes).toEqual([]);
});

/** The language assistive technology uses for an element: the nearest lang. */
const langOf = (element: Element) => element.closest('[lang]')?.getAttribute('lang');

const SPOKEN = {
  ko: {
    description: /^문서 마스터와 체크아웃/, row: /^소유자 김설계 \(engineer\) · 체크아웃/, owner: /^소유자 김설계 \(engineer\) · 개정 시작/,
    hint: /^편집 역할이면 누구나/, kept: /^이전 개정의 파일과/, state: 'A.1 · 작성 중', createNote: /^파일 없는 A\.1/,
    tooLong: '제목은(는) 200자 이하여야 합니다.',
  },
  en: {
    description: /^Manage documents and their checkout/, row: /^Owner 김설계 \(engineer\) · (Checked|Not checked) out/, owner: /^Owner 김설계 \(engineer\) · Revision started/,
    hint: /^Anyone with an editing role/, kept: /^Files and checksums/, state: 'A.1 · In work', createNote: /^The document starts at revision A\.1/,
    tooLong: 'The title can be up to 200 characters.',
  },
};

// AppShell marks the page body as Korean, so these cases mount the real route.
describe.each(LANGS)('speech language inside the application shell in %s', (lang) => {
  const text = TEXT[lang];
  const spoken = SPOKEN[lang];

  it('marks translated checkout text and keeps the shell language for user data and shared controls', async () => {
    const { writes, enter } = await open(lang, { app: true });
    await screen.findByTestId('pdm-doc-checkout-btn');
    const form = await screen.findByTestId('pdm-doc-edit-form');
    for (const element of [
      region(text.section), region(text.fileSection), status(), screen.getByTestId('pdm-doc-checkout-btn'),
      screen.getByTestId('pdm-doc-missing-file').closest('p')!, screen.getByText(spoken.hint), screen.getByText(spoken.kept),
      screen.getByText(spoken.description), screen.getByText(spoken.row), screen.getByText(spoken.owner),
      ...screen.getAllByText(spoken.state), screen.getByTestId('pdm-doc-refresh-btn'), screen.getByTestId('pdm-doc-versions-refresh'),
      within(form).getByText(text.editHeading), within(form).getByText(text.title), within(form).getByRole('button', { name: text.save }),
    ]) expect(langOf(element), element.textContent ?? '').toBe(lang);

    await enter('pdm-doc-checkout-btn');
    await screen.findByTestId('pdm-doc-checkin-form');
    await waitFor(() => expect(status()).toHaveFocus());
    const notice = await screen.findByText(UPLOAD_NOTICE);
    for (const element of [
      screen.getByTestId('pdm-doc-cancel-checkout-btn'), screen.getByTestId('pdm-doc-checkin-submit'),
      screen.getByLabelText(text.file), screen.getByText(text.note),
    ]) expect(langOf(element), element.textContent ?? '').toBe(lang);

    for (const element of [
      screen.getByRole('heading', { level: 1 }), screen.getByRole('heading', { name: '문서 목록' }),
      within(screen.getByTestId('pdm-doc-detail')).getByRole('heading', { name: TITLE }),
      screen.getByRole('button', { name: '소유자 변경' }), screen.getByTestId('pdm-doc-edit-title'),
      screen.getByTestId('pdm-doc-checkin-note'), notice, screen.getByText((content) => content.endsWith(NOTE)),
    ]) expect(langOf(element), element.textContent ?? '').toBe('ko');
    expect(writes).toEqual(['POST doc-1/checkout']);
  });

  it('marks the read-only reasons, the stored file controls and the create hint', async () => {
    const { user } = await open(lang, { app: true, document: { file: stored, revision: makeRevision({ state: 'RELEASED' }) } });
    for (const id of ['pdm-doc-readonly-reason', 'pdm-doc-new-revision-btn', 'pdm-doc-version-view-rev-a1', 'pdm-doc-download-rev-a1']) {
      expect(langOf(await screen.findByTestId(id)), id).toBe(lang);
    }
    for (const element of screen.getAllByText((content) => content.startsWith(FILE_NAME))) expect(langOf(element)).toBe('ko');
    await user.click(screen.getByTestId('pdm-doc-download-rev-a1'));
    expect(langOf(await screen.findByTestId('pdm-doc-download-status'))).toBe(lang);
    await user.click(screen.getByTestId('pdm-open-create-doc-btn'));
    const dialog = await screen.findByTestId('pdm-create-doc-modal');
    expect(langOf(within(dialog).getByText(spoken.createNote))).toBe(lang);
    expect(dialog).toHaveAttribute('lang', 'ko');
  });

  it('keeps a server message in Korean and names its dismiss button in the selected language', async () => {
    const { state, writes, user, enter } = await open(lang, { app: true });
    const title = await screen.findByTestId('pdm-doc-edit-title');
    await user.type(title, ' 2');
    state.reject = true;
    await enter('pdm-doc-save-btn');
    const form = screen.getByTestId('pdm-doc-edit-form');
    const dismiss = await within(form).findByRole('button', { name: text.dismiss });
    expect(langOf(dismiss)).toBe(lang);
    expect(langOf(within(form).getByText('다른 사용자가 먼저 체크아웃했습니다.'))).toBe('ko');
    dismiss.focus();
    await user.keyboard('{Enter}');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(title).toHaveValue(`${TITLE} 2`);
    expect(writes).toEqual(['PUT doc-1']);

    await enter('pdm-doc-checkout-btn');
    const banner = await screen.findByTestId('api-error-banner');
    expect(langOf(within(banner).getByRole('button', { name: text.dismiss }))).toBe(lang);
    expect(langOf(within(banner).getByText('다른 사용자가 먼저 체크아웃했습니다.'))).toBe('ko');
    expect(writes).toEqual(['PUT doc-1', 'POST doc-1/checkout']);
  });

  it('keeps the shared version conflict banner marked as Korean', async () => {
    const { state, writes, enter } = await open(lang, { app: true });
    await screen.findByTestId('pdm-doc-checkout-btn');
    state.reject = 'STALE_VERSION';
    await enter('pdm-doc-checkout-btn');
    const banner = await screen.findByTestId('stale-version-banner');
    expect(langOf(within(banner).getByText('버전 충돌 (409 STALE_VERSION)'))).toBe('ko');
    expect(langOf(within(banner).getByRole('button', { name: '닫기' }))).toBe('ko');
    expect(writes).toEqual(['POST doc-1/checkout']);
  });
});

describe.each(LANGS)('server messages inside the new revision dialog in %s', (lang) => {
  const text = TEXT[lang];
  const released = { file: stored, revision: makeRevision({ state: 'RELEASED' }) };

  it('marks only the conflict banner as Korean, keeps the note and sends again only on a deliberate retry', async () => {
    const { state, writes, versions, user, enter } = await open(lang, { app: true, checkVersion: true, document: released });
    await user.click(await screen.findByTestId('pdm-doc-new-revision-btn'));
    const dialog = await screen.findByRole('dialog', { name: text.revisionTitle });
    await user.type(within(dialog).getByLabelText(text.revisionNote), '원문 메모');
    // Another write in the scope. This document itself does not change.
    state.version = 9;
    await enter('pdm-doc-revision-confirm');

    const banner = await within(dialog).findByTestId('stale-version-banner');
    await waitFor(() => expect(screen.getByTestId('pdm-doc-revision-confirm')).toBeEnabled());
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('버전 충돌 (409 STALE_VERSION)');
    expect(banner).toHaveTextContent('다른 사용자가 먼저 변경했습니다.');
    expect(banner).toHaveTextContent('최신 데이터를 다시 불러온 뒤 변경 사항을 확인하고 다시 저장하세요.');
    expect(langOf(banner)).toBe('ko');
    expect(langOf(within(screen.getByTestId('pdm-doc-detail')).getByTestId('stale-version-banner'))).toBe('ko');
    expect(dialog).toHaveAttribute('lang', lang);
    for (const element of [
      within(dialog).getByRole('heading', { name: text.revisionTitle }), within(dialog).getByText(text.revisionNote),
      within(dialog).getByRole('button', { name: text.close }), within(dialog).getByRole('button', { name: text.create }),
    ]) expect(langOf(element), element.textContent ?? '').toBe(lang);
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(within(dialog).getByLabelText(text.revisionNote)).toHaveValue('원문 메모');
    expect(screen.queryByTestId('pdm-doc-revision-blocked')).not.toBeInTheDocument();
    expect(writes).toEqual(['POST doc-1/revisions']);

    await enter('pdm-doc-revision-confirm');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(writes).toEqual(['POST doc-1/revisions', 'POST doc-1/revisions']);
    expect(versions).toEqual(['"5"', '"9"']);
  });

  it('marks another Korean server message and keeps the dialog language', async () => {
    const { state, writes, user, enter } = await open(lang, { app: true, document: released });
    await user.click(await screen.findByTestId('pdm-doc-new-revision-btn'));
    const dialog = await screen.findByRole('dialog', { name: text.revisionTitle });
    state.reject = true;
    await enter('pdm-doc-revision-confirm');
    const banner = await within(dialog).findByTestId('api-error-banner');
    expect(langOf(within(banner).getByText('다른 사용자가 먼저 체크아웃했습니다.'))).toBe('ko');
    expect(dialog).toHaveAttribute('lang', lang);
    expect(writes).toEqual(['POST doc-1/revisions']);
  });
});

it.each([
  ['an empty title', '', 'titleRequired'],
  ['a title of 201 characters', '가'.repeat(201), 'tooLong'],
] as const)('follows the language for %s, dismisses by keyboard and keeps the input without a write', async (_name, value, reason) => {
  const { writes, user } = await open('en', { app: true });
  const title = await screen.findByTestId('pdm-doc-edit-title');
  const form = screen.getByTestId('pdm-doc-edit-form');
  await user.clear(title);
  if (value) await user.paste(value);
  await user.click(screen.getByTestId('pdm-doc-save-btn'));
  await within(form).findByRole('alert');
  for (const lang of ['en', 'ko', 'en'] as const) {
    await user.click(screen.getByTestId(`lang-toggle-${lang}`));
    const alert = within(form).getByRole('alert');
    expect.soft(alert).toHaveTextContent(reason === 'tooLong' ? SPOKEN[lang].tooLong : TEXT[lang].titleRequired);
    expect.soft(langOf(alert)).toBe(lang);
    expect.soft(within(alert).getByRole('button')).toHaveAccessibleName(TEXT[lang].dismiss);
    expect.soft(langOf(screen.getByTestId('pdm-doc-checkout-btn'))).toBe(lang);
    expect(title).toHaveValue(value);
  }
  within(form).getByRole('button', { name: TEXT.en.dismiss }).focus();
  await user.keyboard('{Enter}');
  expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByTestId('pdm-doc-edit-title')).toBe(title);
  expect(title).toHaveValue(value);
  expect(screen.getByTestId('pdm-doc-dirty-indicator')).toBeInTheDocument();
  expect(writes).toEqual([]);
});
