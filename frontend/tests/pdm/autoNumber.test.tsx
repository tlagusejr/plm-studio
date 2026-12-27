import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { renderApp, settle } from '../lateWriteHarness';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope, type MockRequest } from './testUtils';

/** 번호를 받는 다섯 입력칸. */
const PLACES = [
  { name: '품목', path: '/pdm/parts', target: 'PART', open: 'pdm-open-create-part-btn', id: 'pdm-part' },
  { name: '문서', path: '/pdm/documents', target: 'DOCUMENT', open: 'pdm-open-create-doc-btn', id: 'pdm-doc' },
  { name: 'ECR', path: '/pdm/ecr', target: 'ECR', open: 'pdm-open-create-ecr-btn', id: 'pdm-ecr' },
  { name: 'ECO', path: '/pdm/eco', target: 'ECO', open: 'pdm-open-create-eco-btn', id: 'pdm-eco' },
  { name: 'ECR의 ECO', path: '/pdm/ecr', query: '&ecr=ecr-1', target: 'ECO', open: 'pdm-ecr-create-eco-btn', id: 'pdm-ecr-eco' },
] as const;
type Place = (typeof PLACES)[number];

const ECR = {
  id: 'ecr-1', number: 'ECR-1', title: '요청', reason: '사유', ownerId: 'u-pm', status: 'APPROVED', draftRevision: 1,
  items: [], lastApprovalId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
};
const issued = (number: string) => jsonResponse({ number });

async function openPlace(place: Place, next: (req: MockRequest) => Response | Promise<Response>) {
  const calls: MockRequest[] = [];
  const writes: MockRequest[] = [];
  const scopes = [makeScope(), makeScope({ id: 'scope-2', code: 'PDM-002', name: '둘째 범위' })];
  installMockFetch((req) => {
    if (req.apiPath.startsWith('/numbering/')) {
      calls.push(req);
      return next(req);
    }
    if (req.method !== 'GET') {
      writes.push(req);
      return apiErrorResponse(409, 'DUPLICATE', '이미 존재하는 값입니다.');
    }
    if (req.apiPath === '/pdm/scopes') return jsonResponse({ items: scopes });
    if (req.apiPath === '/codes/UNIT_OF_MEASURE') {
      return jsonResponse({ items: [{ id: 'KG', code: 'KG', groupCode: 'UNIT_OF_MEASURE', nameKo: '킬로그램', nameEn: 'Kilogram', active: true, sortOrder: 1, version: 0, extraJson: null }] });
    }
    if (req.apiPath.endsWith('/ecrs')) return jsonResponse({ scopeVersion: 5, items: [ECR] });
    if (req.apiPath.endsWith('/ecrs/ecr-1')) return jsonResponse({ scopeVersion: 5, item: ECR });
    return jsonResponse({ scopeVersion: 5, items: [] });
  });
  const app = renderApp(`${place.path}?scope=scope-1${'query' in place ? place.query : ''}`, 'pm');
  const user = userEvent.setup();
  const open = async () => {
    const button = await screen.findByTestId(place.open);
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  };
  await open();
  return { app, calls, open, user, writes };
}

const input = (place: Place) => screen.getByTestId(`${place.id}-number-input`);
const button = (place: Place) => screen.getByTestId(`${place.id}-auto-number`);
const status = (place: Place) => screen.getByTestId(`${place.id}-auto-number-status`);
const error = (place: Place) => screen.findByTestId(`${place.id}-auto-number-error`);

/** 응답을 붙잡아 두었다가 원하는 때에 보낸다. */
function held(number: string) {
  let release!: () => void;
  const response = new Promise<Response>((resolve) => { release = () => resolve(issued(number)); });
  return { response, release: async () => { release(); await settle(); } };
}

afterEach(() => localStorage.removeItem('plm_studio_locale'));

