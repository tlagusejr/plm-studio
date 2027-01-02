import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision, makeScope,
  renderWithProviders,
} from './testUtils';

/** A revision comparison is only shown for the two selected revisions at the version it was calculated for. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const BOM = `${BASE}/boms/bom-1`;
const revisions = [3, 2, 1].map((n) => makeRevision({
  revisionId: `r${n}`, revisionLabel: `A.${n}`, iteration: n, sequenceNo: n, state: 'IN_WORK',
}));

async function open() {
  const state = {
    version: 5, fail: false, hold: null as Promise<void> | null,
    detail: makeBomDetail({ revision: revisions[0], lines: [makeLine({ quantity: '2' })] }),
  };
  const compared: string[] = [];
  installMockFetch(async (req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/boms`) return reply({ items: [state.detail] });
    if (req.pathname === BOM && req.method === 'PUT') {
      const body = req.body as { lines: Array<{ quantity: string }> };
      state.version += 1;
      state.detail = { ...state.detail, lines: [makeLine({ quantity: body.lines[0].quantity })] };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.detail });
    }
    if (req.pathname === BOM) return reply({ item: state.detail });
    if (req.pathname === `${BOM}/tree`) return reply({ item: bomTreeOf(state.detail) });
    if (req.pathname === `${BOM}/revisions`) return reply({ items: revisions });
    if (req.pathname === `${BOM}/diff`) {
      const [from, to] = [req.params.get('fromRevisionId')!, req.params.get('toRevisionId')!];
      compared.push(`${from}-${to}`);
      const response = state.fail ? apiErrorResponse(500, 'INTERNAL_ERROR', '비교 실패') : reply({ item: {
        bomId: 'bom-1', fromRevisionId: from, toRevisionId: to,
        entries: [{ lineKey: `${from}-${to}`, kinds: ['QUANTITY_CHANGED'], before: makeLine({ quantity: '1' }), after: state.detail.lines[0] }],
      } });
      await state.hold;
      return response;
    }
    if (req.pathname === `${BASE}/parts/part-root`) return reply({ item: makePart({ id: 'part-root' }) });
    return undefined;
  });
  const user = userEvent.setup();
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
  const choose = (side: 'from' | 'to', value: string) => user.selectOptions(screen.getByTestId(`pdm-bom-diff-${side}`), value);
  const compare = () => user.click(screen.getByTestId('pdm-bom-diff-btn'));
  await screen.findByTestId('pdm-bom-diff-btn');
  await choose('from', 'r1');
  await choose('to', 'r2');
  return { state, compared, user, choose, compare };
}
const entry = (pair: string) => screen.queryByTestId(`pdm-bom-diff-entry-${pair}-0`);
const shown = (pair: string) => screen.findByTestId(`pdm-bom-diff-entry-${pair}-0`);

it.each(['from', 'to'] as const)('hides the old differences once the %s revision changes', async (side) => {
  const { compared, choose, compare } = await open();
  await compare();
  await shown('r1-r2');
  await choose(side, 'r3');
  expect(entry('r1-r2')).toBeNull();
  expect(compared).toEqual(['r1-r2']);
  await compare();
  await shown(side === 'to' ? 'r1-r3' : 'r3-r2');
  expect(entry('r1-r2')).toBeNull();
});

it('ignores a comparison that finishes after the selection changed', async () => {
  const { state, compared, choose, compare } = await open();
  let release!: () => void;
  state.hold = new Promise<void>((resolve) => { release = resolve; });
  await compare();
  await waitFor(() => expect(compared).toEqual(['r1-r2']));
  await choose('to', 'r3');
  expect(screen.queryByText('개정 차이를 계산하는 중입니다...')).toBeNull();
  state.hold = null;
  await act(async () => release());
  expect(entry('r1-r2')).toBeNull();
  await choose('to', 'r2');
  expect(entry('r1-r2')).toBeNull();
});

it('drops the result after an edit to a compared revision is saved', async () => {
  const { compared, user, choose, compare } = await open();
  await choose('to', 'r3');
  await compare();
  expect(await shown('r1-r3')).toHaveTextContent('2 EA');
  await user.click(screen.getByTestId('bom-row-/k1'));
  await user.clear(screen.getByLabelText('수량'));
  await user.type(screen.getByLabelText('수량'), '7');
  expect(entry('r1-r3')).toHaveTextContent('2 EA');
  await user.click(screen.getByTestId('bom-save-btn'));
  await waitFor(() => expect(entry('r1-r3')).toBeNull());
  expect(screen.getByTestId('pdm-bom-diff-to')).toHaveValue('r3');
  await compare();
  expect(await shown('r1-r3')).toHaveTextContent('7 EA');
  expect(compared).toEqual(['r1-r3', 'r1-r3']);
});

it('does not leave the earlier result under a failed comparison and keeps a repeat of the same pair', async () => {
  const { state, compared, compare } = await open();
  await compare();
  await shown('r1-r2');
  await compare();
  await waitFor(() => expect(compared).toHaveLength(2));
  expect(await shown('r1-r2')).toBeInTheDocument();
  state.fail = true;
  await compare();
  await screen.findByText('비교 실패');
  expect(entry('r1-r2')).toBeNull();
  state.fail = false;
  await compare();
  await shown('r1-r2');
});
