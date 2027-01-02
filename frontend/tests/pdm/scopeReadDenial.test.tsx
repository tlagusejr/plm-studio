import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders, type MockRequest,
} from './testUtils';

/** Losing the right to read a scope removes everything already read from it. Losing the right to edit does not. */

const ROOT = '/api/v1/pdm/scopes';
const part = (i: number) => makePart({ id: `item-${i}`, number: `N-${i}`, name: `이름 ${i}` });
const doc = (i: number) => ({ ...part(i), title: `이름 ${i}`, file: null, checkout: null });
const eco = (i: number) => ({
  id: `item-${i}`, number: `N-${String(i).padStart(3, '0')}`, title: `이름 ${i}`, reason: null, ownerId: 'u-pm', status: 'DRAFT',
  items: [], lastApprovalId: null, ecnId: null, ecrId: null,
});
const PAGES = [
  { kind: 'parts', Page: PdmPartsPage, make: part, row: 'pdm-part-row-', detail: 'pdm-part-detail', field: 'pdm-part-edit-name',
    save: 'pdm-part-save-btn', refresh: 'pdm-part-edit-refresh-btn', param: 'part', side: '/where-used', sideRead: 'pdm-part-where-used-btn', sideText: /이력 비고/ },
  { kind: 'documents', Page: PdmDocumentsPage, make: doc, row: 'pdm-doc-row-', detail: 'pdm-doc-detail', field: 'pdm-doc-edit-title',
    save: 'pdm-doc-save-btn', refresh: 'pdm-doc-refresh-btn', param: 'doc', side: '/revisions', sideRead: 'pdm-doc-versions-refresh', sideText: /plan\.pdf/ },
  { kind: 'ecos', Page: PdmEcoPage, make: eco, row: 'pdm-eco-row-', detail: 'pdm-eco-detail', field: 'pdm-eco-edit-title',
    save: 'pdm-eco-save-btn', refresh: 'pdm-eco-refresh-btn', param: 'eco', side: '/impact', sideRead: 'pdm-eco-impact-reload', sideText: /^변경 영향$/ },
];

