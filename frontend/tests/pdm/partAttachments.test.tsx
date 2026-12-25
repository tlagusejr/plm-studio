import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../../src/App';
import type { PartAttachment } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makePart,
  makeRevision,
  makeScope,
  removeBlobUrlMocks,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const ATTACHMENTS = `${BASE}/parts/part-1/revisions/rev-a1/attachments`;
const DOC_REVISION = makeRevision({ revisionId: 'doc-rev-1' });
const FILE = { fileName: '조립도.pdf', sizeBytes: 9, sha256: 'a'.repeat(64), mimeType: 'application/pdf' };

const ATTACHMENT: PartAttachment = {
  id: 'att-1',
  partRevisionId: 'rev-a1',
  documentId: 'doc-1',
  documentNumber: 'DOC-001',
  documentTitle: '조립 도면',
  documentRevision: DOC_REVISION,
  file: FILE,
  linkedBy: 'u-pm',
  linkedAt: '2026-12-23T00:00:00Z',
};

const created: Blob[] = [];
let revoked: string[] = [];

beforeEach(() => {
  created.length = 0;
  revoked = [];
  // jsdom에는 Blob URL이 없다.
  URL.createObjectURL = vi.fn((blob: Blob) => {
    created.push(blob);
    return `blob:preview-${created.length}`;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
});

afterEach(removeBlobUrlMocks);

function pdfResponse(contentType = 'application/pdf'): Response {
  return new Response('%PDF-1.7\n', {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': "inline; filename*=UTF-8''%EC%A1%B0%EB%A6%BD%EB%8F%84.pdf",
    },
  });
}

interface Server {
  version: number;
  items: PartAttachment[];
  requests: MockRequest[];
}

function install(override?: (req: MockRequest, server: Server) => Response | Promise<Response> | undefined): Server {
  const server: Server = { version: 5, items: [ATTACHMENT], requests: [] };
  const part = makePart({ id: 'part-1', ownerId: 'u-pm' });
  installMockFetch((req) => {
    server.requests.push(req);
    const custom = override?.(req, server);
    if (custom) return custom;
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ myRole: req.demoUser === 'viewer' ? 'VIEWER' : 'MANAGER' })] });
    }
    if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: server.version, items: [part] });
    if (req.pathname === `${BASE}/parts/part-1`) return jsonResponse({ scopeVersion: server.version, item: part });
    if (req.pathname === `${BASE}/parts/part-1/revisions`) {
      return jsonResponse({ scopeVersion: server.version, items: [part.revision] });
    }
    if (req.pathname === ATTACHMENTS && req.method === 'GET') {
      return jsonResponse({ scopeVersion: server.version, items: server.items });
    }
    if (req.pathname === `${ATTACHMENTS}/att-1/content`) return pdfResponse();
    if (req.pathname === `${BASE}/documents`) {
      return jsonResponse({
        scopeVersion: server.version,
        items: [
          {
            id: 'doc-2',
            number: 'DOC-002',
            title: '검사 도면',
            ownerId: 'u-pm',
            revision: DOC_REVISION,
            latestRevisionId: 'doc2-rev-1',
            file: FILE,
            checkout: null,
          },
        ],
      });
    }
    if (req.pathname === `${BASE}/documents/doc-2/revisions`) {
      return jsonResponse({
        scopeVersion: server.version,
        items: [
          { revision: makeRevision({ revisionId: 'doc2-rev-2', iteration: 2 }), file: { ...FILE, fileName: 'memo.txt' } },
          { revision: makeRevision({ revisionId: 'doc2-rev-1', state: 'RELEASED' }), file: FILE },
        ],
      });
    }
    return undefined;
  });
  return server;
}

async function openSection(login = 'pm') {
  renderWithProviders(<AppRoutes />, { entries: ['/pdm/parts?scope=scope-1&part=part-1'], login });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-part-attachments-open'));
  await screen.findByTestId('pdm-part-attachment-list');
  return user;
}

const sent = (server: Server, method: string, pathname: string) =>
  server.requests.filter((req) => req.method === method && req.pathname === pathname);

