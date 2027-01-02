import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PdmDocument } from '../../src/api/types';
import { SessionProvider } from '../../src/context/SessionContext';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope } from './testUtils';

/** The whole app: errors of different document actions, reads after other writes, and a late save for another document. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const ME = 'u-engineer';
const CHECKOUT = 'pdm-doc-checkout-btn';
const CANCEL = 'pdm-doc-cancel-checkout-btn';
const SUBMIT = 'pdm-doc-checkin-submit';
const TITLE = 'pdm-doc-edit-title';
const SAVE = 'pdm-doc-save-btn';
const DOWNLOAD = 'pdm-doc-download-rev-a1';
const REFUSAL = '이미 체크아웃된 문서입니다.';
const DAMAGED = '저장된 파일을 읽지 못했습니다.';
const DENIED = '이 작업을 할 수 없습니다.';
const DRAFT = '내가 고친 제목';
type Id = 'doc-1' | 'doc-2';
type Refusal = [status: number, code: string, message: string];

// The page releases the file address one second after a download, so both stay defined for the whole file.
Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:x'), configurable: true });
Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });

beforeEach(() => window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en'));
afterEach(() => {
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('lang');
});

async function open({ held = [], released = false, start = 'doc-1' }: { held?: Id[]; released?: boolean; start?: Id } = {}) {
  const revision = makeRevision(released ? { state: 'RELEASED' } : {});
  const file = { fileName: '도면.txt', sizeBytes: 5, mimeType: 'text/plain', sha256: 'a'.repeat(64) };
  const checkout = { userId: ME, checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId };
  const docs = (['doc-1', 'doc-2'] as const).map((id) => ({
    id, number: id.toUpperCase(), title: `도면 ${id}`, ownerId: ME, revision, latestRevisionId: revision.revisionId,
    file, checkout: held.includes(id) ? checkout : null,
  })) as unknown as PdmDocument[];
  const state = {
    version: 5,
    /** Refuses the next writes with these reasons. */
    refuse: [] as Refusal[],
    /** Refuses the next downloads with these reasons. */
    refuseDownload: [] as Refusal[],
    /** Statuses for the next document reads; an empty list answers 200. */
    detail: [] as number[],
    writeGate: null as Promise<void> | null, detailGate: null as Promise<void> | null,
  };
  const writes: string[] = [];
  /** Every read of documents, with the user it was sent for. */
  const reads: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    if (req.pathname === `${BASE}/members`) {
      return reply({ items: [[ME, '김설계'], ['u-director', '정임원']].map(([userId, displayName]) => ({ userId, displayName, role: 'EDITOR' })) });
    }
    const id = /doc-[12]/.exec(req.pathname)?.[0];
    const doc = docs.find((item) => item.id === id);
    if (req.method !== 'GET') {
      writes.push(`${req.method} ${req.pathname.slice(BASE.length)} ${req.ifMatch}`);
      await state.writeGate;
      // As on the server: the version is checked before the rest.
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      const refusal = state.refuse.shift();
      if (refusal) return apiErrorResponse(...refusal);
      state.version += 1;
      const body = req.body as { title?: string; ownerId?: string };
      if (req.pathname.includes('/owners/')) {
        doc!.ownerId = body.ownerId!;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { entityType: 'DOCUMENT', entityId: id, ownerId: doc!.ownerId } });
      }
      if (req.pathname.endsWith('/checkout')) doc!.checkout = checkout;
      else if (req.pathname.endsWith('/cancel-checkout') || req.pathname.endsWith('/checkin')) doc!.checkout = null;
      else if (req.method === 'PUT') doc!.title = body.title!;
      else {
        doc!.revision = makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B.1', sequenceNo: 2 });
        doc!.latestRevisionId = 'rev-b1';
      }
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...doc } });
    }
    if (/\/(content|file|download)$/.test(req.pathname)) {
      const refusal = state.refuseDownload.shift();
      return refusal ? apiErrorResponse(...refusal) : new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    if (req.pathname.startsWith(`${BASE}/documents`)) reads.push(`${req.demoUser} ${req.pathname.slice(BASE.length)}`);
    if (req.pathname === `${BASE}/documents`) return reply({ items: docs.map((item) => ({ ...item })) });
    if (doc && req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file }] });
    if (doc && req.pathname.endsWith(`/documents/${id}`)) {
      const failure = state.detail.shift();
      const answer = failure
        ? apiErrorResponse(failure, failure === 403 ? 'FORBIDDEN' : 'UNAVAILABLE', '상세를 읽지 못했습니다.')
        : reply({ item: { ...doc } });
      await state.detailGate;
      return answer;
    }
    return reply({ items: [] });
  });
  window.history.pushState(null, '', `/pdm/documents?scope=scope-1&doc=${start}`);
  render(<BrowserRouter><SessionProvider initialLogin="engineer"><AppRoutes /></SessionProvider></BrowserRouter>);
  const user = userEvent.setup();
  const shown = async (which: Id) => {
    await waitFor(() => expect(within(screen.getByTestId('pdm-doc-detail')).getByText(which.toUpperCase())).toBeInTheDocument());
    await screen.findByTestId('pdm-doc-versions-list');
  };
  await shown(start);
  await screen.findByTestId('pdm-doc-row-doc-2');
  const gate = (name: 'writeGate' | 'detailGate') => {
    let release!: () => void;
    state[name] = new Promise<void>((resolve) => { release = resolve; });
    return () => act(async () => { state[name] = null; release(); });
  };
  const count = (path: string) => reads.filter((read) => read === `engineer ${path}`).length;
  /** Starts one write and returns once it has been sent. */
  const send = async (start_: () => Promise<void>) => {
    const sent = writes.length;
    await start_();
    await waitFor(() => expect(writes).toHaveLength(sent + 1));
  };
  const click = async (testId: string) => {
    await waitFor(() => expect(screen.getByTestId(testId)).toBeEnabled());
    await user.click(screen.getByTestId(testId));
  };
  const pick = () => user.upload(screen.getByTestId('pdm-doc-checkin-file'), new File(['hello'], '도면.txt', { type: 'text/plain' }));
  const actions = {
    checkout: () => send(() => click(CHECKOUT)),
    cancel: () => send(() => click(CANCEL)),
    checkin: () => send(async () => { await pick(); await click(SUBMIT); }),
    title: () => send(async () => {
      await user.clear(screen.getByTestId(TITLE));
      await user.type(screen.getByTestId(TITLE), DRAFT);
      await click(SAVE);
    }),
    revision: () => send(async () => { await click('pdm-doc-new-revision-btn'); await click('pdm-doc-revision-confirm'); }),
    owner: () => send(async () => {
      await click('pdm-owner-change-btn');
      await screen.findByRole('option', { name: /정임원/ });
      await user.selectOptions(screen.getByTestId('pdm-owner-change-select'), 'u-director');
      await click('pdm-owner-change-submit');
    }),
  };
  const select = async (which: Id) => {
    await user.click(screen.getByTestId(`pdm-doc-row-${which}`));
    const discard = screen.queryByTestId('unsaved-leave-btn');
    if (discard) await user.click(discard);
    await shown(which);
  };
  const toParts = async () => {
    await user.click(screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/pdm/parts')!);
    const discard = screen.queryByTestId('unsaved-leave-btn');
    if (discard) await user.click(discard);
    await waitFor(() => expect(screen.queryByTestId('pdm-documents-page')).not.toBeInTheDocument());
  };
  const back = () => act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  return { state, docs, writes, reads, user, gate, count, actions, click, select, shown, toParts, back };
}

