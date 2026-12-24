import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { installMockFetch, jsonResponse, makeScope, renderWithProviders } from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';

/** 한글과 이모지를 섞은 길이 [length]의 글. 이모지는 서버(UTF-16)와 똑같이 두 자로 센다. */
function mixed(length: number): string {
  const text = '변경🔩'.repeat(Math.ceil(length / 4)).slice(0, length - 1);
  return `${/[\uD800-\uDBFF]$/.test(text) ? `${text.slice(0, -1)}가` : text}끝`;
}

describe.each([
  { kind: 'eco', label: 'ECO', reasonError: '변경 사유는 1000자', page: <PdmEcoPage /> },
  { kind: 'ecr', label: 'ECR', reasonError: '요청 사유은(는) 1000자', page: <PdmEcrPage /> },
])('$label 입력 길이는 서버와 같다', ({ kind, page, reasonError }) => {
  const item = {
    id: 'change-1', number: 'CHG-1', title: '제목', reason: '사유', ownerId: 'u-engineer', status: 'DRAFT', draftRevision: 1,
    items: [], lastApprovalId: null, ecnId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
  };

  function setup() {
    const writes: Array<{ title: string; reason: string }> = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR' })] });
      if (req.method === 'PUT' || req.method === 'POST') {
        writes.push(req.body);
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: { ...item, ...req.body } }, req.method === 'POST' ? 201 : 200);
      }
      if (req.pathname === `${BASE}/${kind}s`) return jsonResponse({ scopeVersion: 5, items: [item] });
      if (req.pathname === `${BASE}/${kind}s/change-1`) return jsonResponse({ scopeVersion: 5, item });
      return jsonResponse({ scopeVersion: 5, items: [] });
    });
    renderWithProviders(page, { entries: [`/pdm/${kind}?scope=scope-1&${kind}=change-1`], login: 'engineer' });
    return writes;
  }

  const type = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

  it('LEN-01 저장은 255자와 1,000자까지 보내고 한 글자 더 길면 먼저 알린다', async () => {
    const writes = setup();
    const title = await screen.findByTestId(`pdm-${kind}-edit-title`);
    const reason = screen.getByTestId(`pdm-${kind}-edit-reason`);
    const save = () => fireEvent.click(screen.getByTestId(`pdm-${kind}-save-btn`));

    type(title, mixed(256));
    save();
    expect(await screen.findByText(/제목은\(는\) 255자/)).toBeInTheDocument();
    type(title, mixed(255));
    type(reason, mixed(1001));
    save();
    expect(await screen.findByText(new RegExp(reasonError.replace(/[()]/g, '\\$&')))).toBeInTheDocument();
    expect(writes).toEqual([]);

    type(reason, mixed(1000));
    save();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ title: mixed(255), reason: mixed(1000) });
    expect([writes[0].title.length, writes[0].reason.length]).toEqual([255, 1000]);
  });

  it('LEN-02 만들기도 같은 길이를 쓴다', async () => {
    const writes = setup();
    const open = await screen.findByTestId(`pdm-open-create-${kind}-btn`);
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    const modal = within(await screen.findByTestId(`pdm-create-${kind}-modal`));
    const submit = () => fireEvent.click(modal.getByTestId(`pdm-create-${kind}-submit`));
    type(modal.getByTestId(`pdm-${kind}-number-input`), 'CHG-2');

    type(modal.getByTestId(`pdm-${kind}-title-input`), mixed(256));
    type(modal.getByTestId(`pdm-${kind}-reason-input`), mixed(1000));
    submit();
    expect(modal.getByTestId(`pdm-create-${kind}-error`)).toHaveTextContent('255자');
    type(modal.getByTestId(`pdm-${kind}-title-input`), mixed(255));
    type(modal.getByTestId(`pdm-${kind}-reason-input`), mixed(1001));
    submit();
    expect(modal.getByTestId(`pdm-create-${kind}-error`)).toHaveTextContent('1000자');
    expect(writes).toEqual([]);

    type(modal.getByTestId(`pdm-${kind}-reason-input`), mixed(1000));
    submit();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ title: mixed(255), reason: mixed(1000) });
  });
});