describe('품목 PDF 첨부', () => {
  it('PDF-10 인증 fetch의 Blob으로 미리 보고 닫으면 URL을 해제하며 조회자는 바꿀 수 없다', async () => {
    const server = install();
    const user = await openSection('viewer');

    const row = screen.getByTestId('pdm-part-attachment-att-1');
    expect(row).toHaveTextContent('DOC-001 A.1');
    expect(row).toHaveTextContent('PDF 미발행');
    expect(row).toHaveTextContent(FILE.sha256);
    expect(screen.queryByTestId('pdm-part-attachment-link-form')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-part-attachment-unlink-att-1')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('pdm-part-attachment-preview-att-1'));
    const frame = await screen.findByTestId('pdm-part-attachment-preview-frame');
    expect(frame).toHaveAttribute('src', 'blob:preview-1');
    expect(created[0].type).toBe('application/pdf');
    const content = sent(server, 'GET', `${ATTACHMENTS}/att-1/content`)[0];
    expect(content.demoUser).toBe('viewer');
    expect(content.params.get('disposition')).toBe('inline');
    expect(revoked).toEqual([]);

    await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    await waitFor(() => expect(revoked).toEqual(['blob:preview-1']));
    expect(screen.queryByTestId('pdm-part-attachment-preview-frame')).not.toBeInTheDocument();

    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await user.click(screen.getByTestId('pdm-part-attachment-download-att-1'));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(sent(server, 'GET', `${ATTACHMENTS}/att-1/content`)[1].params.get('disposition')).toBe('attachment');
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('조립도.pdf');
  });

  it('PDF-11 사용자를 바꾸면 미리보기 URL을 해제하고 늦게 온 본문은 열지 않는다', async () => {
    let release: (() => void) | null = null;
    let delay = false;
    install((req) => {
      if (req.pathname !== `${ATTACHMENTS}/att-1/content` || !delay) return undefined;
      return new Promise<Response>((resolve) => {
        release = () => resolve(pdfResponse());
      });
    });
    const user = await openSection();
    await user.click(screen.getByTestId('pdm-part-attachment-preview-att-1'));
    await screen.findByTestId('pdm-part-attachment-preview-frame');

    // 모달이 뒤를 가리므로 선택기 값 변경 이벤트를 직접 보낸다.
    fireEvent.change(screen.getByTestId('demo-user-select'), { target: { value: 'viewer' } });
    await waitFor(() => expect(revoked).toEqual(['blob:preview-1']));
    expect(screen.queryByTestId('pdm-part-attachment-preview-frame')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-part-attachment-list')).not.toBeInTheDocument();

    await user.click(await screen.findByTestId('pdm-part-row-part-1'));
    await user.click(await screen.findByTestId('pdm-part-attachments-open'));
    await screen.findByTestId('pdm-part-attachment-list');
    delay = true;
    await user.click(screen.getByTestId('pdm-part-attachment-preview-att-1'));
    await waitFor(() => expect(release).not.toBeNull());
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(created).toHaveLength(1);
    expect(screen.queryByTestId('pdm-part-attachment-preview-frame')).not.toBeInTheDocument();
  });

  it('PDF-12 PDF 개정만 골라 목록 버전으로 연결·해제하고 충돌은 다시 보내지 않는다', async () => {
    let conflicts = 1;
    const server = install((req, state) => {
      if (req.pathname === ATTACHMENTS && req.method === 'POST') {
        if (conflicts > 0) {
          conflicts -= 1;
          state.version = 8;
          return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
        }
        state.version += 1;
        const item = { ...ATTACHMENT, id: 'att-2', documentId: 'doc-2', documentNumber: 'DOC-002' };
        state.items = [...state.items, item];
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: item }, 201);
      }
      if (req.pathname === `${ATTACHMENTS}/att-1` && req.method === 'DELETE') {
        state.version += 1;
        state.items = state.items.filter((item) => item.id !== 'att-1');
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { id: 'att-1' } });
      }
      return undefined;
    });
    const user = await openSection();
    const form = screen.getByTestId('pdm-part-attachment-link-form');
    const submit = within(form).getByTestId('pdm-part-attachment-link-btn');
    expect(submit).toBeDisabled();

    await within(form).findByRole('option', { name: /DOC-002/ });
    await user.selectOptions(within(form).getByTestId('pdm-part-attachment-document'), 'doc-2');
    await within(form).findByRole('option', { name: /발행|RELEASED|A\.1/ });
    expect(within(form).queryByRole('option', { name: /memo\.txt/ })).not.toBeInTheDocument();
    await user.selectOptions(within(form).getByTestId('pdm-part-attachment-revision'), 'doc2-rev-1');
    await user.click(submit);

    await screen.findByTestId('stale-version-banner');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(sent(server, 'POST', ATTACHMENTS)).toHaveLength(1);

    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await screen.findByTestId('pdm-part-attachment-att-2');
    const posts = sent(server, 'POST', ATTACHMENTS);
    expect(posts.map((req) => req.headers.get('If-Match'))).toEqual(['"5"', '"8"']);
    expect(posts[1].body).toEqual({ documentId: 'doc-2', documentRevisionId: 'doc2-rev-1' });

    await waitFor(() => expect(screen.getByTestId('pdm-part-attachment-unlink-att-1')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-part-attachment-unlink-att-1'));
    await waitFor(() => expect(screen.queryByTestId('pdm-part-attachment-att-1')).not.toBeInTheDocument());
    expect(sent(server, 'DELETE', `${ATTACHMENTS}/att-1`)[0].headers.get('If-Match')).toBe('"9"');
  });

  it('PDF-13 저장하지 않은 초안이 있으면 첨부 변경을 막고 PDF가 아닌 응답은 열지 않는다', async () => {
    install((req) => (req.pathname === `${ATTACHMENTS}/att-1/content` ? pdfResponse('text/html') : undefined));
    const user = await openSection();

    await user.type(screen.getByTestId('pdm-part-edit-name'), ' 수정');
    expect(screen.getByTestId('pdm-part-attachment-unlink-att-1')).toBeDisabled();

    await user.click(screen.getByTestId('pdm-part-attachment-preview-att-1'));
    expect(await screen.findByText('PDF가 아닌 응답이라 열지 않았습니다.')).toBeInTheDocument();
    expect(created).toEqual([]);
    expect(screen.queryByTestId('pdm-part-attachment-preview-frame')).not.toBeInTheDocument();
  });

  it('PDF-14 중복 409 뒤 사라진 문서 선택은 비우고 화면에 보이는 선택과 연결 버튼 상태를 맞춘다', async () => {
    const server = install((req, state) => {
      if (req.pathname === ATTACHMENTS && req.method === 'POST') {
        // 그사이 다른 화면이 같은 문서를 연결했다.
        state.version = 8;
        state.items = [...state.items, { ...ATTACHMENT, id: 'att-2', documentId: 'doc-2', documentNumber: 'DOC-002' }];
        return apiErrorResponse(409, 'DUPLICATE', '이미 첨부한 문서입니다.');
      }
      if (req.pathname === `${ATTACHMENTS}/att-2` && req.method === 'DELETE') {
        state.version += 1;
        state.items = state.items.filter((item) => item.id !== 'att-2');
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { id: 'att-2' } });
      }
      return undefined;
    });
    const user = await openSection();
    const form = screen.getByTestId('pdm-part-attachment-link-form');
    const submit = within(form).getByTestId('pdm-part-attachment-link-btn');
    const documentSelect = within(form).getByTestId('pdm-part-attachment-document');
    const revisionSelect = within(form).getByTestId('pdm-part-attachment-revision');

    await within(form).findByRole('option', { name: /DOC-002/ });
    await user.selectOptions(documentSelect, 'doc-2');
    await within(form).findByRole('option', { name: /A\.1/ });
    await user.selectOptions(revisionSelect, 'doc2-rev-1');
    await user.click(submit);

    await screen.findByTestId('pdm-part-attachment-att-2');
    expect(within(form).getByText(/이미 첨부한 문서입니다/)).toBeInTheDocument();
    expect(documentSelect).toHaveValue('');
    expect(revisionSelect).toHaveValue('');
    expect(revisionSelect).toBeDisabled();
    expect(submit).toBeDisabled();
    expect(sent(server, 'POST', ATTACHMENTS)).toHaveLength(1);

    // 해제해 후보로 돌아와도 버린 선택이 되살아나지 않는다.
    await waitFor(() => expect(screen.getByTestId('pdm-part-attachment-unlink-att-2')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-part-attachment-unlink-att-2'));
    await within(form).findByRole('option', { name: /DOC-002/ });
    expect(documentSelect).toHaveValue('');
    expect(submit).toBeDisabled();
  });

  it('PDF-18 첨부 본문 요청도 파일 형식과 JSON 오류를 함께 Accept로 보낸다', async () => {
    const server = install();
    const user = await openSection();
    await user.click(screen.getByTestId('pdm-part-attachment-preview-att-1'));
    await screen.findByTestId('pdm-part-attachment-preview-frame');
    expect(sent(server, 'GET', `${ATTACHMENTS}/att-1/content`)[0].headers.get('Accept')).toBe('application/pdf, application/json');
    // 미리보기 URL 해제까지 끝낸 뒤 테스트를 마친다.
    await user.click(screen.getByRole('button', { name: '모달 닫기' }));
    await waitFor(() => expect(revoked).toContain('blob:preview-1'));
  });

  describe('STEP 파일', () => {
    const STEP: PartAttachment = {
      ...ATTACHMENT,
      id: 'att-step',
      documentId: 'doc-3',
      documentNumber: 'DOC-003',
      file: { ...FILE, fileName: '받침대.STEP', mimeType: 'model/step' },
    };
    const stepResponse = (contentType: string) =>
      new Response('ISO-10303-21;\n', {
        status: 200,
        headers: { 'Content-Type': contentType, 'Content-Disposition': 'attachment; filename="model.step"' },
      });
    const installStep = (contentType = 'application/octet-stream') =>
      install((req, state) => {
        if (!state.items.includes(STEP)) state.items = [...state.items, STEP];
        return req.pathname === `${ATTACHMENTS}/att-step/content` ? stepResponse(contentType) : undefined;
      });

    it('PDF와 구분해 보여 주고 미리보기 없이 내려받기만 한다', async () => {
      const server = installStep();
      const user = await openSection();
      const row = screen.getByTestId('pdm-part-attachment-att-step');
      expect(row).toHaveTextContent('STEP 미발행');
      expect(row).not.toHaveTextContent('PDF');
      expect(screen.getByTestId('pdm-part-attachment-att-1')).toHaveTextContent('PDF 미발행');
      expect(screen.getByTestId('pdm-part-attachment-preview-att-1')).toBeInTheDocument();
      expect(screen.queryByTestId('pdm-part-attachment-preview-att-step')).not.toBeInTheDocument();

      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      await user.click(screen.getByTestId('pdm-part-attachment-download-att-step'));
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('model.step');
      expect(created[0].type).toBe('application/octet-stream');
      const content = sent(server, 'GET', `${ATTACHMENTS}/att-step/content`)[0];
      expect(content.params.get('disposition')).toBe('attachment');
      expect(content.headers.get('Accept')).toBe('application/octet-stream, application/json');
      expect(screen.queryByTestId('pdm-part-attachment-preview-frame')).not.toBeInTheDocument();
    });

    it('다른 형식의 응답은 내려받지 않는다', async () => {
      installStep('text/html');
      const user = await openSection();
      await user.click(screen.getByTestId('pdm-part-attachment-download-att-step'));
      expect(await screen.findByText('STEP 파일이 아닌 응답이라 내려받지 않았습니다.')).toBeInTheDocument();
      expect(created).toEqual([]);
    });

    it('문서의 STEP 개정도 골라 연결할 수 있다', async () => {
      const server = install((req, state) => {
        if (req.pathname === `${BASE}/documents/doc-2/revisions`) {
          const files = ['a.step', 'b.STP', 'c.igs', 'd.step.zip'];
          return jsonResponse({
            scopeVersion: state.version,
            items: files.map((fileName, index) => ({
              revision: makeRevision({ revisionId: `doc2-rev-${index}`, iteration: index + 1 }),
              file: { ...FILE, fileName },
            })),
          });
        }
        if (req.pathname === ATTACHMENTS && req.method === 'POST') {
          state.version += 1;
          state.items = [...state.items, { ...STEP, documentId: 'doc-2' }];
          return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: STEP }, 201);
        }
        return undefined;
      });
      const user = await openSection();
      const form = screen.getByTestId('pdm-part-attachment-link-form');
      await within(form).findByRole('option', { name: /DOC-002/ });
      await user.selectOptions(within(form).getByTestId('pdm-part-attachment-document'), 'doc-2');
      await within(form).findByRole('option', { name: /a\.step/ });
      expect(within(form).getByRole('option', { name: /b\.STP/ })).toBeInTheDocument();
      expect(within(form).queryByRole('option', { name: /c\.igs|d\.step\.zip/ })).not.toBeInTheDocument();
      await user.selectOptions(within(form).getByTestId('pdm-part-attachment-revision'), 'doc2-rev-1');
      await user.click(within(form).getByTestId('pdm-part-attachment-link-btn'));
      await screen.findByTestId('pdm-part-attachment-att-step');
      expect(sent(server, 'POST', ATTACHMENTS)[0].body).toEqual({ documentId: 'doc-2', documentRevisionId: 'doc2-rev-1' });
    });
  });
});
