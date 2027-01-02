import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { Revision } from '../src/api/types';
import { FakeBackend, fillRevision, makeProjectState, renderApp, settle } from './lateWriteHarness';

/**
 * 프로젝트 화면의 폼마다: 닫거나 대상, 프로젝트, 사용자를 바꾼 뒤 늦게 온 결과가 새 폼을 건드리지 않고,
 * 저장은 한 번만 나가며, 실패하면 입력과 기준 버전을 지킨다.
 */

let user: UserEvent;
let backend: FakeBackend;

const click = (testId: string) => user.click(screen.getByTestId(testId));
const closeModal = () => user.keyboard('{Escape}');

function makeState(id: string, name: string, version: number) {
  const state = makeProjectState(id, name, version);
  state.members.push({ userId: 'u-pm2', displayName: '정프로 PM', role: 'PM' });
  // 두 산출물 모두 상신할 수 있는 초안을 가진다.
  for (const d of state.deliverables) {
    const draft: Revision = {
      id: `${d.id}-r1`,
      revNo: 1,
      status: 'DRAFT',
      note: null,
      fileName: 'x.pdf',
      sizeBytes: 1,
      sha256: 'a'.repeat(64),
      mimeType: null,
      storageKey: null,
      createdBy: 'u-pm',
      createdAt: '2026-12-22T01:00:00Z',
    };
    d.currentRevision = draft;
    state.revisions[d.id] = [draft];
  }
  // 가짜 서버가 기본으로 다루지 않는 쓰기도 버전을 올리게 한다.
  return Object.assign(state, { owner: [], cancel: [], dependencies: [] });
}

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeState('pa', 'A', 5), makeState('pb', 'B', 3)).install();
});

interface Form {
  name: string;
  tab: string;
  modal: string;
  save: string;
  method: string;
  /** 프로젝트 ID 뒤의 경로. n번째 대상을 저장한다. */
  path: (id: string, n: number) => string;
  /** n번째 대상의 폼을 열고 저장할 수 있게 채운다. */
  open: (id: string, n: number) => Promise<void>;
  /** 결재자를 고르는 폼은 결재자 본인으로 바꾸면 고를 사람이 없다. */
  needsApprover?: boolean;
  /** 새 폼이 열린 뒤에 온 앞선 저장의 실패를 창 뒤의 탭에 바로 알린다. 의존선은 창이 닫힌 뒤에 알리고, 나머지 폼은 알리지 않는다. */
  reportsLate?: boolean;
}