const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
const status = () => screen.getByTestId('pdm-doc-checkout-status');
const banner = () => screen.queryByTestId('api-error-banner');
const stale = () => screen.queryByTestId('stale-version-banner');
const notice = () => screen.queryByTestId('pdm-doc-checkout-unconfirmed');

describe('L1: the error shown belongs to the latest action', () => {
  type App = Awaited<ReturnType<typeof open>>;
  /** Another user changed the scope first, so the cancellation is refused and the page reads the new version. */
  const staleCancel = async () => {
    const app = await open({ held: ['doc-1'] });
    app.state.version = 6;
    await app.actions.cancel();
    await waitFor(() => expect(stale()).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId(CANCEL)).toBeEnabled());
    return app;
  };
  const failDownload = async (app: App) => {
    app.state.refuseDownload = [[500, 'STORAGE_ERROR', DAMAGED]];
    await app.click(DOWNLOAD);
    await waitFor(() => expect(app.state.refuseDownload).toEqual([]));
    await quiet();
  };

  it('shows a failed download instead of an older refused cancellation', async () => {
    const app = await staleCancel();
    await failDownload(app);
    expect(banner()).toHaveTextContent(DAMAGED);
    expect(stale()).not.toBeInTheDocument();
    expect(app.writes).toHaveLength(1);
  });

  it('removes an older refused cancellation when a download succeeds', async () => {
    const app = await staleCancel();
    await app.click(DOWNLOAD);
    await screen.findByTestId('pdm-doc-download-status');
    expect(stale()).not.toBeInTheDocument();
  });

  it('removes an older failed download once a checkout is saved', async () => {
    const app = await open();
    await failDownload(app);
    expect(banner()).toHaveTextContent(DAMAGED);
    await app.actions.checkout();
    await waitFor(() => expect(status()).toHaveTextContent('Checked out by'));
    expect(banner()).not.toBeInTheDocument();
  });

  it('removes an older failed download once a new revision is saved', async () => {
    const app = await open({ released: true });
    await failDownload(app);
    await app.actions.revision();
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-revision-modal')).not.toBeInTheDocument());
    await quiet();
    expect(banner()).not.toBeInTheDocument();
  });

  it('removes an older refused cancellation once the title is saved', async () => {
    const app = await staleCancel();
    await app.actions.title();
    await screen.findByRole('heading', { name: DRAFT });
    expect(stale()).not.toBeInTheDocument();
    expect(app.writes.at(-1)).toBe('PUT /documents/doc-1 "6"');
  });

  it('shows only the refused title, with the text kept, after an older refused cancellation', async () => {
    const app = await staleCancel();
    app.state.refuse = [[422, 'VALIDATION_ERROR', DENIED]];
    await app.actions.title();
    await waitFor(() => expect(within(screen.getByTestId('pdm-doc-edit-form')).getByTestId('api-error-banner')).toHaveTextContent(DENIED));
    expect(stale()).not.toBeInTheDocument();
    expect(screen.getByTestId(TITLE)).toHaveValue(DRAFT);
  });

  it('removes an older failed download once the owner is changed', async () => {
    const app = await open();
    await failDownload(app);
    await app.actions.owner();
    await screen.findByTestId('pdm-doc-readonly-reason');
    expect(banner()).not.toBeInTheDocument();
  });

  it('shows a refused checkout instead of an older refused title that can no longer be edited', async () => {
    const app = await open();
    app.state.refuse = [[403, 'FORBIDDEN', DENIED]];
    await app.actions.title();
    await waitFor(() => expect(banner()).toHaveTextContent(DENIED));
    app.docs[0].ownerId = 'u-director';
    await app.click('pdm-doc-refresh-btn');
    await screen.findByTestId('pdm-doc-readonly-reason');
    expect(banner()).toHaveTextContent(DENIED);
    app.state.refuse = [[409, 'CHECKOUT_CONFLICT', REFUSAL]];
    await app.actions.checkout();
    await waitFor(() => expect(app.state.refuse).toEqual([]));
    await quiet();
    expect(banner()).toHaveTextContent(REFUSAL);
  });

  it('keeps a current refusal when a title is not sent and when a dialog is only opened', async () => {
    const app = await staleCancel();
    await app.user.clear(screen.getByTestId(TITLE));
    await app.click(SAVE);
    await quiet();
    expect(stale()).toBeInTheDocument();
    await app.user.type(screen.getByTestId(TITLE), '도면 doc-1');
    await app.click('pdm-owner-change-btn');
    await screen.findByTestId('pdm-owner-change-modal');
    expect(stale()).toBeInTheDocument();
    expect(app.writes).toHaveLength(1);
  });
});

