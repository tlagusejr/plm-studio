import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { SessionProvider } from '../src/context/SessionContext';
import type { Gate, GateBaseline, Project, User } from '../src/api/types';

const PM_USER: User = { id: 'u-pm', login: 'pm', displayName: '박프로 PM', systemRole: 'USER' };
const DIRECTOR: User = { id: 'u-director', login: 'director', displayName: '최이사', systemRole: 'USER' };

const PROJECT: Project = {
  id: 'p-1',
  code: 'NPD-001',
  name: '전동 구동 모듈',
  ownerId: 'u-pm',
  status: 'ACTIVE',
  currentStage: 'DESIGN',
  progress: 50,
  startDate: '2027-01-01',
  endDate: '2027-06-30',
  myRole: 'PM',
  projectVersion: 8,
};

const GATE: Gate = {
  id: 'g-plan',
  seq: 1,
  stage: 'PLAN',
  status: 'PASSED',
  dueDate: '2027-02-15',
  activeRequestId: null,
  passedAt: '2027-01-20T05:00:00Z',
  baselineId: 'base-1',
  violations: [],
};

const GATES: Gate[] = [
  GATE,
  { ...GATE, id: 'g-design', seq: 2, stage: 'DESIGN', status: 'OPEN', passedAt: null, baselineId: null },
];

const BASELINE: GateBaseline = {
  projectVersion: 8,
  baselineId: 'base-1',
  gateId: 'g-plan',
  createdBy: 'u-director',
  createdAt: '2027-01-20T05:00:00Z',
  items: [
    {
      ref: { module: 'PDM', entityType: 'PART', entityId: 'part-77', revisionId: 'part-rev-3' },
      name: null,
      revisionLabel: null,
    },
    {
      ref: { module: 'PMS', entityType: 'DELIVERABLE', entityId: 'deliv-1', revisionId: 'rev-2' },
      name: '요구사항서',
      revisionLabel: 'v2',
    },
  ],
};

const BASELINE_URL = '/api/v1/projects/p-1/gates/g-plan/baseline';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('통과한 게이트의 기준선 보기', () => {
  let baselineResponses: Array<() => Promise<Response>>;
  let baselineCalls: number;

  beforeEach(() => {
    baselineCalls = 0;
    baselineResponses = [() => Promise.resolve(jsonResponse(BASELINE))];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith(BASELINE_URL)) {
        const next = baselineResponses[Math.min(baselineCalls, baselineResponses.length - 1)];
        baselineCalls += 1;
        return next();
      }
      if (url.endsWith('/api/v1/demo/users')) return Promise.resolve(jsonResponse({ items: [PM_USER, DIRECTOR] }));
      if (url.endsWith('/api/v1/me')) return Promise.resolve(jsonResponse(PM_USER));
      if (url.endsWith('/api/v1/projects')) return Promise.resolve(jsonResponse({ items: [PROJECT] }));
      if (url.endsWith('/api/v1/projects/p-1')) return Promise.resolve(jsonResponse(PROJECT));
      if (url.endsWith('/api/v1/projects/p-1/gates')) return Promise.resolve(jsonResponse({ projectVersion: 8, items: GATES }));
      return Promise.resolve(jsonResponse({ projectVersion: 8, items: [] }));
    });
  });

  async function openGates() {
    render(
      <MemoryRouter initialEntries={['/projects/p-1?tab=gates']}>
        <SessionProvider initialLogin="pm">
          <AppRoutes />
        </SessionProvider>
      </MemoryRouter>,
    );
    return within(await screen.findByTestId('gate-card-PLAN'));
  }

  it('펼칠 때 만든 사람과 고정된 개정을 보여 주고, 다시 펼쳐도 한 번만 읽는다', async () => {
    const user = userEvent.setup();
    const card = await openGates();
    const toggle = card.getByRole('button', { name: '기획 (PLAN) 고정된 항목 보기' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(baselineCalls).toBe(0);

    await user.click(toggle);

    const list = await card.findByRole('list', { name: '기획 (PLAN) 기준선 항목' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(card.getByText(/최이사/)).toBeInTheDocument();
    const deliverable = within(within(list).getByText('요구사항서').closest('li')!);
    expect(deliverable.getByText('산출물')).toBeInTheDocument();
    expect(deliverable.getByText('고정 개정 v2')).toBeInTheDocument();

    await user.click(toggle);
    expect(card.queryByRole('list', { name: '기획 (PLAN) 기준선 항목' })).not.toBeInTheDocument();
    await user.click(toggle);
    expect(card.getByRole('list', { name: '기획 (PLAN) 기준선 항목' })).toBeInTheDocument();
    expect(baselineCalls).toBe(1);
  });

  it('모르는 유형의 항목은 유형과 ID로 보여 준다', async () => {
    const user = userEvent.setup();
    const card = await openGates();

    await user.click(card.getByRole('button', { name: /고정된 항목 보기/ }));

    const unknown = within((await card.findByText('part-77')).closest('li')!);
    expect(unknown.getByText('PDM/PART')).toBeInTheDocument();
    expect(unknown.getByText('고정 개정 part-rev-3')).toBeInTheDocument();
  });

  it('불러오지 못하면 이유를 알리고 다시 시도할 수 있다', async () => {
    const user = userEvent.setup();
    baselineResponses = [
      () => Promise.resolve(jsonResponse({ code: 'INTERNAL_ERROR', message: '서버 오류', traceId: 't-1', violations: [] }, 500)),
      () => Promise.resolve(jsonResponse(BASELINE)),
    ];
    const card = await openGates();
    await user.click(card.getByRole('button', { name: /고정된 항목 보기/ }));
    expect(await card.findByRole('alert')).toHaveTextContent('서버 오류');

    await user.click(card.getByRole('button', { name: '다시 시도' }));

    expect(await card.findByText('요구사항서')).toBeInTheDocument();
    expect(card.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('조회 응답의 버전이 더 새것이면 화면에 알린다', async () => {
    const user = userEvent.setup();
    baselineResponses = [() => Promise.resolve(jsonResponse({ ...BASELINE, projectVersion: 9 }))];
    const card = await openGates();
    expect(screen.queryByText('v9')).not.toBeInTheDocument();

    await user.click(card.getByRole('button', { name: /고정된 항목 보기/ }));

    expect(await screen.findByText('v9')).toBeInTheDocument();
    expect(await card.findByText('요구사항서')).toBeInTheDocument();
  });

  it('통과하지 않은 게이트에는 버튼이 없다', async () => {
    await openGates();

    expect(within(screen.getByTestId('gate-card-DESIGN')).queryByRole('button', { name: /고정된 항목/ })).not.toBeInTheDocument();
  });
});