describe('자동 채번', () => {
  it.each(PLACES)('$name: 누를 때만 한 번 발급해 채우고 고칠 수 있으며 만들지는 않는다', async (place) => {
    const { calls, user, writes } = await openPlace(place, () => issued('X-202612-0001'));
    expect(calls).toHaveLength(0);
    await user.click(button(place));
    await waitFor(() => expect(input(place)).toHaveValue('X-202612-0001'));
    expect(calls).toHaveLength(1);
    expect(calls[0].apiPath).toBe(`/numbering/next/${place.target}`);
    expect(calls[0].body).toEqual({ scopeId: 'scope-1' });
    expect(calls[0].ifMatch).toBeNull();
    expect(status(place)).toHaveTextContent('X-202612-0001');
    await user.type(input(place), 'A');
    expect(input(place)).toHaveValue('X-202612-0001A');
    expect(calls).toHaveLength(1);
    expect(writes).toHaveLength(0);
  });

  it.each(PLACES)('$name: 규칙이 없으면 입력값을 두고 직접 입력하라고 안내한다', async (place) => {
    const { user } = await openPlace(place, () => apiErrorResponse(404, 'NOT_FOUND'));
    await user.type(input(place), 'MY-1');
    await user.click(button(place));
    expect(await error(place)).toHaveTextContent('직접 입력하세요');
    expect(input(place)).toHaveValue('MY-1');
  });

  it.each(PLACES)('$name: 창을 닫은 뒤 온 번호는 버린다', async (place) => {
    const late = held('LATE-1');
    const { open, user } = await openPlace(place, () => late.response);
    await user.click(button(place));
    await user.keyboard('{Escape}');
    await open();
    await late.release();
    expect(input(place)).toHaveValue('');
    expect(status(place)).toBeEmptyDOMElement();
  });

  const [PART, , , ECO] = PLACES;

  it('기다리는 동안 중복 요청을 막고 초점을 유지한다', async () => {
    const late = held('P-1');
    const { calls, user } = await openPlace(PART, () => late.response);
    await user.click(button(PART));
    await user.click(button(PART));
    await user.keyboard('{Enter}');
    expect(calls).toHaveLength(1);
    expect(button(PART)).toHaveFocus();
    expect(button(PART)).toHaveAttribute('aria-disabled', 'true');
    await late.release();
    expect(input(PART)).toHaveValue('P-1');
    expect(button(PART)).toHaveFocus();
  });

  it.each(['TYPED', ''])('기다리는 동안 고친 값(%j)은 덮어쓰지 않고 받은 번호를 알려 준다', async (typed) => {
    const late = held('P-7');
    const { user } = await openPlace(PART, () => late.response);
    await user.click(button(PART));
    // 되돌려 처음과 같아진 값도 사용자가 정한 값이다.
    fireEvent.change(input(PART), { target: { value: 'TMP' } });
    fireEvent.change(input(PART), { target: { value: typed } });
    await late.release();
    expect(input(PART)).toHaveValue(typed);
    expect(status(PART)).toHaveTextContent('P-7');
    expect(status(PART)).toHaveTextContent('그대로 두었습니다');
  });

  it.each(['사용자', '범위'])('%s가 바뀐 뒤 온 번호는 버린다', async (what) => {
    const late = held('LATE-1');
    const { app, open, user } = await openPlace(PART, () => late.response);
    await user.click(button(PART));
    if (what === '사용자') fireEvent.change(screen.getByTestId('demo-user-select'), { target: { value: 'engineer' } });
    else await app.go('/pdm/parts?scope=scope-2');
    await waitFor(() => expect(screen.queryByTestId('pdm-create-part-modal')).not.toBeInTheDocument());
    await open();
    await late.release();
    expect(input(PART)).toHaveValue('');
    expect(status(PART)).toBeEmptyDOMElement();
  });

  it('발급에 성공하거나 실패해도 이름·설명·단위가 그대로이고 단위를 골라도 발급하지 않는다', async () => {
    let fail = true;
    const { calls, user, writes } = await openPlace(PART, () => (fail ? apiErrorResponse(409, 'LOCK_CONFLICT') : issued('P-2001')));
    await user.type(screen.getByTestId('pdm-part-name-input'), '부품');
    await user.type(screen.getByTestId('pdm-part-description-input'), '설명');
    await user.selectOptions(await screen.findByRole('combobox', { name: '추천 단위' }), 'KG');
    expect(calls).toHaveLength(0);
    const others = () => ['name', 'description', 'unit'].map((f) => (screen.getByTestId(`pdm-part-${f}-input`) as HTMLInputElement).value);
    await user.click(button(PART));
    expect(await error(PART)).toHaveTextContent('잠시 후');
    expect(others()).toEqual(['부품', '설명', 'KG']);
    fireEvent.change(screen.getByTestId('pdm-part-unit-input'), { target: { value: ' mm ' } });
    fail = false;
    await user.click(button(PART));
    await waitFor(() => expect(input(PART)).toHaveValue('P-2001'));
    expect(screen.queryByTestId('pdm-part-auto-number-error')).not.toBeInTheDocument();
    expect(others()).toEqual(['부품', '설명', ' mm ']);
    // 겹친 번호는 기존 만들기의 409로 안내하고 자동으로 다시 발급하지 않는다.
    await user.click(screen.getByTestId('pdm-create-part-submit'));
    expect(await screen.findByText('이미 존재하는 값입니다.')).toBeInTheDocument();
    expect(writes[0].body).toEqual({ number: 'P-2001', name: '부품', description: '설명', unit: 'mm' });
    expect(calls).toHaveLength(2);
    expect(input(PART)).toHaveValue('P-2001');
  });

  it.each([
    [403, 'FORBIDDEN', '권한이 없습니다', 'permission'],
    [409, 'INVALID_TRANSITION', '순번을 모두 썼습니다', 'All sequence numbers'],
    [409, 'LOCK_CONFLICT', '잠시 후 다시', 'Try again shortly'],
    [500, 'INTERNAL_ERROR', '번호를 받지 못했습니다', 'Could not get a number'],
  ])('실패 %i %s를 구별해 두 언어로 안내한다', async (code, name, ko, en) => {
    const { user } = await openPlace(ECO, () => apiErrorResponse(code, name));
    await user.click(button(ECO));
    expect(await error(ECO)).toHaveTextContent(ko);
    await user.keyboard('{Escape}');
    await user.click(within(screen.getByTestId('language-toggle')).getByText('EN'));
    await user.click(screen.getByTestId(ECO.open));
    expect(button(ECO)).toHaveTextContent('Auto number');
    expect(button(ECO)).toHaveAccessibleDescription(/not taken back/);
    expect(button(ECO).closest('[lang]')).toHaveAttribute('lang', 'en');
    await user.click(button(ECO));
    expect(await error(ECO)).toHaveTextContent(en);
  });

  it('연결이 끊기면 결번이 생길 수 있다고 알리고 자동으로 다시 부르지 않는다', async () => {
    const { calls, user } = await openPlace(PART, () => Promise.reject(new TypeError('Failed to fetch')));
    await user.click(button(PART));
    expect(await error(PART)).toHaveTextContent('앞 번호는 비어 있을 수 있습니다');
    await settle();
    expect(calls).toHaveLength(1);
  });
});