describe.each(['title', 'revision', 'owner'] as const)('L3: leaving while the saved %s is being read', (action) => {
  const save = async () => {
    const app = await open({ released: action === 'revision' });
    const before = { detail: app.count('/documents/doc-1'), history: app.count('/documents/doc-1/revisions'), list: app.count('/documents') };
    const release = app.gate('detailGate');
    await app.actions[action]();
    await waitFor(() => expect(app.count('/documents/doc-1')).toBe(before.detail + 1));
    await quiet();
    return { app, before, release };
  };

  it('sends no further read for another demo user', async () => {
    const { app, release } = await save();
    await app.user.selectOptions(screen.getByTestId('demo-user-select'), 'pm');
    await waitFor(() => expect(app.reads.some((read) => read.startsWith('pm '))).toBe(true));
    await screen.findByTestId('pdm-doc-row-doc-1');
    await quiet();
    const before = [...app.reads];
    await release();
    await quiet();
    expect(app.reads).toEqual(before);
    expect(app.writes).toHaveLength(1);
  });

  it('sends no further read after the user left the page', async () => {
    const { app, release } = await save();
    await app.toParts();
    await quiet();
    const before = [...app.reads];
    await release();
    await quiet();
    expect(app.reads).toEqual(before);
  });

  it('sends no further read for another document', async () => {
    const { app, release } = await save();
    await app.user.click(screen.getByTestId('pdm-doc-row-doc-2'));
    await waitFor(() => expect(app.count('/documents/doc-2')).toBe(1));
    await quiet();
    const before = [...app.reads];
    await release();
    await quiet();
    expect(app.reads).toEqual(before);
    expect(app.count('/documents/doc-2/revisions')).toBe(1);
  });

  it('reads the detail and list once when the user stays', async () => {
    const { app, before, release } = await save();
    await release();
    await quiet();
    expect(app.count('/documents/doc-1')).toBe(before.detail + 1);
    expect(app.count('/documents/doc-1/revisions')).toBe(before.history + (action === 'revision' ? 1 : 0));
    expect(app.count('/documents')).toBe(before.list + 1);
  });
});

