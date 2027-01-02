import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makePart, makeRevision, makeScope, renderWithProviders,
} from './testUtils';

/** 새 BOM 창을 쓰는 동안 읽을 권한을 잃었다. 앞서 읽은 이름과 번호를 남기지 않되 고른 값은 지키고, 화면 전체를 닫지 않는다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const part = makePart({ id: 'part-1', number: 'P-1001', name: '하우징', revision: makeRevision({ revisionId: 'rev-1' }) });
const ebom = makeBomDetail({
  id: 'bom-2', rootPartId: 'part-2', rootPartNumber: 'P-2002', rootPartName: '커버',
  revision: makeRevision({ revisionId: 'b2-a1', state: 'RELEASED' }),
});

async function open() {
  const state = { status: 0, gate: null as Promise<void> | null };
  installMockFetch(async (req) => {
    const path = req.pathname.replace(BASE, '');
    const reply = (items: unknown[]) => jsonResponse({ scopeVersion: 5, items });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.method === 'POST') return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    const inWindow = path === '/parts' || path === '/boms/bom-2/revisions' || (path === '/boms' && !req.params.get('page'));
    if (inWindow) await state.gate;
    if (inWindow && state.status) return apiErrorResponse(state.status, 'REFUSED', `조회 실패 ${state.status}`);
    if (path === '/parts') return reply([part]);
    if (path === '/boms') return reply([ebom]);
    return path === '/boms/bom-2/revisions' ? reply([ebom.revision]) : undefined;
  });
  renderWithProviders(<PdmBomPage />, { entries: ['/pdm/bom?scope=scope-1'] });
  const user = userEvent.setup();
  await screen.findByTestId('pdm-bom-list');
  await user.click(screen.getByTestId('pdm-open-create-bom-btn'));
  const modal = within(screen.getByTestId('pdm-create-bom-modal'));
  const usage = (value: string) => user.selectOptions(modal.getByTestId('pdm-bom-create-usage'), value);
  return { state, user, modal, usage };
}

const SUBMIT = 'pdm-bom-create-submit';
type Page = Awaited<ReturnType<typeof open>>;

/** 앞서 읽은 행도, 최신이 아닐 수 있다거나 없다는 말도 남지 않았다. */
function expectHidden({ modal }: Page, row: RegExp) {
  expect(modal.queryByRole('option', { name: row })).not.toBeInTheDocument();
  expect(modal.queryByRole('option', { name: /A\.1/ })).not.toBeInTheDocument();
  expect(modal.queryByText(/최신이 아닐 수/)).not.toBeInTheDocument();
  expect(modal.queryByText(/없음/)).not.toBeInTheDocument();
  expect(modal.getByTestId(SUBMIT)).toBeDisabled();
}
const hold = ({ state }: Page) => {
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => { release = resolve; });
  return () => { state.gate = null; release(); };
};

describe('EBOM을 만들 품목', () => {
  const PART = 'pdm-bom-create-part';
  const reopen = async ({ user }: Page) => {
    await user.click(screen.getByRole('button', { name: '취소' }));
    await user.click(screen.getByTestId('pdm-open-create-bom-btn'));
    return { modal: within(screen.getByTestId('pdm-create-bom-modal')) };
  };

  it.each([401, 403])('충돌 뒤의 다시 읽기가 %i로 거절되면 오류만 보이고, 읽기에 성공할 때까지 행이 돌아오지 않는다', async (status) => {
    const page = await open();
    const { state, user, modal } = page;
    await modal.findByRole('option', { name: /P-1001/ });
    await user.selectOptions(modal.getByTestId(PART), 'part-1');
    await user.click(modal.getByTestId(SUBMIT));
    state.status = status;
    await user.click(await modal.findByTestId('stale-reload-btn'));
    await waitFor(() => expect(modal.getByRole('alert')).toHaveTextContent(`조회 실패 ${status}`));
    expect(modal.getByTestId(PART)).toHaveTextContent('품목을 불러오지 못함');
    expectHidden(page, /P-1001/);
    expect(screen.getByTestId('pdm-bom-list')).toBeInTheDocument();

    const release = hold(page);
    state.status = 503;
    Object.assign(page, await reopen(page));
    expect(page.modal.getByTestId(PART)).toHaveTextContent('품목 불러오는 중...');
    expectHidden(page, /P-1001/);
    release();
    const retry = await page.modal.findByTestId('error-retry-btn');
    expect(page.modal.getByTestId(PART)).toHaveTextContent('품목을 불러오지 못함');
    expectHidden(page, /P-1001/);
    state.status = 0;
    await user.click(retry);
    expect(await page.modal.findByRole('option', { name: /P-1001/ })).toBeInTheDocument();
  });

  it('일시적인 실패에는 앞서 읽은 행과 안내를 그대로 둔다', async () => {
    const page = await open();
    await page.modal.findByRole('option', { name: /P-1001/ });
    page.state.status = 503;
    const { modal } = await reopen(page);
    await modal.findByText(/최신이 아닐 수/);
    expect(modal.getByRole('option', { name: /P-1001/ })).toBeInTheDocument();
  });
});

describe('MBOM을 만들 원본', () => {
  const SOURCE = 'pdm-mbom-create-source';
  async function choose() {
    const page = await open();
    await page.usage('MBOM');
    await page.modal.findByRole('option', { name: /P-2002/ });
    await page.user.selectOptions(page.modal.getByTestId(SOURCE), 'bom-2');
    await page.modal.findByRole('option', { name: /A\.1/ });
    await page.usage('EBOM');
    return page;
  }

  it.each([401, 403])('다시 읽기가 %i로 거절되면 오류만 보이고, 다시 읽히면 고른 값이 돌아온다', async (status) => {
    const page = await choose();
    const { state, modal, usage } = page;
    state.status = status;
    await usage('MBOM');
    await waitFor(() => expect(modal.getAllByRole('alert')).toHaveLength(2));
    expect(modal.getAllByRole('alert')[0]).toHaveTextContent(`조회 실패 ${status}`);
    expect(modal.getByTestId(SOURCE)).toHaveTextContent('EBOM을 불러오지 못함');
    expect(modal.getByTestId('pdm-mbom-create-revision')).toHaveTextContent('개정을 불러오지 못함');
    expectHidden(page, /P-2002/);

    await usage('EBOM');
    state.status = 0;
    await usage('MBOM');
    await modal.findByRole('option', { name: /P-2002/ });
    expect(modal.getByTestId(SOURCE)).toHaveValue('bom-2');
    await waitFor(() => expect(modal.getByTestId(SUBMIT)).toBeEnabled());
  });

  it('일시적인 실패에는 앞서 읽은 행과 안내를 그대로 둔다', async () => {
    const { state, modal, usage } = await choose();
    state.status = 503;
    await usage('MBOM');
    await waitFor(() => expect(modal.getAllByText(/최신이 아닐 수/)).toHaveLength(2));
    expect(modal.getByRole('option', { name: /P-2002/ })).toBeInTheDocument();
    expect(modal.getByTestId(SOURCE)).toHaveValue('bom-2');
  });
});
