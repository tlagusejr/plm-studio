import { beforeEach, describe, expect, it } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { jsonResponse } from './httpMocks';
import { FakeBackend, fillRevision, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 보던 목록을 더 볼 수 없게 되면 앞서 읽은 행을 남기지 않는다. 일시적인 실패에는 남긴다(failedReads). */

let user: UserEvent;
let backend: FakeBackend;
const only = (path: string) => new RegExp(`^${path}$`);

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
});

const LISTS = [
  {
    name: '산출물 탭', at: '/projects/pa?tab=deliverables', read: '/projects/pa/deliverables', root: 'deliverables-tab', row: 'deliverable-row-pa-d1',
    edit: 'edit-deliverable-btn-pa-d1', create: 'open-create-deliverable-btn', title: 'slot-title-input', modal: 'deliverable-slot-modal',
    failed: '산출물 목록을 불러오지 못했습니다.',
  },
  {
    name: '티켓 탭', at: '/projects/pa?tab=tickets', read: '/projects/pa/tickets', root: 'tickets-panel', row: 'ticket-row-pa-k1',
    edit: 'edit-ticket-btn-pa-k1', create: 'open-create-ticket-btn', title: 'ticket-title-input', modal: 'ticket-modal',
    failed: '이슈/리스크 목록을 불러오지 못했습니다.',
  },
  {
    name: '티켓 메뉴', at: '/tickets?projectId=pa', read: '/projects/pa/tickets', root: 'tickets-panel', row: 'ticket-row-pa-k1',
    edit: 'edit-ticket-btn-pa-k1', create: 'open-create-ticket-btn', title: 'ticket-title-input', modal: 'ticket-modal',
    failed: '이슈/리스크 목록을 불러오지 못했습니다.',
  },
];

