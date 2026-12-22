import { describe, expect, it } from 'vitest';
import { act } from '@testing-library/react';
import { useScopedQuery } from '../../src/hooks';
import { apiError, Controlled, renderScoped } from './hookHarness';

interface Props {
  scopeId: string;
  targetId: string;
  enabled?: boolean;
}

async function setup(initial: Props = { scopeId: 's1', targetId: 'a' }) {
  const api = new Controlled<string>();
  const view = await renderScoped((p: Props) => useScopedQuery<string>({ ...p, load: api.request }), initial);
  return { api, view, last: () => api.calls[api.calls.length - 1] };
}

describe('useScopedQuery', () => {
  it('drops the previous user data in the same render and ignores the late response of that user', async () => {
    const { view, last } = await setup();
    await last().resolve('pm data');
    expect(view.current).toMatchObject({ data: 'pm data', status: 'ready' });

    await act(async () => void view.current.reload());
    const late = last();
    expect(view.current.status).toBe('refreshing');
    await view.switchUser('qa');
    expect(late.ctx.signal?.aborted).toBe(true);
    expect(last().ctx.demoUser).toBe('qa');
    await late.resolve('late pm data');

    const qaFrames = view.frames.filter((f) => f.login === 'qa');
    expect(qaFrames.length).toBeGreaterThan(0);
    expect(qaFrames.every((f) => f.result.data === null)).toBe(true);
    await last().resolve('qa data');
    expect(view.current).toMatchObject({ data: 'qa data', status: 'ready' });
  });

  it.each([
    ['target', { scopeId: 's1', targetId: 'b' }],
    ['scope', { scopeId: 's2', targetId: 'a' }],
  ])('never shows the old data after the %s changes, even when responses arrive reversed', async (_name, next) => {
    const { view, last } = await setup();
    const first = last();
    await view.show(next);
    const second = last();
    expect(second).not.toBe(first);
    await second.resolve('new');
    await first.resolve('old');
    expect(view.current).toMatchObject({ data: 'new', status: 'ready' });
    await first.reject(apiError(500, 'INTERNAL_ERROR'));
    expect(view.current.error).toBeNull();

    const nextFrames = view.frames.filter((f) => f.props === next);
    expect(nextFrames.some((f) => f.result.data === 'old')).toBe(false);
  });

  it('keeps only the latest of overlapping reloads', async () => {
    const { view, last } = await setup();
    await last().resolve('v1');
    await act(async () => void view.current.reload());
    const slow = last();
    await act(async () => void view.current.reload());
    const fast = last();
    expect(slow.ctx.signal?.aborted).toBe(true);
    await fast.resolve('v3');
    await slow.resolve('v2');
    expect(view.current.data).toBe('v3');
  });

  it('keeps shown data when a refresh fails and reports a first-load failure as error', async () => {
    const { view, last } = await setup();
    await last().reject(apiError(403, 'FORBIDDEN'));
    expect(view.current).toMatchObject({ data: null, status: 'error', error: { code: 'FORBIDDEN' } });
    await act(async () => void view.current.reload());
    expect(view.current.status).toBe('loading');
    await last().resolve('v1');
    await act(async () => void view.current.reload());
    await last().reject(apiError(500, 'INTERNAL_ERROR'));
    expect(view.current).toMatchObject({ data: 'v1', status: 'error', error: { code: 'INTERNAL_ERROR' } });
  });

  it('sends nothing while disabled and discards a response that arrives after disabling', async () => {
    const { api, view, last } = await setup();
    const held = last();
    const count = api.calls.length;
    await view.show({ scopeId: 's1', targetId: 'a', enabled: false });
    await held.resolve('late');
    await act(async () => void view.current.reload());
    expect(api.calls).toHaveLength(count);
    expect(view.current).toMatchObject({ data: null, status: 'idle' });
  });
});
