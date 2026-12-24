import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pdmApi } from '../../src/api/pdm';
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
  removeBlobUrlMocks,
  renderWithProviders,
  TestBomView,
  type MockRequest,
} from './testUtils';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BASE = '/api/v1/pdm/scopes/scope-1';
const EXPORT = `${BASE}/boms/bom-1/export`;
const BYTES = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255, 128, 7]);

const created: Blob[] = [];
let revoked: string[] = [];

beforeEach(() => {
  created.length = 0;
  revoked = [];
  // jsdom에는 Blob URL이 없다.
  URL.createObjectURL = vi.fn((blob: Blob) => {
    created.push(blob);
    return `blob:export-${created.length}`;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
});

afterEach(async () => {
  await removeBlobUrlMocks();
  vi.restoreAllMocks();
});

function xlsxResponse(contentType = XLSX): Response {
  return new Response(BYTES, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': 'attachment; filename="ACT-100_BOM_A.2_IN_WORK.xlsx"',
    },
  });
}

function install(override?: (req: MockRequest) => Response | Promise<Response> | undefined) {
  const requests: MockRequest[] = [];
  const root = makePart({ id: 'part-root', number: 'ACT-100', revision: makeRevision({ revisionId: 'rev-root' }) });
  const line = makeLine({ lineKey: 'k1' });
  const first = makeRevision({ revisionId: 'bom-rev-1' });
  const second = makeRevision({ revisionId: 'bom-rev-2', iteration: 2, sequenceNo: 2 });
  const detailOf = (revision = second) =>
    makeBomDetail({
      id: 'bom-1',
      ownerId: 'u-pm',
      rootPartId: root.id,
      rootPartNumber: root.number,
      rootPartRevisionId: 'rev-root',
      lines: [line],
      revision,
      latestRevisionId: second.revisionId,
    });

  installMockFetch((req) => {
    requests.push(req);
    const custom = override?.(req);
    if (custom) return custom;
    const selected = req.params.get('revisionId') === first.revisionId ? first : second;
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'MANAGER' })] });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 5, items: [detailOf()] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [second, first] });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion: 5, item: makeBomTree({ nodes: [makeTreeNode({ path: ['k1'], line })] }) });
    }
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion: 5, item: detailOf(selected) });
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion: 5, item: root });
    if (req.pathname === EXPORT) return xlsxResponse();
    return undefined;
  });
  return { requests, exports: () => requests.filter((req) => req.pathname === EXPORT) };
}

async function open(search = '', login = 'pm') {
  const view = renderWithProviders(<PdmBomBrowser View={TestBomView} />, {
    entries: [`/pdm/bom?scope=scope-1&bom=bom-1${search}`],
    login,
  });
  const button = await screen.findByTestId('pdm-bom-export-btn');
  await waitFor(() => expect(button).toBeEnabled());
  return { ...view, button, user: userEvent.setup() };
}

const spyDownload = () => vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

/** jsdom Blob에는 arrayBuffer()가 없어 FileReader로 읽는다. */
const readBytes = (blob: Blob) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

