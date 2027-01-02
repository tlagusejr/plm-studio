import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import {
  bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makePart, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** 소유자 변경을 보내고 다른 대상으로 옮긴 뒤 저장됐다. 지금 화면은 오른 범위 버전으로 새로 읽어야 다음 저장이 거절되지 않는다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
const parts = [1, 2].map((n) => makePart({
  id: `part-${n}`, number: `P-100${n}`, name: `품목 ${n}`, revision: makeRevision({ revisionId: `rev-${n}` }),
}));
const boms = [1, 2].map((n) => makeBomDetail({
  id: `bom-${n}`, rootPartId: `part-${n}`, rootPartNumber: `P-100${n}`, rootPartName: `품목 ${n}`, rootPartRevisionId: `rev-${n}`,
  revision: makeRevision({ revisionId: `b-${n}` }),
}));

it.each([
  { kind: '품목', Page: PdmPartsPage, entry: '/pdm/parts?scope=scope-1&part=part-1', ready: 'pdm-part-edit-form', row: 'pdm-part-row-part-2', list: '/parts', next: '/parts/part-2' },
  { kind: 'BOM', Page: PdmBomPage, entry: '/pdm/bom?scope=scope-1&bom=bom-1', ready: 'bom-row-/k1', row: 'pdm-bom-row-bom-2', list: '/boms', next: '/boms/bom-2' },
])('$kind 소유자 변경이 늦게 저장되면 지금 보는 다른 대상과 목록을 한 번 새로 읽는다', async ({ Page, entry, ready, row, list, next }) => {
  let version = 5;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reads: string[] = [];
  let writes = 0;
  installMockFetch(async (req) => {
    const path = req.pathname.replace(BASE, '');
    const reply = (body: object) => jsonResponse({ scopeVersion: version, ...body });
    if (req.method !== 'GET') {
      writes += 1;
      await gate;
      version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: { ownerId: 'u-engineer' } });
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    reads.push(path);
    if (path === '/members') return reply({ items: [{ userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' }] });
    if (path === '/parts') return reply({ items: parts });
    if (path === '/boms') return reply({ items: boms });
    const [, kind, id, side] = path.split('/');
    const part = parts.find((item) => item.id === id);
    if (kind === 'parts' && part) return side ? reply({ items: [part.revision] }) : reply({ item: part });
    const bom = boms.find((item) => item.id === id);
    if (!bom) return undefined;
    if (side === 'tree') return reply({ item: bomTreeOf(bom) });
    return side ? reply({ items: [bom.revision] }) : reply({ item: bom });
  });
  renderWithProviders(<Page />, { entries: [entry] });
  const user = userEvent.setup();
  await screen.findByTestId(ready);
  await user.click(await screen.findByTestId('pdm-owner-change-btn'));
  const select = await screen.findByTestId('pdm-owner-change-select');
  await within(select).findByRole('option', { name: /김설계/ });
  await user.selectOptions(select, 'u-engineer');
  await user.click(screen.getByTestId('pdm-owner-change-submit'));
  await waitFor(() => expect(writes).toBe(1));
  await user.click(screen.getByTestId(row));
  await waitFor(() => expect(reads).toContain(next));
  await screen.findByTestId(ready);
  await quiet();

  const before = reads.length;
  await act(async () => release());
  await waitFor(() => expect(reads.slice(before)).toContain(next));
  await quiet();
  const after = reads.slice(before);
  expect(after.filter((path) => path === next)).toHaveLength(1);
  expect(after.filter((path) => path === list)).toHaveLength(1);
  expect(writes).toBe(1);
});