const FORMS: Form[] = [
  {
    name: '작업 등록',
    tab: 'wbs',
    modal: 'task-modal',
    save: 'save-task-btn',
    method: 'POST',
    path: () => '/tasks',
    reportsLate: true,
    open: async (_, n) => {
      await click('open-add-task-btn');
      await user.type(screen.getByTestId('task-title-input'), `새 작업${n}`);
    },
  },
  {
    name: '작업 수정',
    tab: 'wbs',
    modal: 'task-modal',
    save: 'save-task-btn',
    method: 'PATCH',
    path: (id, n) => `/tasks/${id}-t${n}`,
    reportsLate: true,
    open: (id, n) => click(`wbs-edit-${id}-t${n}`),
  },
  {
    name: '의존선 추가',
    tab: 'wbs',
    modal: 'dependency-modal',
    save: 'save-dep-btn',
    method: 'POST',
    path: () => '/dependencies',
    open: async (id, n) => {
      await click('open-add-dependency-btn');
      await user.selectOptions(screen.getByTestId('dep-pred-select'), `${id}-t${n}`);
      await user.selectOptions(screen.getByTestId('dep-succ-select'), `${id}-t${3 - n}`);
    },
  },
  {
    name: '산출물 등록',
    tab: 'deliverables',
    modal: 'deliverable-slot-modal',
    save: 'save-slot-btn',
    method: 'POST',
    path: () => '/deliverables',
    open: async (_, n) => {
      await click('open-create-deliverable-btn');
      await user.type(screen.getByTestId('slot-title-input'), `새 산출물${n}`);
    },
  },
  {
    name: '산출물 수정',
    tab: 'deliverables',
    modal: 'deliverable-slot-modal',
    save: 'save-slot-btn',
    method: 'PATCH',
    path: (id, n) => `/deliverables/${id}-d${n}`,
    open: (id, n) => click(`edit-deliverable-btn-${id}-d${n}`),
  },
  {
    name: '개정 등록',
    tab: 'deliverables',
    modal: 'revision-create-modal',
    save: 'save-revision-btn',
    method: 'POST',
    path: (id, n) => `/deliverables/${id}-d${n}/revisions`,
    open: async (id, n) => {
      await click(`new-revision-btn-${id}-d${n}`);
      await fillRevision(user);
    },
  },
  {
    name: '개정 상신',
    tab: 'deliverables',
    modal: 'submit-revision-modal',
    save: 'confirm-submit-revision-btn',
    method: 'POST',
    path: (id, n) => `/deliverables/${id}-d${n}/revisions/${id}-d${n}-r1/submit`,
    needsApprover: true,
    open: async (id, n) => {
      await click(`submit-revision-btn-${id}-d${n}`);
      const approver = screen.queryByTestId('rev-approver-checkbox-u-qa');
      if (approver) await user.click(approver);
    },
  },
  {
    name: '티켓 등록',
    tab: 'tickets',
    modal: 'ticket-modal',
    save: 'save-ticket-btn',
    method: 'POST',
    path: () => '/tickets',
    open: async (_, n) => {
      await click('open-create-ticket-btn');
      await user.type(screen.getByTestId('ticket-title-input'), `새 티켓${n}`);
    },
  },
  {
    name: '티켓 수정',
    tab: 'tickets',
    modal: 'ticket-modal',
    save: 'save-ticket-btn',
    method: 'PATCH',
    path: (id, n) => `/tickets/${id}-k${n}`,
    open: (id, n) => click(`edit-ticket-btn-${id}-k${n}`),
  },
  {
    name: '게이트 예정일 변경',
    tab: 'gates',
    modal: 'gate-due-date-modal',
    save: 'save-gate-due-btn',
    method: 'PATCH',
    path: (id) => `/gates/${id}-g`,
    open: () => click('edit-gate-due-btn-PLAN'),
  },
  {
    name: '게이트 상신',
    tab: 'gates',
    modal: 'submit-gate-modal',
    save: 'confirm-submit-gate-btn',
    method: 'POST',
    path: (id) => `/gates/${id}-g/submit`,
    needsApprover: true,
    open: async () => {
      await click('open-submit-gate-btn-PLAN');
      const approver = screen.queryByTestId('gate-approver-checkbox-u-qa');
      if (approver) await user.click(approver);
    },
  },
];

const exact = (path: string) => new RegExp(`^${path}$`);
const holdSave = (form: Form, n = 1) => backend.hold(form.method, exact(`/projects/pa${form.path('pa', n)}`));

/** 폼에 보이는 글자와 입력값. 선택지는 목록을 다시 읽으면 늘 수 있어 고른 값만 본다. */
function contents(testId: string): string {
  const modal = screen.getByTestId(testId);
  const fields = [...modal.querySelectorAll<HTMLInputElement>('input, select, textarea')].map((el) =>
    el.type === 'checkbox' ? String(el.checked) : el.value,
  );
  const copy = modal.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('option').forEach((option) => option.remove());
  return `${copy.textContent}|${fields.join('|')}`;
}

/** 앞선 저장의 실패는 새 폼 안에는 없고, 알리는 폼이면 창 뒤의 탭에만 한 번 있다. */
function expectEarlierFailure(form: Form, outcome: string) {
  const reported = form.reportsLate && outcome === '실패';
  expect(screen.queryAllByText(/앞선 저장 실패/)).toHaveLength(reported ? 1 : 0);
  if (reported) expect(screen.getByTestId('wbs-late-failure')).toHaveTextContent('앞선 저장 실패');
  expect(within(screen.getByTestId(form.modal)).queryByText(/앞선 저장 실패/)).not.toBeInTheDocument();
}

async function openTab(tab: string) {
  const app = renderApp(`/projects/pa?tab=${tab}`);
  await screen.findByTestId('project-detail-page');
  await settle();
  return app;
}

