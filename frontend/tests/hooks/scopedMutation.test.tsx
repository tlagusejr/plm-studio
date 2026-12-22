import { describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { useScopedMutation, type MutationOutcome } from '../../src/hooks';
import { apiError, Controlled, renderScoped } from './hookHarness';

interface Props {
  scopeId: string;
  targetId: string;
}

const A = { scopeId: 's1', targetId: 'a' };

async function setup() {
  const api = new Controlled<string>();
  const sent: Array<[string, number]> = [];
  const onLateScopeChange = vi.fn();
  const view = await renderScoped(
    (p: Props) =>
      useScopedMutation<string, string>({
        ...p,
        send: (input, version, ctx) => {
          sent.push([input, version]);
          return api.request(ctx);
        },
        onLateScopeChange,
      }),
    A,
  );
  const start = async (input: string, version: number) => {
    let outcome!: Promise<MutationOutcome<string>>;
    await act(async () => {
      outcome = view.current.run(input, version);
    });
    return { outcome, call: api.calls[api.calls.length - 1] };
  };
  return { api, sent, view, start, onLateScopeChange };
}

describe('useScopedMutation', () => {
  it('sends the given base version once and applies the result to the same target', async () => {
    const { view, sent, start, onLateScopeChange } = await setup();
    const first = await start('x', 5);
    expect(view.current.pending).toBe(true);
    const second = await start('y', 5);
    expect(await second.outcome).toEqual({ kind: 'busy' });
    await first.call.resolve('saved');
    expect(await first.outcome).toEqual({ kind: 'applied', result: 'saved' });
    expect(sent).toEqual([['x', 5]]);
    expect(view.current.pending).toBe(false);
    expect(onLateScopeChange).not.toHaveBeenCalled();
  });

  it('discards a late success after a target switch and only asks for a reload', async () => {
    const { view, start, onLateScopeChange } = await setup();
    const held = await start('x', 5);
    await view.show({ scopeId: 's1', targetId: 'b' });
    expect(view.current.pending).toBe(false);
    await held.call.resolve('saved a');
    expect(await held.outcome).toEqual({ kind: 'discarded' });
    expect(onLateScopeChange).toHaveBeenCalledTimes(1);
  });

  it('discards a late failure so the next target shows no error', async () => {
    const { view, start, onLateScopeChange } = await setup();
    const held = await start('x', 5);
    await view.show({ scopeId: 's1', targetId: 'b' });
    await held.call.reject(apiError(409, 'STALE_VERSION'));
    expect(await held.outcome).toEqual({ kind: 'discarded' });
    expect(view.current.error).toBeNull();
    expect(onLateScopeChange).not.toHaveBeenCalled();
  });

  it.each(['user', 'scope', 'unmount'])('stays silent when the %s is gone before the write completes', async (change) => {
    const { view, start, onLateScopeChange } = await setup();
    const held = await start('x', 5);
    if (change === 'user') await view.switchUser('qa');
    if (change === 'scope') await view.show({ scopeId: 's2', targetId: 'a' });
    if (change === 'unmount') view.unmount();
    await held.call.resolve('late');
    expect(await held.outcome).toEqual({ kind: 'discarded' });
    expect(onLateScopeChange).not.toHaveBeenCalled();
    if (change !== 'unmount') expect(view.current).toMatchObject({ pending: false, error: null });
  });

  it.each([
    ['target', { scopeId: 's1', targetId: 'b' }],
    ['scope', { scopeId: 's2', targetId: 'a' }],
  ])('discards a late success after leaving the %s and coming back, and asks for a reload', async (_name, away) => {
    const { view, start, onLateScopeChange } = await setup();
    const old = await start('old', 1);
    await view.show(away);
    await view.show({ ...A });
    expect(view.current.pending).toBe(false);
    const fresh = await start('new', 1);
    await old.call.resolve('saved old');
    expect(await old.outcome).toEqual({ kind: 'discarded' });
    expect(onLateScopeChange).toHaveBeenCalledTimes(1);
    expect(view.current.pending).toBe(true);
    await fresh.call.resolve('saved new');
    expect(await fresh.outcome).toEqual({ kind: 'applied', result: 'saved new' });
  });

  it('discards a late failure after leaving the target and coming back', async () => {
    const { view, start, onLateScopeChange } = await setup();
    const old = await start('old', 1);
    await view.show({ scopeId: 's1', targetId: 'b' });
    await view.show({ ...A });
    await old.call.reject(apiError(409, 'STALE_VERSION'));
    expect(await old.outcome).toEqual({ kind: 'discarded' });
    expect(view.current.error).toBeNull();
    expect(onLateScopeChange).not.toHaveBeenCalled();
  });

  it('does not show an old error again after leaving the target and coming back', async () => {
    const { view, start } = await setup();
    const failed = await start('x', 1);
    await failed.call.reject(apiError(500, 'INTERNAL_ERROR'));
    expect(view.current.error).toMatchObject({ code: 'INTERNAL_ERROR' });
    await view.show({ scopeId: 's1', targetId: 'b' });
    await view.show({ ...A });
    expect(view.current.error).toBeNull();
  });

  it('keeps the pending state of each target separate and never retries a 409', async () => {
    const { api, view, start } = await setup();
    const a = await start('a', 5);
    await view.show({ scopeId: 's1', targetId: 'b' });
    const b = await start('b', 5);
    await a.call.resolve('a');
    expect(view.current.pending).toBe(true);
    await b.call.reject(apiError(409, 'STALE_VERSION'));
    expect(await b.outcome).toMatchObject({ kind: 'failed', error: { code: 'STALE_VERSION' } });
    expect(view.current).toMatchObject({ pending: false, error: { code: 'STALE_VERSION' } });
    expect(api.calls).toHaveLength(2);
    await act(async () => view.current.clearError());
    expect(view.current.error).toBeNull();
  });
});