describe.each(LISTS)('$name', ({ at, read, root, row, edit, create, title, modal, failed }) => {
  const refreshButton = () => within(screen.getByTestId(root)).getByRole('button', { name: '새로고침' });
  const refresh = async () => {
    const held = backend.hold('GET', only(read));
    await user.click(refreshButton());
    return held;
  };
  /** 창을 연 채로 그 뒤의 목록을 다시 읽는다. 다른 곳의 저장으로 프로젝트 버전이 올랐을 때와 같다. */
  const refreshBehind = async (opener: string) => {
    const button = refreshButton();
    await user.click(screen.getByTestId(opener));
    const held = backend.hold('GET', only(read));
    act(() => button.click());
    await settle();
    return held;
  };
  beforeEach(async () => {
    renderApp(at);
    await screen.findByTestId(row);
    await settle();
  });

  it.each([401, 403, 404])('나중 조회가 %i로 거절되면 행을 지우고, 이어진 일시적인 실패에도 되살리지 않는다', async (status) => {
    await (await refresh()).fail(status, 'REFUSED', '볼 수 없습니다');
    expect(screen.queryByTestId(row)).not.toBeInTheDocument();
    expect(screen.getByText(failed)).toBeInTheDocument();
    // 저장한 적이 없으므로 저장했다고도 하지 않는다.
    expect(screen.queryByTestId('saved-unread-notice')).not.toBeInTheDocument();

    await (await refresh()).fail(503, 'INTERNAL_ERROR', '잠시 실패');
    expect(screen.queryByTestId(row)).not.toBeInTheDocument();

    await user.click(refreshButton());
    await settle();
    expect(screen.getByTestId(row)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
  });

  it('버전이 오른 뒤에 거절돼도 저장했다고 하지 않는다', async () => {
    backend.projects.pa.project.projectVersion = 7;
    await user.click(refreshButton());
    await settle();
    await (await refresh()).fail(403, 'FORBIDDEN', '볼 수 없습니다');
    expect(screen.queryByTestId(row)).not.toBeInTheDocument();
    expect(screen.queryByTestId('saved-unread-notice')).not.toBeInTheDocument();
  });

  it('거절되면 행에서 연 창을 닫고 새로고침으로 초점을 옮긴다', async () => {
    const held = await refreshBehind(edit);
    expect(screen.getByTestId(modal)).toBeInTheDocument();
    await held.fail(403, 'FORBIDDEN', '볼 수 없습니다');
    await settle();
    expect(screen.queryByTestId(modal)).not.toBeInTheDocument();
    expect(refreshButton()).toHaveFocus();
  });

  it('새로 등록하던 창은 행의 내용이 아니므로 남긴다', async () => {
    const held = await refreshBehind(create);
    await user.type(screen.getByTestId(title), '쓰던 제목');
    await held.fail(403, 'FORBIDDEN', '볼 수 없습니다');
    expect(screen.getByTestId(title)).toHaveValue('쓰던 제목');
  });
});

it.each(['개정 등록', '상신'])('산출물 목록이 거절되면 행에서 연 %s 창을 닫고 새로고침으로 초점을 옮긴다', async (kind) => {
  renderApp('/projects/pa?tab=deliverables');
  await user.click(await screen.findByTestId('new-revision-btn-pa-d1'));
  if (kind === '상신') {
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await settle();
    await user.click(screen.getByTestId('submit-revision-btn-pa-d1'));
  }
  await settle();
  const modal = kind === '상신' ? 'submit-revision-modal' : 'revision-create-modal';
  expect(screen.getByTestId(modal)).toBeInTheDocument();
  const refresh = within(screen.getByTestId('deliverables-tab')).getByText('새로고침').closest('button')!;
  const held = backend.hold('GET', only('/projects/pa/deliverables'));
  act(() => refresh.click());
  await settle();
  await held.fail(403, 'FORBIDDEN', '볼 수 없습니다');
  await settle();
  expect(screen.queryByTestId(modal)).not.toBeInTheDocument();
  expect(refresh).toHaveFocus();
});

describe('개요', () => {
  const LINK = {
    id: 'l-1', relation: 'GATE_TARGET', pinPolicy: 'PINNED',
    source: { module: 'PMS', entityType: 'GATE', entityId: 'pa-g' }, target: { module: 'PDM', entityType: 'PART', entityId: 'part-1' },
  };
  const AUDIT = {
    id: 'a-1', occurredAt: '2026-12-22T01:00:00Z', actorId: 'u-pm', action: 'FIRST_ACTION', beforeState: null, afterState: null, traceId: 't-1',
    subjectRef: { module: 'PMS', entityType: 'PROJECT', entityId: 'pa', revisionId: null },
  };
  const SIDES = [
    { name: '감사 기록', path: 'audit', item: AUDIT, text: 'FIRST_ACTION', failed: '감사 기록을 불러오지 못했습니다.' },
    { name: 'PDM 연결', path: 'links', item: LINK, text: 'GATE_TARGET', failed: 'PDM 연결을 불러오지 못했습니다.' },
  ];
  describe.each(SIDES)('$name', ({ path, item, text, failed }) => {
    const change = async (status: number) => {
      const held = backend.hold('GET', only(`/projects/pa/${path}`));
      await user.type(screen.getByTestId('overview-project-name'), '!');
      await user.click(screen.getByTestId('save-project-meta-btn'));
      await settle();
      await held.fail(status, 'FAILED', '읽지 못함');
      await settle();
    };
    beforeEach(async () => {
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await inner(input, init);
        if (!String(input).endsWith(`/projects/pa/${path}`) || !res.ok) return res;
        return jsonResponse({ ...(await res.json()), items: [item] });
      }) as typeof fetch;
      renderApp('/projects/pa?tab=overview');
      await screen.findByText(text);
      await settle();
    });

    it.each([401, 403, 404])('나중 조회가 %i로 거절되면 앞선 내용을 지운다', async (status) => {
      await change(status);
      expect(screen.queryByText(text)).not.toBeInTheDocument();
      expect(screen.getByText(failed)).toBeInTheDocument();
    });

    it('일시적인 실패에는 앞선 내용이 남는다', async () => {
      await change(503);
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByText(failed)).not.toBeInTheDocument();
    });
  });
});
