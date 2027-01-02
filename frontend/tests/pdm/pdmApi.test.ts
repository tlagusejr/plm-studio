import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/api/client';
import { pdmApi } from '../../src/api/pdm';
import { installMockFetch, jsonResponse, type MockRequest } from './testUtils';

const ctx = { demoUser: 'pm' };

describe('PDM API adapter contract', () => {
  it('maps all 42 operations to their HTTP paths, verbs, If-Match and multipart bodies', async () => {
    const calls: MockRequest[] = [];
    installMockFetch((req) => {
      calls.push(req);
      if (req.pathname.endsWith('/content')) {
        return new Response(new Blob(['data']), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="spec.txt"',
          },
        });
      }
      return jsonResponse({ scopeVersion: 3, items: [], item: {}, result: {}, id: 'x' });
    });

    const run = async (invoke: () => Promise<unknown>, expected: { method: string; path: string; ifMatch?: string | null }) => {
      const before = calls.length;
      await invoke();
      expect(calls).toHaveLength(before + 1);
      const call = calls[calls.length - 1];
      expect(call.method).toBe(expected.method);
      expect(call.pathname + (call.params.toString() ? `?${call.params.toString()}` : '')).toBe(expected.path);
      expect(call.headers.get('X-Demo-User')).toBe('pm');
      if (expected.ifMatch !== undefined) {
        expect(call.headers.get('If-Match')).toBe(expected.ifMatch);
      }
    };

    const base = '/api/v1/pdm/scopes/s1';
    await run(() => pdmApi.listScopes(ctx), { method: 'GET', path: '/api/v1/pdm/scopes' });
    await run(() => pdmApi.createScope({ code: 'PDM-2', name: '둘' }, ctx), {
      method: 'POST',
      path: '/api/v1/pdm/scopes',
      ifMatch: null,
    });
    await run(() => pdmApi.getScope('s1', ctx), { method: 'GET', path: base });
    await run(() => pdmApi.listScopeMembers('s1', ctx), { method: 'GET', path: `${base}/members` });
    await run(() => pdmApi.putScopeMember('s1', 'u1', { role: 'EDITOR' }, 3, ctx), {
      method: 'PUT',
      path: `${base}/members/u1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.deleteScopeMember('s1', 'u1', 3, ctx), {
      method: 'DELETE',
      path: `${base}/members/u1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.putOwner('s1', 'PART', 'p1', { ownerId: 'u2' }, 3, ctx), {
      method: 'PUT',
      path: `${base}/owners/PART/p1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.listScopeAudit('s1', ctx), { method: 'GET', path: `${base}/audit` });

    await run(() => pdmApi.listParts('s1', 'P-1', ctx), { method: 'GET', path: `${base}/parts?q=P-1` });
    await run(() => pdmApi.createPart('s1', { number: 'P-1', name: '품목', unit: 'EA' }, 3, ctx), {
      method: 'POST',
      path: `${base}/parts`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.getPart('s1', 'p1', 'r1', ctx), { method: 'GET', path: `${base}/parts/p1?revisionId=r1` });
    await run(() => pdmApi.putPart('s1', 'p1', { name: '품목', unit: 'EA' }, 3, ctx), {
      method: 'PUT',
      path: `${base}/parts/p1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.listPartRevisions('s1', 'p1', ctx), { method: 'GET', path: `${base}/parts/p1/revisions` });
    await run(() => pdmApi.createPartRevision('s1', 'p1', { change: 'NEW_ITERATION' }, 3, ctx), {
      method: 'POST',
      path: `${base}/parts/p1/revisions`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.listWhereUsed('s1', 'p1', 'r1', ctx), {
      method: 'GET',
      path: `${base}/parts/p1/where-used?revisionId=r1`,
    });

    await run(() => pdmApi.listBoms('s1', 'p1', ctx), { method: 'GET', path: `${base}/boms?partId=p1` });
    await run(() => pdmApi.listBomsPage('s1', 'MBOM', 'P-1', 2, ctx), { method: 'GET', path: `${base}/boms?usage=MBOM&q=P-1&page=2&size=50` });
    await run(() => pdmApi.createBom('s1', { rootPartId: 'p1', rootPartRevisionId: 'r1' }, 3, ctx), {
      method: 'POST',
      path: `${base}/boms`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.getBom('s1', 'b1', 'r1', ctx), { method: 'GET', path: `${base}/boms/b1?revisionId=r1` });
    await run(() => pdmApi.putBom('s1', 'b1', { rootPartRevisionId: 'r1', lines: [] }, 3, ctx), {
      method: 'PUT',
      path: `${base}/boms/b1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.listBomRevisions('s1', 'b1', ctx), { method: 'GET', path: `${base}/boms/b1/revisions` });
    await run(() => pdmApi.createBomRevision('s1', 'b1', { change: 'NEW_ITERATION', rootPartRevisionId: 'r1' }, 3, ctx), {
      method: 'POST',
      path: `${base}/boms/b1/revisions`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.getBomTree('s1', 'b1', 'r1', ctx), { method: 'GET', path: `${base}/boms/b1/tree?revisionId=r1` });
    await run(() => pdmApi.getBomDiff('s1', 'b1', 'r1', 'r2', ctx), {
      method: 'GET',
      path: `${base}/boms/b1/diff?fromRevisionId=r1&toRevisionId=r2`,
    });

    await run(() => pdmApi.listDocuments('s1', 'DOC', ctx), { method: 'GET', path: `${base}/documents?q=DOC` });
    await run(() => pdmApi.createDocument('s1', { number: 'DOC-1', title: '문서' }, 3, ctx), {
      method: 'POST',
      path: `${base}/documents`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.getDocument('s1', 'd1', 'r1', ctx), { method: 'GET', path: `${base}/documents/d1?revisionId=r1` });
    await run(() => pdmApi.putDocument('s1', 'd1', { title: '문서' }, 3, ctx), {
      method: 'PUT',
      path: `${base}/documents/d1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.checkoutDocument('s1', 'd1', 3, ctx), {
      method: 'POST',
      path: `${base}/documents/d1/checkout`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.cancelCheckout('s1', 'd1', 3, ctx), {
      method: 'POST',
      path: `${base}/documents/d1/cancel-checkout`,
      ifMatch: '"3"',
    });
    const upload = new File(['hello'], 'spec.txt', { type: 'text/plain' });
    await run(() => pdmApi.checkinDocument('s1', 'd1', upload, '첫 체크인', 3, ctx), {
      method: 'POST',
      path: `${base}/documents/d1/checkin`,
      ifMatch: '"3"',
    });
    const uploadCall = calls[calls.length - 1];
    expect(uploadCall.headers.get('Content-Type')).toBeNull();
    expect(uploadCall.rawBody).toBeInstanceOf(FormData);
    const form = uploadCall.rawBody as FormData;
    expect((form.get('file') as File).name).toBe('spec.txt');
    expect(form.get('note')).toBe('첫 체크인');
    await run(() => pdmApi.listDocumentVersions('s1', 'd1', ctx), {
      method: 'GET',
      path: `${base}/documents/d1/revisions`,
    });
    await run(() => pdmApi.createDocumentRevision('s1', 'd1', { change: 'NEW_REVISION' }, 3, ctx), {
      method: 'POST',
      path: `${base}/documents/d1/revisions`,
      ifMatch: '"3"',
    });
    const beforeDownload = calls.length;
    const downloaded = await pdmApi.downloadDocument('s1', 'd1', 'r1', ctx);
    expect(calls).toHaveLength(beforeDownload + 1);
    expect(calls[calls.length - 1].pathname).toBe(`${base}/documents/d1/revisions/r1/content`);
    expect(calls[calls.length - 1].headers.get('Accept')).toBe('application/octet-stream');
    expect(calls[calls.length - 1].headers.get('If-Match')).toBeNull();
    expect(downloaded.fileName).toBe('spec.txt');
    expect(downloaded.contentType).toBe('application/octet-stream');
    expect(downloaded.blob).toBeInstanceOf(Blob);

    await run(() => pdmApi.listEcos('s1', ctx), { method: 'GET', path: `${base}/ecos` });
    await run(() => pdmApi.listEcosAfter('s1', 'ECO-1', ctx), { method: 'GET', path: `${base}/ecos?after=ECO-1&size=50` });
    await run(() => pdmApi.createEco('s1', { number: 'ECO-1', title: 'ECO' }, 3, ctx), {
      method: 'POST',
      path: `${base}/ecos`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.getEco('s1', 'e1', ctx), { method: 'GET', path: `${base}/ecos/e1` });
    await run(() => pdmApi.putEco('s1', 'e1', { title: 'ECO', items: [] }, 3, ctx), {
      method: 'PUT',
      path: `${base}/ecos/e1`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.submitEco('s1', 'e1', { approverIds: ['u-qa'] }, 3, ctx), {
      method: 'POST',
      path: `${base}/ecos/e1/submit`,
      ifMatch: '"3"',
    });
    await run(() => pdmApi.listEcns('s1', ctx), { method: 'GET', path: `${base}/ecns` });
    await run(() => pdmApi.getEcn('s1', 'n1', ctx), { method: 'GET', path: `${base}/ecns/n1` });
    expect(calls).toHaveLength(42);
  });

  it('maps Error responses and download failures to ApiError with traceId and violations', async () => {
    installMockFetch((req) => {
      if (req.pathname.endsWith('/content')) {
        return jsonResponse(
          { code: 'NOT_FOUND', message: '파일이 없습니다.', traceId: 'trace-dl', violations: [] },
          404,
        );
      }
      return jsonResponse(
        {
          code: 'NOT_FOUND',
          message: '고정 개정을 찾을 수 없습니다.',
          traceId: 'trace-404',
          violations: [{ code: 'REFERENCE_NOT_FOUND', field: 'revisionId', message: '개정 없음' }],
        },
        404,
      );
    });

    try {
      await pdmApi.getPart('s1', 'p1', 'missing', ctx);
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiError = err as ApiError;
      expect(apiError.status).toBe(404);
      expect(apiError.code).toBe('NOT_FOUND');
      expect(apiError.traceId).toBe('trace-404');
      expect(apiError.violations).toEqual([
        { code: 'REFERENCE_NOT_FOUND', field: 'revisionId', message: '개정 없음' },
      ]);
    }

    try {
      await pdmApi.downloadDocument('s1', 'd1', 'r1', ctx);
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(404);
      expect((err as ApiError).traceId).toBe('trace-dl');
    }
  });
});
