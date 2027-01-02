import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { CodeItem } from '../../src/api/codes';
import { renderApp, settle } from '../lateWriteHarness';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope, type MockRequest } from './testUtils';

const code = (value: string, nameKo: string, sortOrder = 0, active = true): CodeItem => ({
  id: value, code: value, groupCode: 'UNIT_OF_MEASURE', nameKo, nameEn: 'Unit', active, sortOrder, version: 0, extraJson: null,
});
const unit = () => screen.getByTestId('pdm-part-unit-input');
const suggestions = () => screen.findByRole('combobox', { name: '추천 단위' });

async function openParts(load: (request: MockRequest) => Response | Promise<Response>) {
  const lookup = vi.fn(load);
  const writes: MockRequest[] = [];
  const scope = makeScope();
  const path = `/pdm/scopes/${scope.id}/parts`;
  let part = makePart({ unit: 'kg' });
  installMockFetch((req) => {
    if (req.apiPath === '/codes/UNIT_OF_MEASURE') return lookup(req);
    if (req.apiPath === '/pdm/scopes') return jsonResponse({ items: [scope] });
    if (req.apiPath === path && req.method === 'POST') {
      writes.push(req);
      scope.scopeVersion++;
      part = makePart({ ...req.body, id: 'new-part' });
      return jsonResponse({ scopeId: scope.id, scopeVersion: scope.scopeVersion, result: part }, 201);
    }
    if (req.pathname === `/api/v1${path}`) return jsonResponse({ scopeVersion: scope.scopeVersion, items: [part] });
    if (req.apiPath === `${path}/${part.id}`) return jsonResponse({ scopeVersion: scope.scopeVersion, item: part });
    return jsonResponse({ scopeVersion: scope.scopeVersion, items: [] });
  });
  renderApp(`/pdm/parts?scope=${scope.id}`, 'pm');
  const user = userEvent.setup();
  const openModal = async () => {
    const button = await screen.findByTestId('pdm-open-create-part-btn');
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  };
  const open = async () => {
    await openModal();
    await user.type(screen.getByTestId('pdm-part-number-input'), 'P-2');
    await user.type(screen.getByTestId('pdm-part-name-input'), '부품');
  };
  const save = async (expected: string) => {
    await user.click(screen.getByTestId('pdm-create-part-submit'));
    await waitFor(() => expect(screen.getByTestId('pdm-part-edit-unit')).toHaveValue(expected));
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({ number: 'P-2', name: '부품', description: null, unit: expected });
    expect(lookup).toHaveBeenCalledTimes(1);
  };
  await screen.findByTestId('pdm-part-row-part-1');
  expect(lookup).not.toHaveBeenCalled();
  return { user, open, openModal, save, lookup };
}

it('새 품목에서만 활성 16자 이하 코드를 서버 순서로 추천하고 선택한 코드만 저장한다', async () => {
  const { open, save, user } = await openParts(() => jsonResponse({ items: [
    code('M', '미터', -10), code('KG', '킬로그램', -5, false), code('A'.repeat(17), '제외'),
    code('A'.repeat(16), '경계', 5),
  ] }));
  await open();
  const select = await suggestions();
  expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
    expect.any(String), 'M · 미터', `${'A'.repeat(16)} · 경계`,
  ]);
  expect(unit()).toHaveValue('EA');
  await user.selectOptions(select, 'M');
  expect(unit()).toHaveValue('M');
  await save('M');
});

it.each([200, 404, 500])('추천이 비었거나 조회할 수 없을 때도 직접 입력하고 저장한다 (%i)', async (status) => {
  const { open, save } = await openParts(() => status === 200
    ? jsonResponse({ items: [] }) : apiErrorResponse(status, status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR'));
  await open();
  expect(await screen.findByText(/직접 입력하세요/)).toBeVisible();
  expect(unit()).toHaveValue('EA');
  fireEvent.change(unit(), { target: { value: '  kg  ' } });
  await save('kg');
});

it('늦게 도착한 추천은 공백과 소문자를 포함한 입력을 그대로 둔다', async () => {
  let finish!: (value: Response) => void;
  const { open, save } = await openParts(() => new Promise((resolve) => { finish = resolve; }));
  await open();
  fireEvent.change(unit(), { target: { value: ' mm ' } });
  finish(jsonResponse({ items: [code('MM', '밀리미터')] }));
  await suggestions();
  expect(unit()).toHaveValue(' mm ');
  await save('mm');
});

it.each(['창', '사용자'])('%s 전환 후 다시 조회하며 이전 응답은 버린다', async (target) => {
  let finish!: (value: Response) => void;
  const { open, openModal, user, lookup } = await openParts(() => {
    if (!finish) return new Promise<Response>((resolve) => { finish = resolve; });
    return jsonResponse({ items: [code('NEW', '새 단위')] });
  });
  await open();
  if (target === '창') {
    await user.keyboard('{Escape}');
  } else {
    fireEvent.change(screen.getByTestId('demo-user-select'), { target: { value: 'engineer' } });
    await waitFor(() => expect(screen.queryByTestId('pdm-create-part-modal')).not.toBeInTheDocument());
  }
  await openModal();
  expect(await suggestions()).toHaveTextContent('NEW');
  finish(jsonResponse({ items: [code('OLD', '이전 단위')] }));
  await settle();
  expect(await suggestions()).not.toHaveTextContent('OLD');
  expect(lookup.mock.calls.map(([req]) => req.demoUser)).toEqual(['pm', target === '창' ? 'pm' : 'engineer']);
});

it('영어로 전환하면 영어 이름을 추천하고 비어 있으면 한국어 이름으로 대체한다', async () => {
  const { open, user } = await openParts(() => jsonResponse({ items: [
    { ...code('M', '미터'), nameEn: 'Meter' }, { ...code('KG', '킬로그램'), nameEn: ' ' },
  ] }));
  try {
    await user.click(within(screen.getByTestId('language-toggle')).getByText('EN'));
    await open();
    const select = await suggestions();
    expect(select).toHaveTextContent('M · Meter');
    expect(select).toHaveTextContent('KG · 킬로그램');
    expect(unit()).toHaveValue('EA');
  } finally {
    localStorage.removeItem('plm_studio_locale');
  }
});