describe('BOM XLSX 내보내기', () => {
  it('maps the export operation to GET with the exact revisionId, XLSX and JSON Accept and no If-Match', async () => {
    const server = install();
    const download = await pdmApi.exportBom('scope-1', 'bom-1', 'bom-rev-1', { demoUser: 'pm' });

    const [sent] = server.exports();
    expect(sent.method).toBe('GET');
    expect(sent.params.get('revisionId')).toBe('bom-rev-1');
    expect(sent.headers.get('Accept')).toBe(`${XLSX}, application/json`);
    expect(sent.headers.get('X-Demo-User')).toBe('pm');
    expect(sent.headers.has('If-Match')).toBe(false);
    expect(download.fileName).toBe('ACT-100_BOM_A.2_IN_WORK.xlsx');
    expect(download.contentType).toBe(XLSX);
  });

  it('UI-06 화면에 보이는 개정 ID를 명시해 받은 바이트를 저장하고 URL을 해제한다', async () => {
    const server = install();
    const click = spyDownload();
    const { button, user } = await open();

    await user.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));

    // 최신을 보고 있어도 화면의 개정을 그대로 지정한다.
    expect(server.exports()[0].params.get('revisionId')).toBe('bom-rev-2');
    expect(server.exports()[0].demoUser).toBe('pm');
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('ACT-100_BOM_A.2_IN_WORK.xlsx');
    expect(await readBytes(created[0])).toEqual(BYTES);
    await waitFor(() => expect(revoked).toEqual(['blob:export-1']), { timeout: 3000 });
  });

  it('UI-06 고정 개정은 그 ID로 받고 서버 거절은 메시지로 보여 준다', async () => {
    let reject = true;
    const server = install((req) =>
      req.pathname === EXPORT && reject ? apiErrorResponse(400, 'INVALID_INPUT', 'BOM 레벨은 100을 넘을 수 없습니다.') : undefined,
    );
    const click = spyDownload();
    const { button, user } = await open('&bomRev=bom-rev-1');

    await user.click(button);
    expect(await screen.findByText(/BOM 레벨은 100을 넘을 수 없습니다/)).toBeInTheDocument();
    expect(server.exports()[0].params.get('revisionId')).toBe('bom-rev-1');
    expect(click).not.toHaveBeenCalled();
    expect(created).toEqual([]);

    reject = false;
    await user.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/BOM 레벨은 100을 넘을 수 없습니다/)).not.toBeInTheDocument();
  });

  it('UI-06 XLSX가 아닌 응답은 저장하지 않는다', async () => {
    install((req) => (req.pathname === EXPORT ? xlsxResponse('text/html') : undefined));
    const click = spyDownload();
    const { button, user } = await open();

    await user.click(button);

    expect(await screen.findByText('XLSX가 아닌 응답이라 저장하지 않았습니다.')).toBeInTheDocument();
    expect(click).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  const BLOCKED = '저장하지 않은 초안을 먼저 저장하거나 충돌을 해결하세요.';

  it('UI-07 저장하지 않은 변경이 있으면 내보낼 수 없고 되돌리면 다시 된다', async () => {
    const server = install();
    const { button, user } = await open();
    const quantity = screen.getByTestId('bom-qty-/k1') as HTMLInputElement;
    const original = quantity.value;

    await user.type(quantity, '1');
    expect(JSON.parse(screen.getByTestId('bom-draft').textContent!)).toMatchObject({ dirty: true, conflict: null });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', BLOCKED);
    await user.click(button);
    expect(server.exports()).toHaveLength(0);

    await user.clear(quantity);
    await user.type(quantity, original);
    expect(button).toBeEnabled();
  });

  it('UI-07 저장 충돌이 남아 있으면 편집을 되돌려도 내보낼 수 없다', async () => {
    const server = install((req) =>
      req.pathname === `${BASE}/boms/bom-1` && req.method === 'PUT'
        ? apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.')
        : undefined,
    );
    const { button, user } = await open();
    const quantity = screen.getByTestId('bom-qty-/k1') as HTMLInputElement;
    const original = quantity.value;

    await user.type(quantity, '1');
    await user.click(screen.getByTestId('bom-save'));
    await waitFor(() => expect(server.requests.some((req) => req.method === 'PUT')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('bom-draft').textContent).toContain('save-rejected'));

    // 편집을 되돌려 저장하지 않은 변경이 없는 상태에서 충돌만으로 막히는지 본다.
    await user.clear(quantity);
    await user.type(quantity, original);
    const draft = JSON.parse(screen.getByTestId('bom-draft').textContent!);
    expect(draft.dirty).toBe(false);
    expect(draft.conflict).toMatchObject({ kind: 'save-rejected' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', BLOCKED);
    await user.click(button);
    expect(server.exports()).toHaveLength(0);
  });

  it.each([
    ['사용자', async (user: ReturnType<typeof userEvent.setup>) => {
      await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    }],
    ['개정', async (user: ReturnType<typeof userEvent.setup>) => {
      await user.selectOptions(screen.getByTestId('pdm-bom-revision-select'), 'bom-rev-1');
    }],
  ])('UI-07 내보내는 중 %s을 바꾸면 늦게 온 파일을 저장하지 않는다', async (target, leave) => {
    let release: (() => void) | null = null;
    install((req) =>
      req.pathname === EXPORT
        ? new Promise<Response>((resolve) => {
            release = () => resolve(xlsxResponse());
          })
        : undefined,
    );
    const click = spyDownload();
    if (target === '사용자') {
      // 사용자 선택기는 앱 셸에 있다.
      const { AppRoutes } = await import('../../src/App');
      renderWithProviders(<AppRoutes />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });
    } else {
      renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });
    }
    const user = userEvent.setup();
    const button = await screen.findByTestId('pdm-bom-export-btn');
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    await waitFor(() => expect(release).not.toBeNull());
    expect(button).toBeDisabled();
    await leave(user);
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(click).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });
});
