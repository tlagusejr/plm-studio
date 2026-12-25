import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../src/api/client';
import type { Eco, PdmRevisionView } from '../../src/api/types';
import { SessionProvider, useSession } from '../../src/context/SessionContext';
import { ChangeSubmitModal } from '../../src/features/pdm/change/ChangeSubmitModal';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { useChangeTargets, type ChangeEntityType } from '../../src/features/pdm/change/useChangeTargets';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MEMBERS = [
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
  { userId: 'u-director', displayName: '정임원', role: 'APPROVER' },
];

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 40)));

function makeEco(id: string, number: string, title: string): Eco {
  return {
    id,
    number,
    title,
    reason: '변경 사유',
    ownerId: 'u-engineer',
    status: 'DRAFT',
    items: [
      {
        entityType: 'PART',
        entityId: 'part-1',
        number: 'P-1001',
        name: '플레이트',
        from: null,
        to: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' },
      },
    ],
    lastApprovalId: null,
    ecnId: null,
  };
}

describe('ChangeSubmitModal 초기화 및 대상 격리 회귀 보호', () => {
  it('SUBMIT-RESET-01 창을 다시 열거나 대상·사용자가 바뀌면 고른 결재자와 오류가 남지 않는다', async () => {
    installMockFetch((req) => {
      if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: 5, items: MEMBERS });
      return undefined;
    });

    const send = vi
      .fn()
      .mockRejectedValue(
        new ApiError(409, { code: 'INVALID_TRANSITION', message: '상신 거절', traceId: 't-submit', violations: [] }),
      );
    let controls!: {
      setOpen: React.Dispatch<React.SetStateAction<boolean>>;
      setEntityId: React.Dispatch<React.SetStateAction<string>>;
      switchUser: (login: string) => void;
    };

    const Harness: React.FC = () => {
      const { switchUser } = useSession();
      const [open, setOpen] = useState(true);
      const [entityId, setEntityId] = useState('eco-1');
      controls = { setOpen, setEntityId, switchUser };
      return (
        <ChangeSubmitModal
          entity="ECO"
          entityId={entityId}
          scopeId="scope-1"
          open={open}
          onClose={() => setOpen(false)}
          description="테스트 상신"
          baseVersion={5}
          missingVersionMessage="버전 없음"
          send={send}
          onRejected={async () => undefined}
          onSubmitted={async () => undefined}
        />
      );
    };

    render(
      <MemoryRouter>
        <SessionProvider initialLogin="engineer">
          <Harness />
        </SessionProvider>
      </MemoryRouter>,
    );
    const user = userEvent.setup();

    // 1) open 의존성: 폼 오류 + 결재자 선택 + 서버 오류를 만든 뒤 닫고 다시 연다.
    const qaBox = () => screen.getByTestId('pdm-eco-approver-u-qa');
    await screen.findByTestId('pdm-eco-approver-u-qa');
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    expect(screen.getByTestId('pdm-eco-submit-error')).toBeInTheDocument();
    await user.click(qaBox());
    expect(qaBox()).toBeChecked();
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('상신 거절');

    await act(async () => controls.setOpen(false));
    expect(screen.queryByTestId('pdm-eco-submit-modal')).not.toBeInTheDocument();
    await act(async () => controls.setOpen(true));
    await screen.findByTestId('pdm-eco-approver-u-qa');
    expect(qaBox()).not.toBeChecked();
    expect(screen.queryByTestId('pdm-eco-submit-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('api-error-banner')).not.toBeInTheDocument();

    // 2) entityId 의존성: 창이 열린 채로 대상 ID가 바뀌면 결재자와 폼 오류가 비워진다.
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    expect(screen.getByTestId('pdm-eco-submit-error')).toBeInTheDocument();
    await user.click(qaBox());
    expect(qaBox()).toBeChecked();

    await act(async () => controls.setEntityId('eco-2'));
    expect(qaBox()).not.toBeChecked();
    expect(screen.queryByTestId('pdm-eco-submit-error')).not.toBeInTheDocument();

    // 3) sessionEpoch(사용자) 의존성: 창이 열린 채로 사용자가 바뀌면 결재자와 폼 오류가 비워진다.
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    expect(screen.getByTestId('pdm-eco-submit-error')).toBeInTheDocument();
    await user.click(qaBox());
    expect(qaBox()).toBeChecked();

    await act(async () => controls.switchUser('director'));
    await screen.findByTestId('pdm-eco-approver-u-qa');
    expect(qaBox()).not.toBeChecked();
    expect(screen.queryByTestId('pdm-eco-submit-error')).not.toBeInTheDocument();
  });

  it('SUBMIT-ENTITY-01 이전 ECO의 늦은 상신 실패가 다른 ECO의 상신 창에 나타나지 않는다', async () => {
    const eco1 = makeEco('eco-1', 'ECO-1001', '첫째 ECO');
    const eco2 = makeEco('eco-2', 'ECO-1002', '둘째 ECO');
    let releaseEco1Submit!: (res: Response) => void;

    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: 5 })] });
      }
      if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: 5, items: MEMBERS });
      if (req.pathname === `${BASE}/ecos`) return jsonResponse({ scopeVersion: 5, items: [eco1, eco2] });
      if (req.pathname === `${BASE}/ecos/eco-1`) return jsonResponse({ scopeVersion: 5, item: eco1 });
      if (req.pathname === `${BASE}/ecos/eco-2`) return jsonResponse({ scopeVersion: 5, item: eco2 });
      if (req.pathname === `${BASE}/ecos/eco-1/submit` && req.method === 'POST') {
        return new Promise<Response>((resolve) => {
          releaseEco1Submit = resolve;
        });
      }
      if (req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });

    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    const user = userEvent.setup();

    await waitFor(() => expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-eco-submit-btn'));
    await user.click(await screen.findByTestId('pdm-eco-approver-u-qa'));
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    await waitFor(() => expect(releaseEco1Submit).toBeDefined());

    await user.click(screen.getByTestId('pdm-eco-row-eco-2'));
    await waitFor(() => expect(screen.getByTestId('pdm-eco-edit-title')).toHaveValue('둘째 ECO'));
    await user.click(screen.getByTestId('pdm-eco-submit-btn'));
    const modal = await screen.findByTestId('pdm-eco-submit-modal');

    releaseEco1Submit(apiErrorResponse(409, 'INVALID_TRANSITION', '이전 ECO 상신 실패'));
    await settle();

    expect(within(modal).queryByTestId('api-error-banner')).not.toBeInTheDocument();
    expect(modal).not.toHaveTextContent('이전 ECO 상신 실패');
  });
});