describe.each(FORMS)('$name 폼', (form) => {
  it.each(['성공', '실패'])('닫고 새로 연 폼은 앞선 저장의 늦은 %s에 바뀌지 않고, 스스로 저장할 수 있다', async (outcome) => {
    const held = holdSave(form);
    await openTab(form.tab);
    await form.open('pa', 1);
    await click(form.save);
    expect(held.arrived()).toBe(true);
    await closeModal();
    expect(screen.queryByTestId(form.modal)).not.toBeInTheDocument();
    await form.open('pa', 2);
    expect(screen.getByTestId(form.save)).toBeEnabled();
    const shown = contents(form.modal);

    if (outcome === '성공') await held.succeed();
    else await held.fail(500, 'INTERNAL_ERROR', '앞선 저장 실패');
    await settle();
    expect(contents(form.modal)).toBe(shown);
    expectEarlierFailure(form, outcome);
    expect(screen.getByTestId(form.save)).toBeEnabled();

    // 폼은 열 때의 버전으로 저장한다. 앞선 저장이 성공했으면 충돌이다.
    await click(form.save);
    await settle();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
    if (outcome === '성공') {
      expect(within(screen.getByTestId(form.modal)).getByTestId('stale-version-banner')).toBeInTheDocument();
    } else {
      expect(screen.queryByTestId(form.modal)).not.toBeInTheDocument();
    }
  });

  it.each(['성공', '실패'])('새 폼을 저장하는 동안 앞선 저장이 %s해도 새 폼은 계속 누를 수 없다', async (outcome) => {
    const first = holdSave(form);
    await openTab(form.tab);
    await form.open('pa', 1);
    await click(form.save);
    await closeModal();
    await form.open('pa', 2);
    const second = holdSave(form, 2);
    await click(form.save);
    expect(second.arrived()).toBe(true);
    if (outcome === '성공') await first.succeed();
    else await first.fail(500, 'INTERNAL_ERROR', '앞선 저장 실패');
    await settle();
    expect(screen.getByTestId(form.save)).toBeDisabled();
    expectEarlierFailure(form, outcome);
    // 새 폼이 열려 있어도 앞선 저장이 올린 버전은 프로젝트에 반영한다.
    expect(screen.getByTestId('project-header-version')).toHaveTextContent(outcome === '성공' ? 'v6' : 'v5');
    await second.fail(500, 'INTERNAL_ERROR', '새 폼의 실패');
    expect(within(screen.getByTestId(form.modal)).getByText(/새 폼의 실패/)).toBeInTheDocument();
    expect(screen.getByTestId(form.save)).toBeEnabled();
  });

  it('닫은 채로 있으면 늦은 실패를 탭에 알린다', async () => {
    const held = holdSave(form);
    await openTab(form.tab);
    await form.open('pa', 1);
    await click(form.save);
    await closeModal();
    await held.fail(500, 'INTERNAL_ERROR', '닫은 뒤 실패');
    expect(screen.getByText(/닫은 뒤 실패/)).toBeInTheDocument();
    expect(screen.queryByTestId(form.modal)).not.toBeInTheDocument();
  });

  it('두 번 눌러도 한 번만 보내고, 끝날 때까지 누를 수 없다', async () => {
    const held = holdSave(form);
    await openTab(form.tab);
    await form.open('pa', 1);
    await user.dblClick(screen.getByTestId(form.save));
    expect(screen.getByTestId(form.save)).toBeDisabled();
    const field = within(screen.getByTestId(form.modal)).queryAllByRole('textbox').find((el) => el.tagName === 'INPUT');
    if (field && !(field as HTMLInputElement).disabled) await user.type(field, '{Enter}');
    expect(backend.writes()).toHaveLength(1);
    await held.succeed();
    await settle();
    expect(screen.queryByTestId(form.modal)).not.toBeInTheDocument();
    expect(backend.writes()).toHaveLength(1);
  });

  it('실패하면 이유를 보이고 입력을 지키며, 같은 버전으로 다시 저장할 수 있다', async () => {
    const held = holdSave(form);
    await openTab(form.tab);
    await form.open('pa', 1);
    const shown = contents(form.modal).split('|').slice(1);
    await click(form.save);
    await held.fail(500, 'INTERNAL_ERROR', '저장 실패');
    expect(within(screen.getByTestId(form.modal)).getByText(/저장 실패/)).toBeInTheDocument();
    expect(contents(form.modal).split('|').slice(1)).toEqual(shown);

    await click(form.save);
    await settle();
    expect(screen.queryByText(/저장 실패/)).not.toBeInTheDocument();
    expect(screen.queryByTestId(form.modal)).not.toBeInTheDocument();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
  });

  it.each([
    ['프로젝트', '성공'],
    ['프로젝트', '실패'],
    ['사용자', '성공'],
    ['사용자', '실패'],
  ])('%s를 바꾸고 연 폼은 이전 화면의 늦은 %s에 바뀌지 않는다', async (kind, outcome) => {
    const held = holdSave(form);
    const app = await openTab(form.tab);
    await form.open('pa', 1);
    await click(form.save);
    await closeModal();
    if (kind === '프로젝트') await app.go(`/projects/pb?tab=${form.tab}`);
    else await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await screen.findByTestId('project-detail-page');
    await settle();
    await form.open(kind === '프로젝트' ? 'pb' : 'pa', 2);
    const shown = contents(form.modal);
    const before = backend.calls.length;

    if (outcome === '성공') await held.succeed();
    else await held.fail(500, 'INTERNAL_ERROR', '이전 화면의 실패');
    await settle();
    expect(contents(form.modal)).toBe(shown);
    expect(screen.queryByText(/이전 화면의 실패/)).not.toBeInTheDocument();
    if (!(form.needsApprover && kind === '사용자')) expect(screen.getByTestId(form.save)).toBeEnabled();
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
    // 이전 화면의 저장이 새 화면의 프로젝트를 다시 읽게 하지 않는다.
    expect(backend.calls.slice(before).filter((c) => /^\/projects\/p[ab]$/.test(c.path))).toEqual([]);
  });
});

