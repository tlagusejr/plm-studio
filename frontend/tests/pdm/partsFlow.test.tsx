import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import type { Part, WhereUsedPath } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const SCOPE = makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' });

describe('Parts screen flows', () => {
  it('creates a part, saves draft with If-Match, creates new iteration and shows where-used paths', async () => {
    let scopeVersion = 5;
    let parts: Part[] = [];
    let detail = makePart({
      id: 'part-new',
      number: 'P-2001',
      name: '새 품목',
      description: null,
      ownerId: 'u-pm',
      revision: makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A.1' }),
      latestRevisionId: 'rev-a1',
    });
    let revisions = [detail.revision];
    const requests: Array<{ method: string; path: string; ifMatch: string | null; body: any }> = [];
    const whereUsed: WhereUsedPath[] = [
      {
        steps: [
          {
            bomId: 'bom-1',
            bomRevisionId: 'brev-1',
            usage: 'EBOM',
            revisionLabel: 'A.1',
            iteration: 1,
            state: 'IN_WORK',
            rootPartId: 'part-root',
            rootPartNumber: 'P-ROOT',
            rootPartRevisionId: 'rev-root-a1',
            lineKey: 'k1',
            quantity: '2',
          },
        ],
      },
    ];

    const handle = (req: MockRequest): Response | undefined => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: parts });
      }
      if (req.pathname === `${base}/parts` && req.method === 'POST') {
        requests.push({ method: 'POST', path: req.path, ifMatch: req.headers.get('If-Match'), body: req.body });
        scopeVersion += 1;
        detail = {
          ...detail,
          number: req.body.number,
          name: req.body.name,
          description: req.body.description,
          unit: req.body.unit,
        };
        parts = [detail];
        revisions = [detail.revision];
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail }, 201);
      }
      if (req.pathname === `${base}/parts/part-new` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, item: detail });
      }
      if (req.pathname === `${base}/parts/part-new` && req.method === 'PUT') {
        requests.push({ method: 'PUT', path: req.path, ifMatch: req.headers.get('If-Match'), body: req.body });
        scopeVersion += 1;
        detail = { ...detail, name: req.body.name, description: req.body.description, unit: req.body.unit };
        parts = [detail];
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail });
      }
      if (req.pathname === `${base}/parts/part-new/revisions` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: revisions });
      }
      if (req.pathname === `${base}/parts/part-new/revisions` && req.method === 'POST') {
        requests.push({ method: 'POST', path: req.path, ifMatch: req.headers.get('If-Match'), body: req.body });
        scopeVersion += 1;
        const revA2 = makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A.2', iteration: 2, sequenceNo: 2 });
        detail = { ...detail, revision: revA2, latestRevisionId: revA2.revisionId };
        revisions = [revA2, ...revisions];
        parts = [detail];
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: detail }, 201);
      }
      if (req.pathname === `${base}/parts/part-new/where-used`) {
        return jsonResponse({ scopeVersion, items: whereUsed });
      }
      return undefined;
    };
    installMockFetch(handle);

    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });

    const user = userEvent.setup();
    await screen.findByText('등록된 품목이 없습니다.');
    await user.click(screen.getByTestId('pdm-open-create-part-btn'));
    const modal = await screen.findByTestId('pdm-create-part-modal');
    await user.type(within(modal).getByTestId('pdm-part-number-input'), 'P-2001');
    await user.type(within(modal).getByTestId('pdm-part-name-input'), '새 품목');
    const unitInput = within(modal).getByTestId('pdm-part-unit-input');
    await user.clear(unitInput);
    await user.type(unitInput, 'EA');
    await user.click(within(modal).getByTestId('pdm-create-part-submit'));

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      method: 'POST',
      ifMatch: '"5"',
      body: { number: 'P-2001', name: '새 품목', description: null, unit: 'EA' },
    });

    const editForm = await screen.findByTestId('pdm-part-edit-form');
    const nameInput = within(editForm).getByTestId('pdm-part-edit-name');
    await user.clear(nameInput);
    await user.type(nameInput, '수정된 품목');
    await user.click(screen.getByTestId('pdm-part-save-btn'));
    await waitFor(() => expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1));
    expect(requests.find((r) => r.method === 'PUT')).toMatchObject({
      ifMatch: '"6"',
      body: { name: '수정된 품목', description: null, unit: 'EA' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('수정된 품목');
    });

    await user.click(screen.getByTestId('pdm-part-where-used-btn'));
    const path = await screen.findByTestId('pdm-where-used-path-0');
    expect(path).toHaveTextContent('P-ROOT');
    expect(path).toHaveTextContent('A.1.1');
    expect(within(path).getByTestId('pdm-where-used-link-0-0')).toHaveAttribute(
      'href',
      '/pdm/bom?scope=scope-1&bom=bom-1&bomRev=brev-1',
    );

    await user.click(screen.getByTestId('pdm-part-new-iteration-btn'));
    const revModal = await screen.findByTestId('pdm-part-revision-modal');
    await user.type(within(revModal).getByTestId('pdm-part-revision-note'), '치수 보정');
    await user.click(within(revModal).getByTestId('pdm-part-revision-confirm'));
    await waitFor(() => expect(requests.some((r) => r.path.endsWith('/revisions') && r.method === 'POST')).toBe(true));
    expect(requests.find((r) => r.path.endsWith('/revisions') && r.method === 'POST')).toMatchObject({
      ifMatch: '"7"',
      body: { change: 'NEW_ITERATION', note: '치수 보정' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('pdm-part-revisions-list')).toHaveTextContent('A.2');
    });
  });

  it('shows an error when a draft save is rejected with a non-stale server error and keeps the draft', async () => {
    const scope = makeScope({ id: 'scope-1', myRole: 'MANAGER', ownerId: 'u-pm' });
    const part = makePart({ id: 'part-1', ownerId: 'u-pm', name: '원래 이름' });
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [scope] });
      if (req.pathname === `${base}/parts` && req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [part] });
      if (req.pathname === `${base}/parts/part-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 5, item: part });
      }
      if (req.pathname === `${base}/parts/part-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [part.revision] });
      }
      if (req.pathname === `${base}/parts/part-1` && req.method === 'PUT') {
        return apiErrorResponse(400, 'INVALID_INPUT', '입력 형식이 올바르지 않습니다.', [
          { code: 'INVALID_FORMAT', field: 'name', message: '이름 형식 오류' },
        ]);
      }
      return undefined;
    });

    renderWithProviders(<PdmPartsPage />, {
      entries: ['/pdm/parts?scope=scope-1&part=part-1'],
      login: 'pm',
    });
    const user = userEvent.setup();
    const input = await screen.findByTestId('pdm-part-edit-name');
    await user.clear(input);
    await user.type(input, '바뀐 이름');
    await user.click(screen.getByTestId('pdm-part-save-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('api-error-banner')).toHaveTextContent('INVALID_INPUT');
    });
    expect(screen.getByTestId('api-error-banner')).toHaveTextContent('이름 형식 오류');
    expect(screen.getByTestId('pdm-part-edit-name')).toHaveValue('바뀐 이름');
    expect(screen.getByTestId('pdm-part-dirty-indicator')).toBeInTheDocument();
  });
});