describe('useChangeTargets 개정 조회 대상의 유형·ID 격리 보호', () => {
  it('CHANGE-TARGET-01 대상을 바꾸면 이전 대상의 개정이 남지 않고 새 대상의 개정을 불러온다', async () => {
    const eco = makeEco('eco-1', 'ECO-1001', '대상 고르기 ECO');
    const part1 = makePart({ id: 'part-1', number: 'P-1001', name: '첫째 품목' });
    const part2 = makePart({ id: 'part-2', number: 'P-1002', name: '둘째 품목' });
    const rev1 = makeRevision({ revisionId: 'rev-p1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' });
    const rev2 = makeRevision({ revisionId: 'rev-p2', revisionLabel: 'B', iteration: 1, state: 'IN_WORK' });
    let releasePart2Revs!: (res: Response) => void;

    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: 5 })] });
      }
      if (req.pathname === `${BASE}/ecos`) return jsonResponse({ scopeVersion: 5, items: [eco] });
      if (req.pathname === `${BASE}/ecos/eco-1`) return jsonResponse({ scopeVersion: 5, item: eco });
      if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: 5, items: [part1, part2] });
      if (req.pathname === `${BASE}/parts/part-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [rev1] });
      if (req.pathname === `${BASE}/parts/part-2/revisions`) {
        return new Promise<Response>((resolve) => {
          releasePart2Revs = resolve;
        });
      }
      if (req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });

    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    const user = userEvent.setup();

    const entitySelect = await screen.findByTestId('pdm-eco-item-entity');
    await waitFor(() => expect(entitySelect).toBeEnabled());
    await user.selectOptions(entitySelect, 'part-1');

    const toSelect = screen.getByTestId('pdm-eco-item-to');
    await waitFor(() => expect(toSelect).toHaveValue('rev-p1'));
    expect(within(toSelect).getByText(/A\.1/)).toBeInTheDocument();

    await user.selectOptions(entitySelect, 'part-2');
    await waitFor(() => expect(releasePart2Revs).toBeDefined());
    expect(within(toSelect).queryByText(/A\.1/)).not.toBeInTheDocument();

    releasePart2Revs(jsonResponse({ scopeVersion: 5, items: [rev2] }));
    await waitFor(() => expect(toSelect).toHaveValue('rev-p2'));
    expect(within(toSelect).getByText(/B\.1/)).toBeInTheDocument();
    expect(within(toSelect).queryByText(/A\.1/)).not.toBeInTheDocument();
  });

  it('CHANGE-TARGET-02 같은 ID라도 대상 유형이 바뀌면 이전 유형의 개정이 남지 않는다', async () => {
    const partRev: PdmRevisionView = makeRevision({ revisionId: 'rev-part-1', revisionLabel: 'A', iteration: 1 });
    const bomRev: PdmRevisionView = makeRevision({ revisionId: 'rev-bom-1', revisionLabel: 'C', iteration: 2 });
    let releaseBomRevs!: (res: Response) => void;

    installMockFetch((req) => {
      if (req.pathname === `${BASE}/parts`) {
        return jsonResponse({ scopeVersion: 5, items: [makePart({ id: 'shared-1' })] });
      }
      if (req.pathname === `${BASE}/boms`) {
        return jsonResponse({ scopeVersion: 5, items: [makeBomDetail({ id: 'shared-1' })] });
      }
      if (req.pathname === `${BASE}/parts/shared-1/revisions`) {
        return jsonResponse({ scopeVersion: 5, items: [partRev] });
      }
      if (req.pathname === `${BASE}/boms/shared-1/revisions`) {
        return new Promise<Response>((resolve) => {
          releaseBomRevs = resolve;
        });
      }
      return undefined;
    });

    const Probe: React.FC = () => {
      const [entityType, setEntityType] = useState<ChangeEntityType>('PART');
      const { revisionsQuery } = useChangeTargets('scope-1', entityType, 'shared-1');
      return (
        <div>
          <button type="button" data-testid="switch-to-bom" onClick={() => setEntityType('BOM')}>
            BOM으로 전환
          </button>
          <output data-testid="rev-ids">
            {(revisionsQuery.data ?? []).map((rev) => rev.revisionId).join(',')}
          </output>
        </div>
      );
    };

    renderWithProviders(<Probe />);
    const user = userEvent.setup();

    await waitFor(() => expect(screen.getByTestId('rev-ids')).toHaveTextContent('rev-part-1'));

    await user.click(screen.getByTestId('switch-to-bom'));
    await waitFor(() => expect(releaseBomRevs).toBeDefined());
    expect(screen.getByTestId('rev-ids')).toHaveTextContent('');

    releaseBomRevs(jsonResponse({ scopeVersion: 5, items: [bomRev] }));
    await waitFor(() => expect(screen.getByTestId('rev-ids')).toHaveTextContent('rev-bom-1'));
  });
});