describe('개요의 저장', () => {
  it('기본 정보: 두 번 눌러도 한 번만 보내고, 저장하는 사이의 입력을 지킨다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa'));
    await openTab('overview');
    const name = screen.getByTestId('overview-project-name');
    await user.type(name, '1');
    await user.dblClick(screen.getByTestId('save-project-meta-btn'));
    expect(screen.getByTestId('save-project-meta-btn')).toBeDisabled();
    await user.type(name, '2{Enter}');
    await held.succeed();
    await settle();
    expect(backend.writes()).toHaveLength(1);
    expect(name).toHaveValue('A12');
    expect(screen.getByTestId('save-project-meta-btn')).toBeEnabled();
    expect(screen.getByTestId('project-header-version')).toHaveTextContent('v6');
  });

  it('프로젝트 취소: 닫았다 다시 열어도 끝날 때까지 누를 수 없고, 실패는 다시 연 폼에 보인다', async () => {
    const held = backend.hold('POST', exact('/projects/pa/cancel'));
    await openTab('overview');
    await click('open-cancel-project-btn');
    await user.type(screen.getByTestId('cancel-reason-input'), '중단');
    await user.dblClick(screen.getByTestId('confirm-cancel-project-btn'));
    await closeModal();
    await click('open-cancel-project-btn');
    expect(screen.getByTestId('confirm-cancel-project-btn')).toBeDisabled();
    expect(screen.getByTestId('cancel-reason-input')).toHaveValue('중단');
    await held.fail(500, 'INTERNAL_ERROR', '취소 실패');
    expect(screen.getAllByText(/취소 실패/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('confirm-cancel-project-btn')).toBeEnabled();
    expect(backend.writes()).toHaveLength(1);

    await click('confirm-cancel-project-btn');
    await settle();
    expect(screen.queryByTestId('cancel-project-modal')).not.toBeInTheDocument();
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"5"']);
  });

  it.each(['성공', '실패'])('소유자 변경: 저장하는 동안 멤버의 다른 버튼도 막고, %s하면 창을 닫는다', async (outcome) => {
    const held = backend.hold('PUT', exact('/projects/pa/owner'));
    await openTab('overview');
    await click('member-make-owner-u-pm2');
    await user.dblClick(screen.getByTestId('project-owner-change-submit'));
    expect(screen.getByTestId('project-owner-change-submit')).toBeDisabled();
    await closeModal();
    expect(screen.getByTestId('member-make-owner-u-pm2')).toBeDisabled();
    expect(screen.getByTestId('member-role-select-u-qa')).toBeDisabled();
    if (outcome === '성공') await held.succeed();
    else await held.fail(500, 'INTERNAL_ERROR', '소유자 변경 실패');
    await settle();
    expect(screen.queryByTestId('project-owner-change-modal')).not.toBeInTheDocument();
    expect(screen.queryAllByText(/소유자 변경 실패/)).toHaveLength(outcome === '성공' ? 0 : 1);
    expect(screen.getByTestId('member-make-owner-u-pm2')).toBeEnabled();
    expect(backend.writes()).toHaveLength(1);
  });

  it('멤버 추가가 실패하면 고른 사용자를 지키고, 성공하면 비운다', async () => {
    backend.projects.pa.members = backend.projects.pa.members.filter((m) => m.userId !== 'u-qa');
    const held = backend.hold('PUT', exact('/projects/pa/members/u-qa'));
    await openTab('overview');
    await user.selectOptions(screen.getByTestId('member-add-user-select'), 'u-qa');
    await user.dblClick(screen.getByTestId('member-add-btn'));
    await held.fail(500, 'INTERNAL_ERROR', '추가 실패');
    expect(screen.getByText(/추가 실패/)).toBeInTheDocument();
    expect(screen.getByTestId('member-add-user-select')).toHaveValue('u-qa');
    await click('member-add-btn');
    await screen.findByTestId('member-row-u-qa');
    await settle();
    expect(screen.queryByText(/추가 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId('member-add-user-select')).toHaveValue('');
    expect(backend.writes()).toHaveLength(2);
  });
});

