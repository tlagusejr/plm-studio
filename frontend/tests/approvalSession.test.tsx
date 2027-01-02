import { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { announceAccountChange } from '../src/context/accountSignal';
import { apiErrorResponse, jsonResponse, stubFetch } from './httpMocks';
import { makeApproval, settle } from './lateWriteHarness';

class Channel {
  static open = new Set<Channel>();
  onmessage: (() => void) | null = null;
  constructor(readonly name: string) { Channel.open.add(this); }
  postMessage() {
    for (const other of Channel.open) if (other !== this && other.name === this.name) other.onmessage?.();
  }
  close() { Channel.open.delete(this); }
}

const marker = (value: string) => { document.cookie = `PLM_CSRF=${value}; path=/`; };
const field = () => screen.queryByTestId('approval-comment-input') as HTMLTextAreaElement | null;
const draft = '  requester only  ';

async function requester() {
  const user = userEvent.setup();
  const x = makeApproval('X', 'pa', 'u-qa', 'u-pm');
  const server = { login: 'pm', delay: false, checks: 0, writes: 0, delayWrite: false };
  let finishWrite!: () => void;
  const pendingWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
  let resume!: () => void;
  const held = new Promise<void>((resolve) => { resume = resolve; });
  const release = () => act(async () => resume());
  stubFetch(async ({ apiPath, method }) => {
    if (apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
    const account = {
      id: 'u-' + server.login, login: server.login, displayName: server.login,
      systemRole: 'USER', mustChangePassword: false, authMode: 'SESSION',
    };
    if (apiPath === '/auth/me' || apiPath === '/notifications/unread-count') {
      if (server.delay) {
        server.checks++;
        await held;
      }
      return jsonResponse(apiPath === '/auth/me' ? account : { count: 0 });
    }
    if (apiPath.split('?')[0] === '/dashboard') return jsonResponse({ activeCount: 0, overdueTaskCount: 0, blockingCount: 0, pendingMyCount: 1, projects: [] });
    if (apiPath.startsWith('/approvals?')) {
      const listed = apiPath.endsWith(server.login === 'pm' ? 'sent' : 'mine');
      return jsonResponse({ items: listed ? [x] : [] });
    }
    if (apiPath === '/approvals/X') return jsonResponse(x);
    if (method === 'POST' && apiPath.startsWith('/approvals/')) {
      server.writes++;
      if (server.delayWrite) await pendingWrite;
      return apiErrorResponse(403, 'FORBIDDEN');
    }
    return jsonResponse({ items: [] });
  }, { users: false });

  const commits: string[] = [];
  const requesterActions: boolean[] = [];
  render(
    <MemoryRouter initialEntries={['/approvals?box=sent&id=X']}>
      <Profiler id="approval" onRender={() => {
        const input = field();
        if (input) commits.push(input.value);
        if (screen.queryByTestId('withdraw-approval-btn')) requesterActions.push(true);
      }}>
        <App />
      </Profiler>
    </MemoryRouter>,
  );
  await user.type(await screen.findByTestId('approval-comment-input'), draft);
  expect(screen.getByTestId('withdraw-approval-btn')).toBeEnabled();
  return { user, server, release, commits, requesterActions, finishWrite };
}

describe('approval login generation', () => {
  beforeEach(() => {
    vi.stubGlobal('BroadcastChannel', Channel);
    marker('first');
  });
  afterEach(() => {
    document.cookie = 'PLM_CSRF=; max-age=0; path=/';
    vi.unstubAllGlobals();
    Channel.open.clear();
  });

  it.each(['pm', 'qa'])('never restores a prior requester draft after another tab signs in as %s', async (login) => {
    const { server, user, release, commits } = await requester();
    await user.click(screen.getByRole('link', { name: '대시보드' }));
    const mine = await screen.findByTestId('kpi-pending-approvals');
    commits.length = 0;
    server.login = login;
    server.delay = true;
    marker('second');
    act(() => announceAccountChange());
    fireEvent.focus(window);
    await user.click(mine);
    if (login === 'pm' && screen.queryByTestId('approvals-tab-sent')) await user.click(screen.getByTestId('approvals-tab-sent'));
    await settle();
    expect(commits).toEqual([]);
    expect(field()).toBeNull();
    expect(server.checks).toBeGreaterThan(0);
    await release();
    if (login === 'pm') await user.click(await screen.findByTestId('approvals-tab-sent'));
    expect(await screen.findByTestId('approval-comment-input')).toHaveValue('');
    expect(screen.getByTestId(login === 'pm' ? 'withdraw-approval-btn' : 'reject-approval-btn')).toBeEnabled();
    expect(commits).not.toContain(draft);
    expect(server.writes).toBe(0);
  });

  it.each(['signal', 'focus', 'visibilitychange', 'pageshow'])('removes mounted text and actions on %s before delayed checks finish', async (event) => {
    const { server, release, commits } = await requester();
    server.delay = true;
    commits.length = 0;
    if (event === 'signal') act(() => announceAccountChange());
    else {
      marker('second');
      fireEvent(event === 'visibilitychange' ? document : window, new Event(event));
    }
    expect(field()).toBeNull();
    expect(screen.queryByTestId('withdraw-approval-btn')).not.toBeInTheDocument();
    await waitFor(() => expect(server.checks).toBeGreaterThan(0));
    expect(commits).toEqual([]);
    await release();
    expect(await screen.findByTestId('approval-comment-input')).toHaveValue('');
    expect(commits).not.toContain(draft);
  });

  it('guards a decision even when both the signal and reactivation were missed', async () => {
    const { server, user } = await requester();
    marker('second');
    await user.click(screen.getByTestId('withdraw-approval-btn'));
    expect(server.writes).toBe(0);
    await waitFor(() => expect(field()).toHaveValue(''));
  });

  it('rejects a held identity response superseded by another login', async () => {
    const { server, release, requesterActions } = await requester();
    server.delay = true;
    marker('second');
    act(() => announceAccountChange());
    await waitFor(() => expect(server.checks).toBeGreaterThan(0));
    requesterActions.length = 0;
    server.login = 'qa';
    marker('third');
    act(() => announceAccountChange());
    await release();
    await settle();
    expect(requesterActions).toEqual([]);
    expect(await screen.findByTestId('reject-approval-btn')).toBeEnabled();
    expect(field()).toHaveValue('');
  });

  it('isolates an old real-session decision callback after same-account login', async () => {
    const { server, user, finishWrite } = await requester();
    server.delayWrite = true;
    await user.click(screen.getByTestId('withdraw-approval-btn'));
    expect(server.writes).toBe(1);
    marker('second');
    act(() => announceAccountChange());
    await user.type(await screen.findByTestId('approval-comment-input'), 'new draft');
    await act(async () => finishWrite());
    expect(field()).toHaveValue('new draft');
    expect(screen.getByTestId('withdraw-approval-btn')).toBeEnabled();
  });

  it('keeps raw text and focus on unchanged activation and restores on ordinary navigation', async () => {
    const { user } = await requester();
    fireEvent.focus(window);
    await settle();
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue(draft);
    await user.click(screen.getByRole('link', { name: '대시보드' }));
    await user.click(await screen.findByTestId('kpi-pending-approvals'));
    await user.click(await screen.findByTestId('approvals-tab-sent'));
    expect(await screen.findByTestId('approval-comment-input')).toHaveValue(draft);
  });

  it('does not restore after leaving the inbox without a readable login marker', async () => {
    document.cookie = 'PLM_CSRF=; max-age=0; path=/';
    const { user } = await requester();
    await user.click(screen.getByRole('link', { name: '대시보드' }));
    await user.click(await screen.findByTestId('kpi-pending-approvals'));
    await user.click(await screen.findByTestId('approvals-tab-sent'));
    expect(await screen.findByTestId('approval-comment-input')).toHaveValue('');
  });
});
