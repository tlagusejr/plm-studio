import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../../src/context/SessionContext';
import { PdmOwnerChange } from '../../src/features/pdm/common/PdmOwnerChange';
import { PdmRecoveryAction } from '../../src/features/pdm/common/PdmRecoveryAction';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope } from './testUtils';

/** 소유자 변경과 정리 작업의 답이 다른 대상을 연 뒤에 올 때. 범위 버전이 올랐으므로 화면이 다시 읽어야 한다. */

const scope = makeScope();

function gate() {
  let release!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => { release = resolve; });
  return { answer, release: (response: Response) => act(async () => release(response)) };
}

const KINDS = [
  {
    kind: '소유자 변경',
    body: (id: string, onLate: () => void, onDone: () => void) => (
      <PdmOwnerChange scoped={scope} entityType="PART" entityId={id} ownerId="u-engineer" version={5} onChanged={onDone} onLateScopeChange={onLate} />
    ),
    send: async () => {
      const user = userEvent.setup();
      await user.click(await screen.findByTestId('pdm-owner-change-btn'));
      const select = await screen.findByTestId('pdm-owner-change-select');
      await within(select).findByRole('option', { name: /정임원/ });
      await user.selectOptions(select, 'u-director');
      await user.click(screen.getByTestId('pdm-owner-change-submit'));
    },
  },
  {
    kind: '정리 작업',
    body: (id: string, onLate: () => void, onDone: () => void) => (
      <PdmRecoveryAction
        scopeId={scope.id} targetId={id} identity={id} version={5} number="ECO-1" details={[]} testId="act"
        keys={{ action: 'ecoCancel.action', title: 'ecoCancel.title', effect: 'ecoCancel.effect', pending: 'ecoCancel.pending' }}
        send={async () => {
          const res = await fetch(`/api/v1/pdm/scopes/scope-1/ecos/${id}/cancel`, { method: 'POST' });
          if (!res.ok) throw new Error('거절');
          return res;
        }}
        onDone={onDone} onRejected={onDone} onLateScopeChange={onLate}
      />
    ),
    send: async () => {
      const user = userEvent.setup();
      await user.click(await screen.findByTestId('act-btn'));
      await user.type(screen.getByTestId('act-reason'), '정리');
      await user.type(screen.getByTestId('act-confirm'), 'ECO-1');
      await user.click(screen.getByTestId('act-submit'));
    },
  },
];

describe.each(KINDS)('$kind의 늦은 답', ({ body, send }) => {
  async function start() {
    const held = gate();
    const writes: string[] = [];
    installMockFetch((req) => {
      if (req.method !== 'GET') {
        writes.push(req.pathname);
        return held.answer;
      }
      if (req.pathname.endsWith('/members')) {
        return jsonResponse({ scopeVersion: 5, items: [{ userId: 'u-director', displayName: '정임원', role: 'EDITOR' }] });
      }
      return undefined;
    });
    const onLate = vi.fn();
    const onDone = vi.fn();
    const ui = (content: React.ReactNode) => (
      <MemoryRouter><SessionProvider initialLogin="pm">{content}</SessionProvider></MemoryRouter>
    );
    const view = render(ui(body('a', onLate, onDone)));
    await send();
    await waitFor(() => expect(writes).toHaveLength(1));
    return { held, onLate, onDone, show: (content: React.ReactNode) => view.rerender(ui(content)), other: body('b', onLate, onDone) };
  }

  it('같은 자리에서 다른 대상을 연 뒤 저장되면 한 번 알린다', async () => {
    const { held, onLate, onDone, show, other } = await start();
    show(other);
    await held.release(jsonResponse({ scopeVersion: 6, result: {} }));
    await waitFor(() => expect(onLate).toHaveBeenCalledTimes(1));
    expect(onDone).not.toHaveBeenCalled();
  });

  it('다음 대상을 불러오느라 이 부품이 사라진 뒤 저장돼도 한 번 알린다', async () => {
    const { held, onLate, onDone, show } = await start();
    show(<p>불러오는 중</p>);
    await held.release(jsonResponse({ scopeVersion: 6, result: {} }));
    await waitFor(() => expect(onLate).toHaveBeenCalledTimes(1));
    expect(onDone).not.toHaveBeenCalled();
  });

  it('떠난 뒤 거절되면 알리지 않는다', async () => {
    const away = await start();
    away.show(away.other);
    await away.held.release(apiErrorResponse(409, 'STALE_VERSION', '먼저 바뀌었습니다.'));
    expect(away.onLate).not.toHaveBeenCalled();
  });

  it('그대로 보고 있으면 저장 뒤의 다시 읽기만 한다', async () => {
    const { held, onLate, onDone } = await start();
    await held.release(jsonResponse({ scopeVersion: 6, result: {} }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onLate).not.toHaveBeenCalled();
  });
});
