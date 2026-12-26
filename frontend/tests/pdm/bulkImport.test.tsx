import React from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdmImportPreview, PdmImportRow } from '../../src/api/pdmImport';
import { useSession } from '../../src/context/SessionContext';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeBomTree,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  makeTreeNode,
  removeBlobUrlMocksAfterTest,
  renderWithProviders,
  TestBomView,
  type MockRequest,
} from './testUtils';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BASE = '/api/v1/pdm/scopes/scope-1';
const PREVIEW = `${BASE}/import/preview`;
const COMMIT = `${BASE}/import/commit`;

const NEW_ROW: PdmImportRow = {
  sheet: '품목', row: 2, kind: 'NEW', before: null, after: { number: 'N-1', name: '새 품목', description: null, unit: 'EA' },
};
const UPDATE_ROW: PdmImportRow = {
  sheet: 'BOM', row: 3, kind: 'UPDATE',
  before: { parentNumber: 'ACT-100', childNumber: 'P-2001', quantity: '1' },
  after: { parentNumber: 'ACT-100', childNumber: 'P-2001', quantity: '2.25' },
};

const zero = { created: 0, updated: 0, unchanged: 0 };

function makePreview(overrides: Partial<PdmImportPreview> = {}): PdmImportPreview {
  return {
    scopeVersion: 7,
    fileSha256: 'hash-1',
    valid: true,
    summary: { parts: { ...zero, created: 1 }, boms: zero, lines: zero },
    rows: [NEW_ROW],
    errors: [],
    ...overrides,
  };
}

const withUpdate = () => makePreview({ rows: [NEW_ROW, UPDATE_ROW] });

const saved = () => jsonResponse({ scopeId: 'scope-1', scopeVersion: 8, summary: makePreview().summary });

/** 테스트가 원하는 순간에 응답한다. */
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function install(override: (req: MockRequest) => Response | Promise<Response> | undefined = () => undefined, role: 'EDITOR' | 'VIEWER' = 'EDITOR') {
  const requests: MockRequest[] = [];
  const state = { scopeVersion: 5 };
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const line = makeLine({ lineKey: 'k1' });
  const detail = makeBomDetail({ rootPartId: root.id, rootPartNumber: root.number, rootPartRevisionId: 'rev-root', lines: [line] });
  installMockFetch((req) => {
    requests.push(req);
    const custom = override(req);
    if (custom) return custom;
    const { scopeVersion } = state;
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({
        items: [makeScope({ myRole: role, scopeVersion }), makeScope({ id: 'scope-2', code: 'PDM-002', myRole: role })],
      });
    }
    if (req.pathname.endsWith('/boms')) return jsonResponse({ scopeVersion, items: [detail] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion, items: [detail.revision] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion, item: makeBomTree({ nodes: [makeTreeNode({ path: ['k1'], line })] }) });
    }
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion, item: detail });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion, item: root });
    return undefined;
  });
  return { state, requests, sent: (path: string) => requests.filter((req) => req.pathname === path) };
}

const Session: React.FC = () => {
  const { switchUser } = useSession();
  return <button type="button" onClick={() => switchUser('engineer')}>사용자 전환</button>;
};

async function open(search = '') {
  renderWithProviders(
    <>
      <Session />
      <PdmBomBrowser View={TestBomView} />
    </>,
    { entries: [`/pdm/bom?scope=scope-1${search}`] },
  );
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-open-import-btn'));
  return user;
}

const makeFile = (name = '자재.xlsx') => new File(['PK'], name, { type: XLSX });
const choose = (file = makeFile()) => fireEvent.change(screen.getByTestId('pdm-import-file-input'), { target: { files: [file] } });

async function previewFile(user: ReturnType<typeof userEvent.setup>) {
  choose();
  await user.click(screen.getByTestId('pdm-import-preview-btn'));
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:template');
  URL.revokeObjectURL = vi.fn();
  removeBlobUrlMocksAfterTest();
});

