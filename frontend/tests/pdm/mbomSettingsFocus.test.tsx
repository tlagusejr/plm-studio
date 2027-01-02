import type { MbomSourceDiff } from '../../src/api/types';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { PublicSettingsProvider } from '../../src/context/PublicSettingsContext';
import { MbomSourceDiffPanel } from '../../src/features/pdm/bom/MbomSourceDiffPanel';
import { installMockFetch, jsonResponse, makeBomDetail, makeLine, renderWithProviders } from './testUtils';

it.each([10, 20, 25, 100])('원본 비교를 %i건씩 펼치면 마지막으로 추가한 첫 항목에 초점이 간다', async (size) => {
  const rootId = makeBomDetail().rootPartRevisionId;
  const view = { ebomBomId: 'ebom', ebomRevisionId: 'rev', revisionLabel: 'A', iteration: 1 };
  const entries: MbomSourceDiff['entries'] = Array.from({ length: 145 }, (_, i) => ({
    sourceLineKey: String(i), kinds: ['ADDED'], before: null, after: makeLine({ sortNo: i }), lineKeys: [],
  }));
  let reads = 0;
  installMockFetch((req) => {
    if (req.apiPath === '/settings/public') return jsonResponse({ UI_DEFAULT_PAGE_SIZE: size });
    if (req.pathname.endsWith('/source-diff')) {
      reads++;
      return jsonResponse({ item: {
        bomId: 'mbom', mbomRevisionId: 'm1', source: view, target: view, status: 'CHANGES', entries,
        sourceRootPartRevisionId: rootId, targetRootPartRevisionId: rootId,
      } satisfies MbomSourceDiff });
    }
    if (req.pathname.endsWith('/revisions')) return jsonResponse({ items: [] });
  });
  renderWithProviders(
    <PublicSettingsProvider>
      <MbomSourceDiffPanel scopeId="scope-1" bomId="mbom" mbomRevisionId="m1" scopeVersion={1} lines={[]} />
    </PublicSettingsProvider>,
  );
  await screen.findByText(`${size} / 145건 표시 중`);
  const user = userEvent.setup();
  const more = screen.getByTestId('pdm-mbom-source-diff-load-more');
  more.focus();
  for (let start = size; start < entries.length; start += size) {
    expect(more).toHaveFocus();
    await user.keyboard('{Enter}');
    if (start + size >= entries.length) {
      expect(screen.getByTestId(`pdm-mbom-source-diff-entry-${start}`)).toHaveFocus();
    }
  }
  expect(more).not.toBeInTheDocument();
  expect(reads).toBe(1);
});