describe('티켓 빠른 변경 오류 격리 및 수정 창 배치', () => {
  it('행 빠른 변경의 늦은 실패가 새로 연 티켓 모달 안에 나타나지 않는다', async () => {
    const held = backend.hold('PATCH', exact('/projects/pa/tickets/pa-k1'));
    await openTab('tickets');

    // 행 빠른 변경(차단 토글) 시작 -> 완료 전 티켓 수정 모달 열기
    await click('toggle-blocking-btn-pa-k1');
    expect(held.arrived()).toBe(true);
    await click('edit-ticket-btn-pa-k2');
    const modal = screen.getByTestId('ticket-modal');
    expect(modal).toBeInTheDocument();

    // 담당자 칸은 2열 배치로 (비활성) 표기가 잘리지 않도록 충분한 폭을 가진다.
    const ownerGrid = screen.getByTestId('ticket-owner-select').parentElement!.parentElement!;
    expect(ownerGrid.className).toContain('sm:grid-cols-2');
    expect(ownerGrid.className).not.toContain('sm:grid-cols-3');

    await held.fail(500, 'INTERNAL_ERROR', '빠른 변경 늦은 실패');
    await settle();

    // 모달 안에는 빠른 변경 오류가 나타나지 않고, 모달 밖 탭 상단에만 남는다.
    expect(within(modal).queryByText(/빠른 변경 늦은 실패/)).not.toBeInTheDocument();
    expect(screen.getByText(/빠른 변경 늦은 실패/)).toBeInTheDocument();
  });
});

describe('프로젝트 생성 폼', () => {
  const openForm = async (code: string) => {
    await click('open-create-project-btn');
    await user.clear(screen.getByTestId('create-project-code'));
    await user.type(screen.getByTestId('create-project-code'), code);
    await user.clear(screen.getByTestId('create-project-name'));
    await user.type(screen.getByTestId('create-project-name'), `${code} 이름`);
  };
  const start = async () => {
    const app = renderApp('/projects');
    await screen.findByTestId('open-create-project-btn');
    await settle();
    return app;
  };

  it('두 번 눌러도 한 번만 만들고, 만든 프로젝트로 옮긴다', async () => {
    const held = backend.hold('POST', exact('/projects'));
    const app = await start();
    await openForm('N1');
    await user.dblClick(screen.getByTestId('submit-create-project-btn'));
    expect(screen.getByTestId('submit-create-project-btn')).toBeDisabled();
    await held.succeed();
    await waitFor(() => expect(app.path()).toBe('/projects/p-new'));
    expect(backend.writes()).toHaveLength(1);
  });

  it.each(['성공', '실패'])('닫고 새로 연 폼은 앞선 생성의 늦은 %s에 바뀌지 않는다', async (outcome) => {
    const held = backend.hold('POST', exact('/projects'));
    const app = await start();
    await openForm('N1');
    await click('submit-create-project-btn');
    await closeModal();
    await openForm('N2');
    const shown = contents('create-project-modal');
    const lists = () => backend.calls.filter((c) => c.method === 'GET' && c.path === '/projects').length;
    const before = lists();
    if (outcome === '성공') await held.succeed();
    else await held.fail(500, 'INTERNAL_ERROR', '앞선 생성 실패');
    await settle();
    expect(app.path()).toBe('/projects');
    expect(contents('create-project-modal')).toBe(shown);
    expect(screen.queryByText(/앞선 생성 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId('submit-create-project-btn')).toBeEnabled();
    // 성공했으면 상단과 화면의 목록을 모두 다시 읽는다.
    expect(lists() - before).toBe(outcome === '성공' ? 2 : 0);
  });

  it('닫은 뒤의 늦은 실패는 어디에도 알리지 않고, 열린 폼의 실패는 입력과 함께 보인다', async () => {
    const first = backend.hold('POST', exact('/projects'));
    await start();
    await openForm('N1');
    await click('submit-create-project-btn');
    await closeModal();
    await first.fail(500, 'INTERNAL_ERROR', '닫은 뒤 실패');
    expect(screen.queryByText(/닫은 뒤 실패/)).not.toBeInTheDocument();

    const second = backend.hold('POST', exact('/projects'));
    await openForm('N2');
    await click('submit-create-project-btn');
    await second.fail(409, 'DUPLICATE', '중복 코드');
    expect(within(screen.getByTestId('create-project-modal')).getByText(/중복 코드/)).toBeInTheDocument();
    expect(screen.getByTestId('create-project-code')).toHaveValue('N2');
    expect(screen.getByTestId('submit-create-project-btn')).toBeEnabled();
  });
});
