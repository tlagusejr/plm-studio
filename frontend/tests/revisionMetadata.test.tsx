import { expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

it('새 개정의 크기와 SHA-256은 비어 있고, 입력하기 전에는 저장하지 않는다', async () => {
  const user = userEvent.setup();
  const backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  renderApp('/projects/pa?tab=deliverables');
  const sha = 'b'.repeat(64);
  for (const [id, size] of [['pa-d1', '0'], ['pa-d2', '77']]) {
    await user.click(await screen.findByTestId(`new-revision-btn-${id}`));
    // 두 번째 창에 앞선 입력이 남아서도 안 된다.
    expect(screen.getByTestId('rev-size-input')).toHaveValue(null);
    expect(screen.getByTestId('rev-sha256-input')).toHaveValue('');
    const writes = backend.writes().length;
    await user.click(screen.getByTestId('save-revision-btn'));
    expect(backend.writes()).toHaveLength(writes);

    await user.type(screen.getByTestId('rev-size-input'), size);
    await user.type(screen.getByTestId('rev-sha256-input'), sha);
    await user.click(screen.getByTestId('save-revision-btn'));
    await settle();
    expect(screen.queryByTestId('revision-create-modal')).not.toBeInTheDocument();
    expect(backend.projects.pa.revisions[id][0]).toMatchObject({ sizeBytes: Number(size), sha256: sha });
  }
  expect(within(screen.getByTestId('revision-history-panel')).getByText(sha)).toBeInTheDocument();
});
