import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PublicSettingsProvider } from '../../src/context/PublicSettingsContext';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import type { DocumentFile, DocumentVersion, PdmDocument } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeRevision,
  makeScope,
  removeBlobUrlMocksAfterTest,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const SCOPE = makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' });

describe('Document checkout/checkin/history flows', () => {
  it('handles checkout conflict, cancel, checkin multipart, revision history, download and FILE_TOO_LARGE', async () => {
    const revA1 = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A.1', iteration: 1, sequenceNo: 1 });
    const revA2 = makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A.2', iteration: 2, sequenceNo: 2 });
    const fileV1: DocumentFile = { fileName: 'spec.txt', sizeBytes: 5, sha256: 'sha-v1', mimeType: 'text/plain' };
    const fileV2: DocumentFile = { fileName: 'spec_v2.txt', sizeBytes: 6, sha256: 'sha-v2', mimeType: 'text/plain' };
    let scopeVersion = 5;
    let doc: PdmDocument = {
      id: 'doc-1',
      number: 'DOC-1001',
      title: '조립 도면',
      ownerId: 'u-pm',
      revision: revA1,
      latestRevisionId: revA1.revisionId,
      file: null,
      checkout: null,
    };
    let versions: DocumentVersion[] = [{ revision: revA1, file: null }];
    let conflictOnce = true;
    const checkoutCalls: Array<{ ifMatch: string | null }> = [];
    const checkinCalls: Array<{ ifMatch: string | null; fileName: string; note: string | null; size: number }> = [];
    const downloadCalls: string[] = [];

    const notice = '<b>파일 안내</b>\n'.padEnd(1000, 'x');
    const handle = async (req: MockRequest): Promise<Response | undefined> => {
      if (req.apiPath === '/settings/public') return jsonResponse({ UPLOAD_POLICY_NOTICE: notice, UI_DEFAULT_PAGE_SIZE: '잘못된 형식' });
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/documents` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: [doc] });
      }
      if (req.pathname === `${base}/documents/doc-1` && req.method === 'GET') {
        const requestedRevision = req.params.get('revisionId');
        if (requestedRevision) {
          const found = versions.find((v) => v.revision.revisionId === requestedRevision);
          if (!found) return apiErrorResponse(404, 'NOT_FOUND', '고정 개정을 찾을 수 없습니다.');
          return jsonResponse({
            scopeVersion,
            item: { ...doc, revision: found.revision, file: found.file, checkout: null },
          });
        }
        return jsonResponse({ scopeVersion, item: doc });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: versions });
      }
      if (req.pathname === `${base}/documents/doc-1/checkout` && req.method === 'POST') {
        checkoutCalls.push({ ifMatch: req.headers.get('If-Match') });
        if (conflictOnce) {
          conflictOnce = false;
          return apiErrorResponse(409, 'CHECKOUT_CONFLICT', '이미 다른 사용자가 체크아웃했습니다.');
        }
        scopeVersion += 1;
        doc = {
          ...doc,
          checkout: { userId: 'u-pm', checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: doc.revision.revisionId },
        };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: doc });
      }
      if (req.pathname === `${base}/documents/doc-1/cancel-checkout` && req.method === 'POST') {
        scopeVersion += 1;
        doc = { ...doc, checkout: null };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: doc });
      }
      if (req.pathname === `${base}/documents/doc-1/checkin` && req.method === 'POST') {
        const form = req.rawBody;
        expect(form).toBeInstanceOf(FormData);
        const formData = form as FormData;
        const file = formData.get('file') as File;
        const note = formData.get('note');
        checkinCalls.push({
          ifMatch: req.headers.get('If-Match'),
          fileName: file?.name ?? '',
          note: typeof note === 'string' ? note : null,
          size: file?.size ?? -1,
        });
        scopeVersion += 1;
        if (doc.file === null) {
          // 첫 체크인은 A.1에 파일을 붙인다.
          doc = { ...doc, file: { ...fileV1, fileName: file.name }, checkout: null };
          versions = [{ revision: revA1, file: doc.file }];
        } else {
          // 다음 체크인은 새 반복을 만든다.
          doc = {
            ...doc,
            revision: revA2,
            latestRevisionId: revA2.revisionId,
            file: { ...fileV2, fileName: file.name },
            checkout: null,
          };
          versions = [{ revision: revA2, file: doc.file }, ...versions];
        }
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: doc });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions/rev-a1/content` && req.method === 'GET') {
        downloadCalls.push(req.pathname);
        return new Response(new Blob(['hello']), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="spec_v1.txt"',
          },
        });
      }
      return undefined;
    };
    installMockFetch(handle);

    const createObjectURL = vi.fn(() => 'blob:test-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    removeBlobUrlMocksAfterTest();

    renderWithProviders(<PublicSettingsProvider><PdmDocumentsPage /></PublicSettingsProvider>, {
      entries: ['/pdm/documents?scope=scope-1&doc=doc-1'],
      login: 'pm',
    });

    expect(await screen.findByDisplayValue('조립 도면')).toBeInTheDocument();
    const user = userEvent.setup();

    // 1) 체크아웃 경합 409
    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('api-error-banner')).toHaveTextContent('CHECKOUT_CONFLICT');
    });
    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0].ifMatch).toBe('"5"');

    // 2) 재시도 성공 → 체크아웃 정보 표시
    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    await screen.findByTestId('pdm-doc-checkout-info');
    expect(screen.getByTestId('pdm-doc-checkout-info')).toHaveTextContent('박피엠');
    expect(checkoutCalls[1].ifMatch).toBe('"5"');

    // 3) 체크아웃 취소
    await user.click(screen.getByTestId('pdm-doc-cancel-checkout-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('pdm-doc-checkout-info')).not.toBeInTheDocument();
    });

    // 4) 다시 체크아웃 후 20MB 초과 파일은 요청 전에 거부
    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    await screen.findByTestId('pdm-doc-checkin-form');
    const bigFile = new File(['x'], 'big.bin', { type: 'application/octet-stream' });
    Object.defineProperty(bigFile, 'size', { value: 20 * 1024 * 1024 + 1 });
    const fileInput = screen.getByTestId('pdm-doc-checkin-file') as HTMLInputElement;
    expect(fileInput).toHaveAccessibleName('파일 (최대 20MB)');
    expect(fileInput).toHaveAccessibleDescription(notice);
    const help = document.getElementById(fileInput.getAttribute('aria-describedby')!)!;
    expect(help.textContent).toBe(notice);
    expect(help.querySelector('b')).toBeNull();
    await user.upload(fileInput, bigFile);
    await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
    expect(await screen.findByTestId('pdm-doc-validation-error')).toHaveTextContent('FILE_TOO_LARGE');
    expect(checkinCalls).toHaveLength(0);

    // 5) 첫 체크인 multipart
    const file1 = new File(['hello'], 'spec.txt', { type: 'text/plain' });
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), file1);
    await user.type(screen.getByTestId('pdm-doc-checkin-note'), '첫 체크인');
    await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
    await waitFor(() => expect(checkinCalls).toHaveLength(1));
    expect(checkinCalls[0]).toMatchObject({ fileName: 'spec.txt', note: '첫 체크인', size: 5 });
    await waitFor(() => {
      expect(screen.getByTestId('pdm-doc-current-file')).toHaveTextContent('spec.txt');
    });
    expect(screen.getByTestId('pdm-doc-current-file')).toHaveTextContent('sha-v1');

    // 6) 두 번째 체크인은 새 반복 A.2 생성
    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    await screen.findByTestId('pdm-doc-checkin-form');
    const file2 = new File(['hello2'], 'spec_v2.txt', { type: 'text/plain' });
    await user.upload(screen.getByTestId('pdm-doc-checkin-file'), file2);
    await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
    await waitFor(() => expect(checkinCalls).toHaveLength(2));
    expect(checkinCalls[1]).toMatchObject({ fileName: 'spec_v2.txt' });
    await waitFor(() => {
      expect(screen.getByTestId('pdm-doc-current-file')).toHaveTextContent('spec_v2.txt');
      expect(screen.getByTestId('pdm-doc-versions-list')).toHaveTextContent('A.2');
      expect(screen.getByTestId('pdm-doc-versions-list')).toHaveTextContent('A.1');
    });

    // 7) 과거 버전 A.1 보기 → 고정 개정 내용/SHA 확인, 편집 불가
    await user.click(screen.getByTestId('pdm-doc-version-view-rev-a1'));
    await waitFor(() => {
      expect(screen.getByTestId('pdm-doc-current-file')).toHaveTextContent('sha-v1');
    });
    expect(screen.getByTestId('pdm-doc-readonly-reason')).toHaveTextContent('최신 개정만 편집할 수 있습니다');
    expect(screen.getByText('과거 개정')).toBeInTheDocument();

    // 8) 과거 버전 다운로드
    await user.click(screen.getByTestId('pdm-doc-download-rev-a1'));
    await waitFor(() => expect(downloadCalls).toHaveLength(1));
    expect(createObjectURL).toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId('pdm-doc-download-status')).toHaveTextContent('spec_v1.txt');
      expect(screen.getByTestId('pdm-doc-download-status')).toHaveTextContent('A.1 이전 버전');
    });
  });

  it('calls the latest version latest and shows the server guidance when a stored file is damaged', async () => {
    const latest = makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A.2', iteration: 2, sequenceNo: 2 });
    const file: DocumentFile = { fileName: 'spec_v2.txt', sizeBytes: 5, sha256: 'sha', mimeType: 'text/plain' };
    const doc: PdmDocument = {
      id: 'doc-1', number: 'DOC-1001', title: '조립 도면', ownerId: 'u-pm', revision: latest, latestRevisionId: 'rev-a2', file, checkout: null,
    };
    const guidance = '다시 시도해도 같으니 추적 ID로 담당자에게 문의하세요.';
    let damaged = false;
    const base = '/api/v1/pdm/scopes/scope-1';
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/documents`) return jsonResponse({ scopeVersion: 5, items: [doc] });
      if (req.pathname === `${base}/documents/doc-1`) return jsonResponse({ scopeVersion: 5, item: doc });
      if (req.pathname === `${base}/documents/doc-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [{ revision: latest, file }] });
      }
      if (req.pathname === `${base}/documents/doc-1/revisions/rev-a2/content`) {
        return damaged ? apiErrorResponse(500, 'INTERNAL_ERROR', guidance) : new Response(new Blob(['hello']), { status: 200 });
      }
      return undefined;
    });
    Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:test-url'), configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    removeBlobUrlMocksAfterTest();

    renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'pm' });
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('pdm-doc-download-rev-a2'));
    expect(await screen.findByTestId('pdm-doc-download-status')).toHaveTextContent('A.2 최신 버전 다운로드를 시작했습니다: spec_v2.txt');

    damaged = true;
    await user.click(screen.getByTestId('pdm-doc-download-rev-a2'));
    const banner = await screen.findByTestId('api-error-banner');
    expect(banner).toHaveTextContent(guidance);
    expect(banner).toHaveTextContent('trace-pdm-test');
    expect(screen.queryByTestId('pdm-doc-download-status')).not.toBeInTheDocument();
  });

  it('uses user-friendly copy, shows revision label instead of UUID for checkout base, and renders save error only once', async () => {
    const revUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const revA1 = makeRevision({ revisionId: revUuid, revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
    const doc: PdmDocument = {
      id: 'doc-1',
      number: 'DOC-1001',
      title: '조립 도면',
      ownerId: 'u-pm',
      revision: revA1,
      latestRevisionId: revUuid,
      file: null,
      checkout: null,
    };
    let current = doc;
    const base = '/api/v1/pdm/scopes/scope-1';
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/documents`) return jsonResponse({ scopeVersion: 5, items: [current] });
      if (req.pathname === `${base}/documents/doc-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, item: current });
      }
      if (req.pathname === `${base}/documents/doc-1` && req.method === 'PUT') {
        return apiErrorResponse(409, 'INVALID_TRANSITION', '문서 제목을 저장할 수 없습니다.');
      }
      if (req.pathname === `${base}/documents/doc-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [{ revision: revA1, file: null }] });
      }
      if (req.pathname === `${base}/documents/doc-1/checkout` && req.method === 'POST') {
        current = {
          ...current,
          checkout: { userId: 'u-pm', checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revUuid },
        };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: current });
      }
      return undefined;
    });

    renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'pm' });
    const user = userEvent.setup();
    const detail = await screen.findByTestId('pdm-doc-detail');
    await screen.findByTestId('pdm-doc-edit-form');

    // 내부 용어(409 CHECKOUT_CONFLICT, storageKey)가 안내 문구에 노출되지 않는다.
    expect(detail).not.toHaveTextContent('409 CHECKOUT_CONFLICT');
    expect(detail).not.toHaveTextContent('storageKey');

    // 문서 저장 오류는 초안 알림 1곳에만 표시되고 닫으면 남지 않는다.
    const titleInput = screen.getByTestId('pdm-doc-edit-title');
    await user.type(titleInput, ' 수정');
    await user.click(screen.getByTestId('pdm-doc-save-btn'));
    await waitFor(() => expect(screen.getAllByTestId('api-error-banner')).toHaveLength(1));
    const form = screen.getByTestId('pdm-doc-edit-form');
    expect(within(form).getByTestId('api-error-banner')).toHaveTextContent('문서 제목을 저장할 수 없습니다.');
    await user.click(within(form).getByRole('button', { name: '오류 닫기' }));
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();

    // 체크아웃 기준 개정은 내부 UUID 대신 개정 라벨(A.1)로 표시한다.
    await user.click(screen.getByTestId('pdm-doc-checkout-btn'));
    const checkoutInfo = await screen.findByTestId('pdm-doc-checkout-info');
    expect(checkoutInfo).toHaveTextContent('기준 개정 A.1');
    expect(checkoutInfo).not.toHaveTextContent(revUuid);
  });
});
