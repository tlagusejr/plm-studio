import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmEcnPage } from '../../src/features/pdm/change/PdmEcnPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import type { Eco, EcoItem, Ecn } from '../../src/api/types';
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
const MEMBERS = [
  { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' as const },
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' as const },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' as const },
  { userId: 'u-director', displayName: '정임원', role: 'APPROVER' as const },
];

describe('ECO / ECN flows', () => {
  it('creates an ECO with a fixed item target, saves draft, blocks with RELEASE_BLOCKED, then submits to common approval', async () => {
    const partRevision = makeRevision({ revisionId: 'rev-p1-a1', revisionLabel: 'A.1', iteration: 1, sequenceNo: 1, state: 'IN_WORK' });
    const part = makePart({
      id: 'part-1',
      number: 'P-1001',
      name: '플레이트',
      ownerId: 'u-pm',
      revision: partRevision,
      latestRevisionId: partRevision.revisionId,
    });
    let scopeVersion = 5;
    let eco: Eco | null = null;
    let submitAttempts = 0;
    const createCalls: Array<{ ifMatch: string | null; body: any }> = [];
    const putCalls: Array<{ ifMatch: string | null; body: any }> = [];
    const submitCalls: Array<{ ifMatch: string | null; body: any }> = [];

    const ecoItemView = (): EcoItem => ({
      entityType: 'PART',
      entityId: 'part-1',
      number: 'P-1001',
      name: '플레이트',
      from: null,
      to: { revisionId: 'rev-p1-a1', revisionLabel: 'A.1', iteration: 1, state: 'IN_WORK' },
    });

    const handle = (req: MockRequest): Response | undefined => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/members` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: MEMBERS });
      }
      if (req.pathname === `${base}/parts` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: [part] });
      }
      if (req.pathname === `${base}/parts/part-1/revisions`) {
        return jsonResponse({ scopeVersion, items: [partRevision] });
      }
      if (req.pathname === `${base}/ecos` && req.method === 'GET') {
        return jsonResponse({ scopeVersion, items: eco ? [eco] : [] });
      }
      if (req.pathname === `${base}/ecos` && req.method === 'POST') {
        createCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        scopeVersion += 1;
        eco = {
          id: 'eco-1',
          number: req.body.number,
          title: req.body.title,
          reason: req.body.reason,
          ownerId: 'u-pm',
          status: 'DRAFT',
          items: [],
          lastApprovalId: null,
          ecnId: null,
        };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: eco }, 201);
      }
      if (req.pathname === `${base}/ecos/eco-1` && req.method === 'GET') {
        return eco ? jsonResponse({ scopeVersion, item: eco }) : apiErrorResponse(404, 'NOT_FOUND');
      }
      if (req.pathname === `${base}/ecos/eco-1` && req.method === 'PUT') {
        putCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        scopeVersion += 1;
        eco = {
          ...eco!,
          title: req.body.title,
          reason: req.body.reason,
          items: req.body.items.map(() => ecoItemView()),
        };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: eco });
      }
      if (req.pathname === `${base}/ecos/eco-1/submit` && req.method === 'POST') {
        submitCalls.push({ ifMatch: req.headers.get('If-Match'), body: req.body });
        submitAttempts += 1;
        if (submitAttempts === 1) {
          return apiErrorResponse(409, 'RELEASE_BLOCKED', '릴리스 조건을 만족하지 않습니다.', [
            { code: 'COMPONENT_NOT_RELEASED', message: '하위 참조가 발행되지 않았습니다.' },
          ]);
        }
        scopeVersion += 1;
        eco = { ...eco!, status: 'IN_REVIEW', lastApprovalId: 'appr-1' };
        return jsonResponse({ scopeId: 'scope-1', scopeVersion, result: eco });
      }
      return undefined;
    };
    installMockFetch(handle);

    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1'], login: 'pm' });

    const user = userEvent.setup();
    await screen.findByText(/등록된 ECO가 없습니다/);
    await user.click(screen.getByTestId('pdm-open-create-eco-btn'));
    const createModal = await screen.findByTestId('pdm-create-eco-modal');
    await user.type(within(createModal).getByTestId('pdm-eco-number-input'), 'ECO-1001');
    await user.type(within(createModal).getByTestId('pdm-eco-title-input'), '플레이트 변경');
    await user.type(within(createModal).getByTestId('pdm-eco-reason-input'), '두께 보강');
    await user.click(within(createModal).getByTestId('pdm-create-eco-submit'));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]).toEqual({
      ifMatch: '"5"',
      body: { number: 'ECO-1001', title: '플레이트 변경', reason: '두께 보강' },
    });
    const editForm = await screen.findByTestId('pdm-eco-edit-form');

    // Add fixed PART target
    const picker = within(editForm).getByTestId('pdm-eco-item-picker');
    const entitySelect = within(picker).getByTestId('pdm-eco-item-entity') as HTMLSelectElement;
    await waitFor(() => expect(within(entitySelect).getByRole('option', { name: /P-1001/ })).toBeInTheDocument());
    await user.selectOptions(entitySelect, 'part-1');
    await waitFor(() => {
      expect((within(picker).getByTestId('pdm-eco-item-to') as HTMLSelectElement).value).toBe('rev-p1-a1');
    });
    await user.click(within(picker).getByTestId('pdm-eco-item-add-btn'));
    expect(within(editForm).getByTestId('pdm-eco-item-list')).toHaveTextContent('PART');
    expect(within(editForm).getByTestId('pdm-eco-item-list')).toHaveTextContent('rev-p1-a1');

    await user.click(screen.getByTestId('pdm-eco-save-btn'));
    await waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0].ifMatch).toBe('"6"');
    expect(putCalls[0].body).toEqual({
      title: '플레이트 변경',
      reason: '두께 보강',
      items: [{ entityType: 'PART', entityId: 'part-1', fromRevisionId: null, toRevisionId: 'rev-p1-a1' }],
    });
    await waitFor(() => {
      expect(screen.getByTestId('pdm-eco-submit-btn')).not.toBeDisabled();
    });

    // Submit: first 409 RELEASE_BLOCKED, then success
    await user.click(screen.getByTestId('pdm-eco-submit-btn'));
    const submitModal = await screen.findByTestId('pdm-eco-submit-modal');
    await waitFor(() => {
      expect(within(submitModal).getByTestId('pdm-eco-approver-u-qa')).toBeInTheDocument();
    });
    expect(within(submitModal).queryByTestId('pdm-eco-approver-u-engineer')).not.toBeInTheDocument();
    await user.click(within(submitModal).getByTestId('pdm-eco-approver-u-qa'));
    await user.click(within(submitModal).getByTestId('pdm-eco-submit-confirm'));
    await waitFor(() => {
      expect(within(submitModal).getByTestId('api-error-banner')).toHaveTextContent('RELEASE_BLOCKED');
    });
    expect(within(submitModal).getByTestId('api-error-banner')).toHaveTextContent('COMPONENT_NOT_RELEASED');
    expect(submitModal).toBeInTheDocument();

    await user.click(within(submitModal).getByTestId('pdm-eco-submit-confirm'));
    await waitFor(() => expect(submitCalls).toHaveLength(2));
    expect(submitCalls[1].ifMatch).toBe('"7"');
    expect(submitCalls[1].body).toEqual({ approverIds: ['u-qa'] });
    await waitFor(() => {
      expect(screen.queryByTestId('pdm-eco-submit-modal')).not.toBeInTheDocument();
      expect(screen.getByTestId('pdm-eco-readonly-reason')).toHaveTextContent('결재 중인 ECO는 편집할 수 없습니다');
    });
    expect(screen.getByTestId('pdm-eco-approval-link')).toHaveAttribute(
      'href',
      '/approvals?box=sent&id=appr-1',
    );
  });

  it('uses the most recently released revision as the from revision', async () => {
    const revisions = [
      makeRevision({ revisionId: 'rev-c1', revisionLabel: 'C', sequenceNo: 4 }),
      makeRevision({ revisionId: 'rev-b2', revisionLabel: 'B', iteration: 2, sequenceNo: 3, state: 'RELEASED' }),
      makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B', sequenceNo: 2 }),
      makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', sequenceNo: 1, state: 'RELEASED' }),
    ];
    const part = makePart({ id: 'part-1', number: 'P-1001', ownerId: 'u-pm', revision: revisions[0], latestRevisionId: 'rev-c1' });
    const eco: Eco = {
      id: 'eco-1', number: 'ECO-1', title: '변경', reason: '사유', ownerId: 'u-pm',
      status: 'DRAFT', items: [], lastApprovalId: null, ecnId: null,
    };
    const puts: any[] = [];
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/members`) return jsonResponse({ scopeVersion: 5, items: MEMBERS });
      if (req.pathname === `${base}/parts`) return jsonResponse({ scopeVersion: 5, items: [part] });
      if (req.pathname === `${base}/parts/part-1/revisions`) return jsonResponse({ scopeVersion: 5, items: revisions });
      if (req.pathname === `${base}/ecos`) return jsonResponse({ scopeVersion: 5, items: [eco] });
      if (req.pathname === `${base}/ecos/eco-1` && req.method === 'GET') return jsonResponse({ scopeVersion: 5, item: eco });
      if (req.pathname === `${base}/ecos/eco-1` && req.method === 'PUT') {
        puts.push(req.body.items);
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: eco });
      }
      return undefined;
    });
    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'pm' });

    const user = userEvent.setup();
    const picker = await screen.findByTestId('pdm-eco-item-picker');
    const entitySelect = within(picker).getByTestId('pdm-eco-item-entity');
    await waitFor(() => expect(within(entitySelect).getByRole('option', { name: /P-1001/ })).toBeInTheDocument());
    await user.selectOptions(entitySelect, 'part-1');
    const from = within(picker).getByTestId('pdm-eco-item-from') as HTMLSelectElement;
    await waitFor(() => expect(from.value).toBe('rev-b2'));
    expect(within(from).getAllByRole('option')).toHaveLength(1);
    await waitFor(() => expect((within(picker).getByTestId('pdm-eco-item-to') as HTMLSelectElement).value).toBe('rev-c1'));
    await user.click(within(picker).getByTestId('pdm-eco-item-add-btn'));
    await user.click(screen.getByTestId('pdm-eco-save-btn'));

    await waitFor(() => expect(puts).toEqual([
      [{ entityType: 'PART', entityId: 'part-1', fromRevisionId: 'rev-b2', toRevisionId: 'rev-c1' }],
    ]));
  });

  it('shows ECN detail read-only with ECO link', async () => {
    const item: EcoItem = {
      entityType: 'PART',
      entityId: 'part-1',
      number: 'P-1001',
      name: '플레이트',
      from: { revisionId: 'rev-p1-a1', revisionLabel: 'A.1', iteration: 1, state: 'IN_WORK' },
      to: { revisionId: 'rev-p1-a2', revisionLabel: 'A.2', iteration: 2, state: 'RELEASED' },
    };
    const ecn: Ecn = {
      id: 'ecn-1',
      number: 'ECN-ECO-1001',
      ecoId: 'eco-1',
      ecoNumber: 'ECO-1001',
      title: '플레이트 변경',
      issuedBy: 'u-qa',
      issuedAt: '2026-12-23T03:00:00Z',
      items: [item],
    };
    let empty = false;
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/ecns` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 8, items: empty ? [] : [ecn] });
      }
      if (req.pathname === `${base}/ecns/ecn-1` && req.method === 'GET') {
        return jsonResponse({ scopeVersion: 8, item: ecn });
      }
      return undefined;
    });

    renderWithProviders(<PdmEcnPage />, {
      entries: ['/pdm/ecn?scope=scope-1&ecn=ecn-1'],
      login: 'pm',
    });

    await screen.findAllByText('ECN-ECO-1001');
    const detail = screen.getByTestId('pdm-ecn-detail');
    expect(detail).toHaveTextContent('P-1001');
    expect(detail).toHaveTextContent('발행됨 · 변경 불가');
    expect(screen.getByTestId('pdm-ecn-eco-link')).toHaveAttribute('href', '/pdm/eco?scope=scope-1&eco=eco-1');
    expect(screen.getByTestId('pdm-ecn-items')).toHaveTextContent('A.1 · 작성 중');
    expect(screen.getByTestId('pdm-ecn-items')).toHaveTextContent('A.2 · 발행됨');
  });

  it('shows an empty ECN state when no release has been issued', async () => {
    installMockFetch((req) => {
      const base = '/api/v1/pdm/scopes/scope-1';
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [SCOPE] });
      if (req.pathname === `${base}/ecns`) return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });
    renderWithProviders(<PdmEcnPage />, { entries: ['/pdm/ecn?scope=scope-1'], login: 'pm' });
    expect(await screen.findByText('발행된 ECN이 없습니다.')).toBeInTheDocument();
  });
});