describe('품목·BOM 엑셀 일괄 등록', () => {
  it('shows the button only to members who can edit', async () => {
    install(undefined, 'VIEWER');
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1'] });
    await screen.findByTestId('pdm-bom-row-bom-1');
    expect(screen.queryByTestId('pdm-open-import-btn')).not.toBeInTheDocument();
  });

  it('downloads the template', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const server = install((req) =>
      req.pathname === `${BASE}/import/template`
        ? new Response('PK', { headers: { 'Content-Type': XLSX, 'Content-Disposition': 'attachment; filename="pdm-import-template.xlsx"' } })
        : undefined,
    );
    const user = await open();
    await user.click(screen.getByTestId('pdm-import-template-btn'));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('pdm-import-template.xlsx');
    expect(server.sent(`${BASE}/import/template`)).toHaveLength(1);
  });

  it('commits a new-only file without confirmation, using the preview version and hash', async () => {
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(makePreview());
      if (req.pathname === COMMIT) {
        server.state.scopeVersion = 8;
        return saved();
      }
      return undefined;
    });
    const user = await open();
    expect(screen.getByText('파일에 없는 항목은 바뀌지 않습니다.')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    await previewFile(user);
    expect(await screen.findByTestId('pdm-import-additions')).toHaveTextContent('N-1');
    expect(screen.queryByTestId('pdm-import-confirm')).not.toBeInTheDocument();
    expect(server.sent(PREVIEW)[0].headers.get('If-Match')).toBeNull();

    await user.dblClick(screen.getByTestId('pdm-import-commit-btn'));
    expect(await screen.findByTestId('pdm-import-result')).toHaveTextContent('반영했습니다.');
    expect(screen.getByTestId('pdm-import-outcome')).toHaveFocus();
    expect(server.sent(COMMIT)).toHaveLength(1);
    const [sent] = server.sent(COMMIT);
    expect(sent.headers.get('If-Match')).toBe('"7"');
    const form = sent.rawBody as FormData;
    expect((form.get('file') as File).name).toBe('자재.xlsx');
    expect([form.get('previewSha256'), form.get('confirmUpdates')]).toEqual(['hash-1', 'false']);

    // 화면의 버전과 목록을 새로 받고, 닫으면 처음 버튼으로 초점이 돌아온다.
    await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent('v8'));
    await user.click(screen.getByTestId('pdm-import-close-btn'));
    expect(screen.getByTestId('pdm-open-import-btn')).toHaveFocus();
    await user.click(screen.getByTestId('pdm-open-import-btn'));
    expect(screen.queryByTestId('pdm-import-result')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-file-name')).toHaveTextContent('선택한 파일이 없습니다.');
  });

  it('separates updates with before and after values and requires an explicit confirmation', async () => {
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(withUpdate());
      if (req.pathname === COMMIT) return saved();
      return undefined;
    });
    const user = await open();
    await previewFile(user);
    const updates = await screen.findByTestId('pdm-import-updates');
    expect(within(updates).getAllByRole('row')).toHaveLength(2);
    expect(within(updates).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['BOM 3행', 'ACT-100 → P-2001', '수량 1', '수량 2.25']);
    expect(updates).not.toHaveTextContent('N-1');

    const confirm = screen.getByRole('checkbox', { name: '기존 자료 1건 변경을 확인했습니다' });
    expect(confirm).not.toBeChecked();
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    await user.click(confirm);
    await user.click(screen.getByTestId('pdm-import-commit-btn'));
    await screen.findByTestId('pdm-import-result');
    expect((server.sent(COMMIT)[0].rawBody as FormData).get('confirmUpdates')).toBe('true');
  });

  it('lists row errors with the Excel position and never enables commit', async () => {
    install((req) =>
      req.pathname === PREVIEW
        ? jsonResponse(makePreview({ valid: false, errors: [{ sheet: 'BOM', row: 12, column: '수량', code: 'INVALID_FORMAT', message: '숫자가 아닙니다.' }] }))
        : undefined,
    );
    const user = await open();
    await previewFile(user);
    const errors = await screen.findByTestId('pdm-import-errors');
    expect(within(errors).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['BOM 12행', '수량', '숫자가 아닙니다.']);
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
  });

  it('explains a file without changes and rejects other file types before sending', async () => {
    const server = install((req) =>
      req.pathname === PREVIEW ? jsonResponse(makePreview({ rows: [{ ...NEW_ROW, kind: 'UNCHANGED', before: {}, after: { number: 'N-1' } }] })) : undefined,
    );
    const user = await open();
    choose(makeFile('자재.csv'));
    expect(screen.getByRole('alert')).toHaveTextContent('.xlsx 파일만');
    expect(screen.getByTestId('pdm-import-preview-btn')).toBeDisabled();
    const large = makeFile();
    Object.defineProperty(large, 'size', { value: 20 * 1024 * 1024 + 1 });
    choose(large);
    expect(screen.getByRole('alert')).toHaveTextContent('20.00 MB까지');
    expect(server.sent(PREVIEW)).toHaveLength(0);

    await previewFile(user);
    expect(await screen.findByTestId('pdm-import-nothing')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
  });

  it('clears the preview and the confirmation when the file changes and drops the late preview of the old file', async () => {
    const late = deferred();
    let count = 0;
    install((req) => {
      if (req.pathname !== PREVIEW) return undefined;
      count += 1;
      return count === 2 ? late.promise : jsonResponse(withUpdate());
    });
    const user = await open();
    await previewFile(user);
    await user.click(await screen.findByTestId('pdm-import-confirm'));
    choose(makeFile('둘째.xlsx'));
    expect(screen.queryByTestId('pdm-import-preview')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-import-confirm')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('pdm-import-preview-btn'));
    choose(makeFile('셋째.xlsx'));
    await act(async () => late.resolve(jsonResponse(withUpdate())));
    expect(screen.queryByTestId('pdm-import-preview')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('pdm-import-preview-btn'));
    expect(await screen.findByTestId('pdm-import-confirm')).not.toBeChecked();
  });

  it.each([
    ['STALE_VERSION', () => apiErrorResponse(409, 'STALE_VERSION'), 'pdm-import-stale'],
    ['LOCK_CONFLICT', () => apiErrorResponse(409, 'LOCK_CONFLICT'), 'pdm-import-retry-note'],
    ['500', () => apiErrorResponse(500, 'INTERNAL_ERROR'), 'pdm-import-retry-note'],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch')), 'pdm-import-retry-note'],
  ])('keeps the file, asks for a new preview and never resends after %s', async (_name, reply, noteId) => {
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(withUpdate());
      if (req.pathname === COMMIT) return reply();
      return undefined;
    });
    const user = await open();
    await previewFile(user);
    await user.click(await screen.findByTestId('pdm-import-confirm'));
    await user.click(screen.getByTestId('pdm-import-commit-btn'));

    expect(await screen.findByTestId(noteId)).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-import-result')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-file-name')).toHaveTextContent('자재.xlsx');
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    expect(server.sent(PREVIEW)).toHaveLength(1);
    await user.click(screen.getByTestId('pdm-import-preview-btn'));
    expect(await screen.findByTestId('pdm-import-confirm')).not.toBeChecked();
    expect(screen.queryByTestId(noteId)).not.toBeInTheDocument();
    expect(server.sent(COMMIT)).toHaveLength(1);
  });

  it('stays open while saving, then keeps an unsaved draft of the open BOM', async () => {
    const pending = deferred();
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(makePreview());
      if (req.pathname === COMMIT) return pending.promise;
      return undefined;
    });
    const user = await open('&bom=bom-1');
    await user.click(screen.getByTestId('pdm-import-close-btn'));
    const quantity = await screen.findByTestId('bom-qty-/k1');
    await user.clear(quantity);
    await user.type(quantity, '9');
    await user.click(screen.getByTestId('pdm-open-import-btn'));
    await previewFile(user);
    await user.click(await screen.findByTestId('pdm-import-commit-btn'));
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('pdm-import-modal')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-file-btn')).toBeDisabled();

    const before = server.sent(`${BASE}/boms/bom-1`).length;
    server.state.scopeVersion = 8;
    await act(async () => pending.resolve(saved()));
    await screen.findByTestId('pdm-import-result');
    await waitFor(() => expect(server.sent(`${BASE}/boms/bom-1`).length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent('v8'));
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('9');
    expect(JSON.parse(screen.getByTestId('bom-draft').textContent!)).toMatchObject({ dirty: true, baseVersion: 5 });
  });

  it.each(['NEW', 'UPDATE'] as const)('blocks %s on the edited EBOM even after confirmation and allows unrelated rows', async (kind) => {
    const row = { ...UPDATE_ROW, kind };
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(makePreview({ rows: [row] }));
      if (req.pathname === COMMIT) return saved();
    });
    const user = await open('&bom=bom-1');
    const quantity = await screen.findByTestId('bom-qty-/k1');
    await previewFile(user);
    if (kind === 'UPDATE') await user.click(await screen.findByTestId('pdm-import-confirm'));
    const commit = screen.getByTestId('pdm-import-commit-btn');
    expect(commit).toBeEnabled();
    fireEvent.change(quantity, { target: { value: '55' } });
    expect(screen.getByTestId('pdm-import-draft')).toHaveTextContent('ACT-100');
    expect(commit).toBeDisabled();
    fireEvent.click(commit);
    expect(server.sent(COMMIT)).toHaveLength(0);
    expect(quantity).toHaveValue('55');
    expect(screen.getByTestId('pdm-import-file-name')).toHaveTextContent('자재.xlsx');

    row.after = { ...row.after, parentNumber: 'OTHER' };
    choose(makeFile('다른 BOM.xlsx'));
    await user.click(screen.getByTestId('pdm-import-preview-btn'));
    if (kind === 'UPDATE') await user.click(await screen.findByTestId('pdm-import-confirm'));
    await user.click(commit);
    await screen.findByTestId('pdm-import-result');
    expect(server.sent(COMMIT)).toHaveLength(1);
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('55');
  });

  it('blocks the same EBOM through save and reload, keeps the file and requires another preview', async () => {
    const saving = deferred();
    const reload = deferred();
    const path = BASE + '/boms/bom-1';
    let sent = false;
    const server = install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(withUpdate());
      if (req.pathname === path && req.method === 'PUT') {
        sent = true;
        return saving.promise;
      }
      if (req.pathname === path && sent) return reload.promise;
    });
    const user = await open('&bom=bom-1');
    await user.click(screen.getByTestId('pdm-import-close-btn'));
    fireEvent.change(await screen.findByTestId('bom-qty-/k1'), { target: { value: '55' } });
    await user.click(screen.getByTestId('bom-save'));
    await user.click(screen.getByTestId('pdm-open-import-btn'));
    await previewFile(user);
    expect(await screen.findByTestId('pdm-import-draft')).toHaveTextContent('ACT-100');
    const detail = makeBomDetail({ rootPartNumber: 'ACT-100', rootPartId: 'part-root', lines: [makeLine({ quantity: '55' })] });
    await act(async () => saving.resolve(jsonResponse({ scopeVersion: 6, result: detail })));
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    expect(screen.getByTestId('pdm-import-draft')).toBeInTheDocument();
    await act(async () => reload.resolve(jsonResponse({ scopeVersion: 6, item: detail })));
    expect(screen.getByTestId('pdm-import-file-name')).toHaveTextContent('자재.xlsx');
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    await user.click(screen.getByTestId('pdm-import-preview-btn'));
    expect(await screen.findByTestId('pdm-import-confirm')).not.toBeChecked();
    await user.click(screen.getByTestId('pdm-import-confirm'));
    expect(screen.getByTestId('pdm-import-commit-btn')).toBeEnabled();
    expect(server.sent(COMMIT)).toHaveLength(0);
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('55');
  });

  it('does not expose pre-import lines to editing while the affected BOM reloads', async () => {
    const pending = deferred();
    let imported = false;
    install((req) => {
      if (req.pathname === PREVIEW) return jsonResponse(withUpdate());
      if (req.pathname === COMMIT) {
        imported = true;
        return saved();
      }
      if (imported && req.pathname === BASE + '/boms/bom-1') return pending.promise;
    });
    const user = await open('&bom=bom-1');
    await screen.findByTestId('bom-qty-/k1');
    await previewFile(user);
    await user.click(await screen.findByTestId('pdm-import-confirm'));
    await user.click(screen.getByTestId('pdm-import-commit-btn'));
    await screen.findByTestId('pdm-import-result');
    await user.click(screen.getByTestId('pdm-import-close-btn'));
    expect(screen.getByTestId('bom-qty-/k1')).not.toBeVisible();
    const item = makeBomDetail({ rootPartNumber: 'ACT-100', rootPartId: 'part-root', lines: [makeLine({ quantity: '2.25' })] });
    await act(async () => pending.resolve(jsonResponse({ scopeVersion: 8, item })));
    await waitFor(() => expect(screen.getByTestId('bom-qty-/k1')).toBeVisible());
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('2.25');
  });

  it('keeps the focus moved by keyboard during preview', async () => {
    const pending = deferred();
    install((req) => req.pathname === PREVIEW ? pending.promise : undefined);
    const user = await open();
    await previewFile(user);
    const close = screen.getByTestId('pdm-import-close-btn');
    close.focus();
    await act(async () => pending.resolve(jsonResponse(withUpdate())));
    expect(close).toHaveFocus();
  });

  it('drops late responses after switching the user or the scope', async () => {
    const replies = [deferred(), deferred()];
    let count = 0;
    install((req) => (req.pathname === PREVIEW ? replies[count++].promise : undefined));
    const user = await open();
    await previewFile(user);
    // 창 밖은 비활성이라 실제로는 다른 탭의 로그인이나 뒤로 가기로 바뀐다.
    fireEvent.click(screen.getByText('사용자 전환'));
    await waitFor(() => expect(screen.queryByTestId('pdm-import-modal')).not.toBeInTheDocument());
    await act(async () => replies[0].resolve(jsonResponse(makePreview())));
    await user.click(await screen.findByTestId('pdm-open-import-btn'));
    expect(screen.queryByTestId('pdm-import-preview')).not.toBeInTheDocument();
    expect(screen.getByTestId('pdm-import-file-name')).toHaveTextContent('선택한 파일이 없습니다.');

    await previewFile(user);
    fireEvent.change(screen.getByTestId('pdm-scope-select'), { target: { value: 'scope-2' } });
    await waitFor(() => expect(screen.queryByTestId('pdm-import-modal')).not.toBeInTheDocument());
    await act(async () => replies[1].resolve(jsonResponse(makePreview())));
    await user.click(await screen.findByTestId('pdm-open-import-btn'));
    expect(screen.getByTestId('pdm-import-modal')).toHaveTextContent('PDM-002');
    expect(screen.queryByTestId('pdm-import-preview')).not.toBeInTheDocument();
  });
});