const LATE = ['checkout', 'cancel', 'checkin'] as const;
describe.each(LATE)('L4: a %s of document A is answered while B is open', (action) => {
  const late = async (options: { heldB?: boolean; page?: boolean } = {}) => {
    const held: Id[] = [...(action === 'checkout' ? [] : ['doc-1' as const]), ...(options.heldB ? ['doc-2' as const] : [])];
    const app = await open({ held });
    const answer = app.gate('writeGate');
    await app.actions[action]();
    if (options.page) {
      await app.toParts();
      await app.back();
      await app.shown('doc-1');
    }
    await app.select('doc-2');
    await screen.findByRole('heading', { name: '도면 doc-2' });
    return { app, answer };
  };

  it.each([false, true])('sends the next checkout of B once with the new version (through another page: %s)', async (page) => {
    const { app, answer } = await late({ page });
    await answer();
    await quiet();
    await app.actions.checkout();
    await waitFor(() => expect(status()).toHaveTextContent('Checked out by'));
    expect(stale()).not.toBeInTheDocument();
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/checkout "6"']);
  });

  it('keeps the typed title of B and shows a conflict instead of sending it', async () => {
    const { app, answer } = await late();
    await app.user.clear(screen.getByTestId(TITLE));
    await app.user.type(screen.getByTestId(TITLE), DRAFT);
    await answer();
    await quiet();
    expect(screen.getByTestId(TITLE)).toHaveValue(DRAFT);
    expect(screen.getByTestId(TITLE)).toHaveFocus();
    expect(screen.getByTestId('pdm-conflict-notice')).toBeInTheDocument();
    expect(app.writes).toHaveLength(1);
    await app.click('pdm-conflict-rebase-btn');
    await app.click(SAVE);
    await screen.findByRole('heading', { name: DRAFT });
    expect(app.writes.slice(1)).toEqual(['PUT /documents/doc-2 "6"']);
  });

  it('keeps the note and file of B and checks it in once', async () => {
    const { app, answer } = await late({ heldB: true });
    await app.user.upload(screen.getByTestId('pdm-doc-checkin-file'), new File(['b'], 'b.txt', { type: 'text/plain' }));
    await app.user.type(screen.getByTestId('pdm-doc-checkin-note'), 'B 메모');
    await answer();
    await quiet();
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveValue('B 메모');
    expect(screen.getByTestId('pdm-doc-checkin-note')).toHaveFocus();
    await app.click(SUBMIT);
    await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/checkin "6"']);
  });

  it('reads B once and leaves focus on its checkout button', async () => {
    const { app, answer } = await late();
    const reads = app.count('/documents/doc-2');
    screen.getByTestId(CHECKOUT).focus();
    await answer();
    await quiet();
    expect(screen.getByTestId(CHECKOUT)).toHaveFocus();
    expect(screen.getByTestId(CHECKOUT)).toBeEnabled();
    expect(app.count('/documents/doc-2')).toBe(reads + 1);
    await app.user.keyboard('{Enter}');
    await waitFor(() => expect(status()).toHaveTextContent('Checked out by'));
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/checkout "6"']);
  });

  it('reads and shows nothing on B when the write of A was refused', async () => {
    const { app, answer } = await late();
    app.state.refuse = [[409, 'CHECKOUT_CONFLICT', REFUSAL]];
    const before = [...app.reads];
    await answer();
    await quiet();
    expect(app.reads).toEqual(before);
    expect(banner()).not.toBeInTheDocument();
    await app.actions.checkout();
    await waitFor(() => expect(status()).toHaveTextContent('Checked out by'));
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/checkout "5"']);
  });

  it('sends no command on the old version while the new one is unread', async () => {
    const { app, answer } = await late({ heldB: true });
    const release = app.gate('detailGate');
    await answer();
    await quiet();
    await app.user.click(screen.getByTestId(CANCEL));
    await quiet();
    expect(app.writes).toHaveLength(1);
    await release();
    await app.actions.cancel();
    await waitFor(() => expect(status()).toHaveTextContent('Not checked out'));
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/cancel-checkout "6"']);
  });

  it('offers a read-only Retry when B cannot be read again', async () => {
    const { app, answer } = await late();
    app.state.detail = [503];
    await answer();
    await waitFor(() => expect(notice()).toBeInTheDocument());
    expect(screen.queryByTestId(CHECKOUT)).not.toBeInTheDocument();
    await app.click('pdm-doc-checkout-retry');
    await app.actions.checkout();
    await waitFor(() => expect(status()).toHaveTextContent('Checked out by'));
    expect(app.writes.slice(1)).toEqual(['POST /documents/doc-2/checkout "6"']);
  });

  it('closes the workspace when reading B again is denied', async () => {
    const { app, answer } = await late();
    app.state.detail = [403, 403, 403];
    await answer();
    await waitFor(() => expect(screen.queryByTestId('pdm-doc-detail')).not.toBeInTheDocument());
    expect(app.writes).toHaveLength(1);
  });
});

