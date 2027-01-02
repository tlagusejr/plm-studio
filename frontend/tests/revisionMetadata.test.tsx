import { describe, expect, it } from 'vitest';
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

describe('SHA-256 입력', () => {
  const paste = async (value: string) => {
    const user = userEvent.setup();
    const backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
    renderApp('/projects/pa?tab=deliverables');
    await user.click(await screen.findByTestId('new-revision-btn-pa-d1'));
    await user.type(screen.getByTestId('rev-size-input'), '10');
    await user.click(screen.getByTestId('rev-sha256-input'));
    await user.paste(value);
    await user.click(screen.getByTestId('save-revision-btn'));
    await settle();
    return backend;
  };

  it.each([
    ['대문자', 'AB'.repeat(32)],
    ['양 끝의 공백', `  ${'ab'.repeat(32)} `],
  ])('%s도 받아 소문자로 저장한다', async (_name, value) => {
    const backend = await paste(value);
    expect(backend.projects.pa.revisions['pa-d1'][0].sha256).toBe('ab'.repeat(32));
  });

  it.each([
    ['한 자리 모자란 값', 'a'.repeat(63)],
    ['16진수가 아닌 값', 'g'.repeat(64)],
    ['가운데 공백', `${'a'.repeat(32)} ${'a'.repeat(32)}`],
  ])('%s은 거절하고 형식을 알려 준다', async (_name, value) => {
    const backend = await paste(value);
    expect(backend.writes()).toHaveLength(0);
    const input = screen.getByTestId<HTMLInputElement>('rev-sha256-input');
    expect(input.validity.patternMismatch).toBe(true);
    // 브라우저는 형식이 맞지 않을 때의 안내에 title을 덧붙인다.
    expect(input.title).toContain('16진수 64자리');
  });
});
