import { screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** 새 개정의 첫 체크인에서 서버는 개정 메모와 체크인 메모를 줄바꿈으로 잇는다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const NOTE = '공차를 바꾼 개정\n첫 도면을 올림';

it('체크인 이력에서 메모의 줄바꿈을 그대로 보인다', async () => {
  const revision = makeRevision({ revisionId: 'doc-rev-b1', revisionLabel: 'B.1', note: NOTE });
  const doc = {
    id: 'doc-1', number: 'DOC-001', title: '조립 도면', ownerId: 'u-pm', revision, latestRevisionId: revision.revisionId,
    file: null, checkout: null,
  };
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (req.pathname === `${BASE}/documents`) return jsonResponse({ scopeVersion: 5, items: [doc] });
    if (req.pathname === `${BASE}/documents/doc-1`) return jsonResponse({ scopeVersion: 5, item: doc });
    if (req.pathname === `${BASE}/documents/doc-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [{ revision, file: null }] });
    return undefined;
  });
  renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'] });
  const history = await screen.findByTestId('pdm-doc-versions-list');
  const note = within(history).getByText((_, element) => element?.tagName === 'P' && !!element.textContent?.includes(NOTE));
  // jsdom은 줄을 나누지 않는다. 줄바꿈을 지키는 클래스가 메모에 걸려 있는지 본다.
  expect(note).toHaveClass('whitespace-pre-line');
});