describe.each(['revision', 'owner'] as const)('L4: a %s of document A is answered late', (action) => {
  it.each(['while B is open', 'while B is open after another page', 'after the user returned to A'] as const)('sends the next change once %s', async (when) => {
    const app = await open({ released: action === 'revision', start: 'doc-2' });
    await app.select('doc-1');
    const answer = app.gate('writeGate');
    await app.actions[action]();
    if (when === 'while B is open after another page') {
      // The open dialog hides the links behind it.
      await app.user.click(within(screen.getByRole('dialog')).getByRole('button', { name: action === 'revision' ? 'Cancel' : '취소' }));
      await app.toParts();
      await app.back();
      await app.shown('doc-1');
    }
    await app.back();
    await app.shown('doc-2');
    const id = when === 'after the user returned to A' ? 'doc-1' : 'doc-2';
    if (id === 'doc-1') await app.select(id);
    const before = app.count(`/documents/${id}`);
    await answer();
    await quiet();
    expect(app.count(`/documents/${id}`)).toBe(before + 1);
    await app.actions[action === 'revision' && id === 'doc-2' ? 'revision' : 'checkout']();
    await quiet();
    expect(stale()).not.toBeInTheDocument();
    expect(app.writes[1]).toMatch(new RegExp(`${id}.* "6"$`));
    expect(app.writes).toHaveLength(2);
  });
});