describe.each(PAGES)('$kind', ({ kind, Page, make, row, detail, field, save, refresh, param, side, sideRead, sideText }) => {
  function open() {
    const state = {
      version: 5,
      /** Which reads of scope-1 fail, and how. */
      fail: null as null | { status: number; when: (path: string, req: MockRequest) => boolean },
      hold: null as null | { when: (req: MockRequest) => boolean; gate: Promise<void> },
      scopes: ['scope-1'],
      write: null as null | number,
    };
    const reads: string[] = [];
    const writes: MockRequest[] = [];
    installMockFetch(async (req) => {
      if (req.pathname === ROOT) return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id, scopeVersion: state.version })) });
      const path = req.pathname.replace(/^.*\/scopes\/[^/]+/, '');
      if (req.method !== 'GET') writes.push(req);
      else reads.push(req.pathname);
      const failed = req.method === 'GET' && state.fail && req.pathname.startsWith(`${ROOT}/scope-1/`) && state.fail.when(path, req) ? state.fail.status : null;
      if (state.hold?.when(req)) await state.hold.gate;
      if (failed) return apiErrorResponse(failed, failed === 403 ? 'FORBIDDEN' : failed === 401 ? 'UNAUTHENTICATED' : 'INTERNAL_ERROR', `거절 ${failed}`);
      const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
      if (path === `/${kind}`) {
        const all = Array.from({ length: 120 }, (_, i) => make(i));
        if (kind === 'ecos') {
          const left = all.filter((item) => item.number > (req.params.get('after') ?? ''));
          return reply({ items: left.slice(0, 50), hasNext: left.length > 50 });
        }
        const page = Number(req.params.get('page'));
        return reply({ items: all.slice(page * 50, (page + 1) * 50), page, size: 50, totalItems: 120, totalPages: 3 });
      }
      const match = new RegExp(`^/${kind}/item-(\\d+)(/.*)?$`).exec(path);
      if (!match) return undefined;
      if (req.method === 'PUT') {
        if (state.write) return apiErrorResponse(state.write, 'FORBIDDEN', '쓰기 거절');
        state.version += 1;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...make(0), name: '늦은 저장', title: '늦은 저장' } });
      }
      if (!match[2]) return reply({ item: make(Number(match[1])) });
      if (match[2] === '/impact') return reply({ item: { ecoId: 'item-0', partial: false, items: [] } });
      if (match[2] === '/revisions' && kind === 'parts') return reply({ items: [makeRevision({ note: '이력 비고' })] });
      if (match[2] === '/revisions') return reply({ items: [{ revision: makeRevision(), file: { fileName: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 3, sha256: 'a'.repeat(64) } }] });
      return reply({ items: [] });
    });
    renderWithProviders(<Page />, { entries: [`/pdm/${kind}?scope=scope-1&${param}=item-0`], login: 'pm' });
    return { state, reads, writes, user: userEvent.setup() };
  }
  const list = (path: string) => path === `/${kind}`;
  const own = (path: string) => path === `/${kind}/item-0`;
  const ready = async () => {
    await screen.findByTestId(`${row}item-0`);
    return screen.findByTestId(field);
  };
  const next = () => waitFor(() => {
    const button = screen.getByTestId('pdm-list-next');
    expect(button).not.toHaveAttribute('aria-disabled');
    return button;
  });
  const gone = async () => {
    await waitFor(() => expect(screen.queryByTestId(detail)).toBeNull());
    expect(screen.queryByTestId(field)).toBeNull();
    expect(screen.queryByTestId(save)).toBeNull();
    expect(screen.queryByTestId(`${row}item-0`)).toBeNull();
    expect(screen.queryByTestId('pdm-list-pager')).toBeNull();
    expect(screen.queryByText(sideText)).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  };

  it.each([403, 401])('clears the open work when the next page is denied with %d', async (status) => {
    const { state, writes, user } = open();
    await user.type(await ready(), ' 초안');
    expect(await screen.findByText(sideText)).toBeInTheDocument();
    const button = await next();
    state.fail = { status, when: () => true };
    await user.click(button);
    await gone();
    expect(screen.queryByDisplayValue('이름 0 초안')).toBeNull();

    // A scope list that still names the scope is not a new right to read.
    expect(screen.queryByTestId(detail)).toBeNull();
    state.fail = null;
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    expect(await ready()).toHaveValue('이름 0');
    expect(writes).toEqual([]);
  });

  it('clears the open work when its refresh is denied', async () => {
    const { state, writes, user } = open();
    await ready();
    state.fail = { status: 403, when: own };
    await user.click(screen.getByTestId(refresh));
    await gone();
    expect(writes).toEqual([]);
  });

  it('clears the open work when an associated read is denied', async () => {
    const { state, writes, user } = open();
    await ready();
    await screen.findByText(sideText);
    state.fail = { status: 403, when: (path) => path.endsWith(side) };
    const button = screen.getByTestId(sideRead);
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await gone();
    expect(writes).toEqual([]);
  });

  it('ignores reads and a write that finish after the denial', async () => {
    const { state, writes, user } = open();
    await user.type(await ready(), ' 초안');
    const button = await next();
    let release!: () => void;
    state.hold = { when: (req) => req.method === 'PUT' || own(req.pathname.replace(/^.*\/scopes\/[^/]+/, '')), gate: new Promise((resolve) => { release = resolve; }) };
    await user.click(screen.getByTestId(save));
    await waitFor(() => expect(writes).toHaveLength(1));
    await user.click(screen.getByTestId(refresh));
    state.fail = { status: 403, when: list };
    await user.click(button);
    await gone();
    await act(async () => release());
    await act(async () => { await Promise.resolve(); });
    await gone();
    expect(screen.queryByText(/늦은 저장/)).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it('does not send the old selection to another scope', async () => {
    const { state, reads, user } = open();
    await ready();
    const button = await next();
    state.fail = { status: 403, when: () => true };
    state.scopes = ['scope-2'];
    await user.click(button);
    await screen.findByTestId(`${row}item-0`);
    expect(screen.queryByTestId(field)).toBeNull();
    expect(reads.filter((path) => path.startsWith(`${ROOT}/scope-2/`))).toEqual([`${ROOT}/scope-2/${kind}`]);
  });

  it('keeps authorized work through a temporary failure', async () => {
    const { state, writes, user } = open();
    await user.type(await ready(), ' 초안');
    const button = await next();
    state.fail = { status: 500, when: () => true };
    await user.click(button);
    await screen.findByText('거절 500');
    expect(screen.getByTestId(field)).toHaveValue('이름 0 초안');
    await user.click(screen.getByTestId(refresh));
    await waitFor(() => expect(screen.getByTestId(field)).toHaveValue('이름 0 초안'));
    expect(writes).toEqual([]);
  });

  it('keeps readable work when only the write is denied', async () => {
    const { state, writes, user } = open();
    await user.type(await ready(), ' 초안');
    state.write = 403;
    await user.click(screen.getByTestId(save));
    await screen.findByText('쓰기 거절');
    expect(screen.getByTestId(detail)).toBeInTheDocument();
    expect(screen.getByTestId(field)).toHaveValue('이름 0 초안');
    expect(screen.getByTestId(`${row}item-0`)).toBeInTheDocument();
    expect(writes).toHaveLength(1);
  });
});
