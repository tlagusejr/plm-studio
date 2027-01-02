import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makeRevision, makeScope, renderWithProviders } from './testUtils';

/** 첫 체크인 메모는 개정에 이미 있는 메모와 합쳐진다. 입력 칸의 1000자를 지켜도 합친 길이로 거절될 수 있다. */
it('합친 메모가 길어 체크인이 거절되면 까닭을 보이고 파일과 메모를 남겨 줄여서 다시 보낼 수 있다', async () => {
  const revision = makeRevision({ note: '가'.repeat(600) });
  const doc: PdmDocument = {
    id: 'doc-1', number: 'DOC-1', title: '도면', ownerId: 'u-engineer', revision, latestRevisionId: revision.revisionId, file: null,
    checkout: { userId: 'u-engineer', checkedOutAt: '2026-12-23T02:00:00Z', baseRevisionId: revision.revisionId },
  };
  const reason = '메모는 이 개정에 이미 있는 메모 600자와 합쳐 1000자 이하여야 합니다.';
  const sent: { file: string; note: string }[] = [];
  installMockFetch((req) => {
    const reply = (body: object) => jsonResponse({ scopeVersion: 5, ...body });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR' })] });
    if (req.method !== 'GET') {
      const form = req.rawBody as FormData;
      const note = form.get('note') as string;
      sent.push({ file: (form.get('file') as File).name, note });
      if (note.length >= 400) {
        return apiErrorResponse(400, 'INVALID_INPUT', reason, [{ code: 'OUT_OF_RANGE', field: 'note', message: reason }]);
      }
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: { ...doc, checkout: null } });
    }
    if (req.pathname.endsWith('/documents')) return reply({ items: [doc] });
    if (req.pathname.endsWith('/revisions')) return reply({ items: [{ revision, file: null }] });
    return req.pathname.endsWith('/documents/doc-1') ? reply({ item: doc }) : undefined;
  });
  renderWithProviders(<PdmDocumentsPage />, { entries: ['/pdm/documents?scope=scope-1&doc=doc-1'], login: 'engineer' });
  const user = userEvent.setup();
  const file = await screen.findByTestId<HTMLInputElement>('pdm-doc-checkin-file');
  await user.upload(file, new File(['hello'], '도면.txt', { type: 'text/plain' }));
  const note = screen.getByTestId('pdm-doc-checkin-note');
  await user.click(note);
  await user.paste('나'.repeat(400));
  await user.click(screen.getByTestId('pdm-doc-checkin-submit'));

  const alert = await within(screen.getByTestId('pdm-doc-detail')).findByRole('alert');
  expect(alert).toHaveTextContent(reason);
  expect(screen.getByTestId('pdm-doc-checkin-file')).toBe(file);
  expect(file.files?.[0]?.name).toBe('도면.txt');
  expect(screen.getByText(/도면\.txt/)).toBeInTheDocument();
  expect(note).toHaveValue('나'.repeat(400));
  await waitFor(() => expect(screen.getByTestId('pdm-doc-checkin-submit')).toHaveFocus());

  await user.type(note, '{Backspace}');
  await user.click(screen.getByTestId('pdm-doc-checkin-submit'));
  await waitFor(() => expect(sent).toEqual([
    { file: '도면.txt', note: '나'.repeat(400) },
    { file: '도면.txt', note: '나'.repeat(399) },
  ]));
  await waitFor(() => expect(screen.queryByText(new RegExp(reason))).not.toBeInTheDocument());
});
