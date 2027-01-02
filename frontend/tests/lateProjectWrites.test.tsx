import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, fillRevision, makeProjectState, renderApp, settle, type RenderedApp } from './lateWriteHarness';

let user: UserEvent;
let backend: FakeBackend;

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 3)).install();
});

const version = () => screen.getByTestId('project-header-version');
const closeModal = () => user.keyboard('{Escape}');

async function setText(testId: string, value: string) {
  const el = await screen.findByTestId(testId);
  await user.clear(el);
  await user.type(el, value);
}

async function openProject(id: string, tab: string): Promise<RenderedApp> {
  const app = renderApp(`/projects/${id}?tab=${tab}`);
  await screen.findByTestId('project-detail-page');
  await settle();
  return app;
}

async function expectProjectB() {
  expect(await screen.findByRole('heading', { level: 1, name: 'B' })).toBeInTheDocument();
  expect(version()).toHaveTextContent('v3');
  expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
}

describe('CDX-R2-03: late writes from project A must not disturb project B', () => {
  it('keeps B and its projectVersion when the PATCH of A completes after B is shown', async () => {
    const held = backend.hold('PATCH', /^\/projects\/pa$/);
    const app = await openProject('pa', 'overview');
    await setText('overview-project-name', 'A 수정');
    await user.click(screen.getByTestId('save-project-meta-btn'));

    await app.go('/projects/pb?tab=overview');
    await expectProjectB();
    await setText('overview-project-name', 'B 입력 중');
    await held.succeed();

    await expectProjectB();
    expect(screen.getByTestId('overview-project-name')).toHaveValue('B 입력 중');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v4'));
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pb', ifMatch: '"3"' });
  });

  // Every tab reports completion through the parent's reload callback, so exercise it from each one.
  const tabWrites: Array<{ tab: string; method: string; path: RegExp; write: () => Promise<void> }> = [
    {
      tab: 'overview',
      method: 'PATCH',
      path: /^\/projects\/pa$/,
      write: async () => user.click(screen.getByTestId('save-project-meta-btn')),
    },
    {
      tab: 'gates',
      method: 'POST',
      path: /\/gates\/pa-g\/submit$/,
      write: async () => {
        await user.click(screen.getByTestId('open-submit-gate-btn-PLAN'));
        await user.click(screen.getByTestId('gate-approver-checkbox-u-qa'));
        await user.click(screen.getByTestId('confirm-submit-gate-btn'));
      },
    },
    {
      tab: 'wbs',
      method: 'DELETE',
      path: /\/tasks\/pa-t1$/,
      write: async () => {
        await user.click(screen.getByTestId('wbs-delete-pa-t1'));
        await user.click(screen.getByTestId('confirm-delete-task-btn'));
      },
    },
    {
      tab: 'deliverables',
      method: 'PATCH',
      path: /\/deliverables\/pa-d1$/,
      write: async () => {
        await user.click(screen.getByTestId('edit-deliverable-btn-pa-d1'));
        await user.click(screen.getByTestId('save-slot-btn'));
      },
    },
    {
      tab: 'tickets',
      method: 'PATCH',
      path: /\/tickets\/pa-k1$/,
      write: async () => user.click(screen.getByTestId('toggle-blocking-btn-pa-k1')),
    },
  ];

  it.each(tabWrites)('$tab: a late write of A does not cancel the load of B in progress', async (t) => {
    const held = backend.hold(t.method, t.path);
    const app = await openProject('pa', t.tab);
    await t.write();
    expect(held.arrived()).toBe(true);

    const slowB = backend.hold('GET', /^\/projects\/pb$/);
    await app.go(`/projects/pb?tab=${t.tab}`);
    await waitFor(() => expect(slowB.arrived()).toBe(true));
    await held.succeed();
    await slowB.succeed();
    await expectProjectB();
  });

  it('a late auxiliary GET of A does not raise the remote-change banner on B', async () => {
    const app = await openProject('pa', 'wbs');
    const slowWbs = backend.hold('GET', /^\/projects\/pa\/wbs$/);
    await user.click(within(screen.getByTestId('wbs-tab')).getByRole('button', { name: /새로고침/ }));
    backend.projects.pa.project.projectVersion = 9;
    await app.go('/projects/pb?tab=wbs');
    await expectProjectB();
    await slowWbs.succeed();
    await expectProjectB();
  });

  it('switching user on the same project ignores the previous user\'s late write', async () => {
    const held = backend.hold('PATCH', /^\/projects\/pa$/);
    await openProject('pa', 'overview');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    await screen.findByTestId('project-detail-page');
    await settle();
    await setText('overview-project-name', '새 사용자 입력');
    const reads = () => backend.calls.filter((c) => c.path === '/projects/pa' && c.method === 'GET').length;
    const before = reads();
    await held.succeed();
    expect(reads()).toBe(before);
    expect(screen.getByTestId('overview-project-name')).toHaveValue('새 사용자 입력');
  });
});

describe('OPS-R2-01: one user\'s own writes refresh every tab snapshot together', () => {
  it('submits the gate with the new version right after an overview save', async () => {
    await openProject('pa', 'overview');
    await setText('overview-project-name', 'A 수정');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v6'));

    await user.click(screen.getByTestId('project-tab-gates'));
    await user.click(await screen.findByTestId('open-submit-gate-btn-PLAN'));
    await user.click(screen.getByTestId('gate-approver-checkbox-u-qa'));
    await user.click(screen.getByTestId('confirm-submit-gate-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"']);
    expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
  });

  it('leaves no remote-change banner after registering and submitting a revision', async () => {
    await openProject('pa', 'deliverables');
    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await screen.findByTestId('revision-item-v1');
    await settle();
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
    expect(version()).toHaveTextContent('v6');

    await user.click(screen.getByTestId('submit-revision-btn-pa-d1'));
    await user.click(screen.getByTestId('rev-approver-checkbox-u-qa'));
    await user.click(screen.getByTestId('confirm-submit-revision-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    await settle();
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('revision-history-panel')).toHaveTextContent('결재');

    await user.click(screen.getByTestId('project-tab-gates'));
    await user.click(await screen.findByTestId('open-submit-gate-btn-PLAN'));
    await user.click(screen.getByTestId('gate-approver-checkbox-u-qa'));
    await user.click(screen.getByTestId('confirm-submit-gate-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v8'));
    expect(backend.writes().map((w) => w.ifMatch)).toEqual(['"5"', '"6"', '"7"']);
  });
});

describe('same root cause: a dismissed form must not affect the one opened after it', () => {
  it('deliverables: late revision save of D1 keeps the D2 form and selection', async () => {
    const held = backend.hold('POST', /\/pa-d1\/revisions$/);
    await openProject('pa', 'deliverables');
    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await closeModal();
    await user.click(screen.getByTestId('deliverable-row-pa-d2'));
    await user.click(screen.getByTestId('new-revision-btn-pa-d2'));
    await user.type(screen.getByTestId('rev-note-input'), 'D2 메모');
    expect(screen.getByTestId('save-revision-btn')).toBeEnabled();
    await held.succeed();

    expect(within(screen.getByTestId('revision-create-modal')).getByText(/A 산출물2 — 새 개정 등록/)).toBeInTheDocument();
    expect(screen.getByTestId('rev-note-input')).toHaveValue('D2 메모');
    expect(screen.getByTestId('revision-history-panel')).toHaveTextContent('A 산출물2 — 개정 이력');
    expect(screen.getByTestId('revision-history-panel')).not.toHaveTextContent('불러오는 중');
  });

  it('deliverables: late revision save of D1 does not jump back from the selected D2', async () => {
    const held = backend.hold('POST', /\/pa-d1\/revisions$/);
    await openProject('pa', 'deliverables');
    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await closeModal();
    await user.click(screen.getByTestId('deliverable-row-pa-d2'));
    await held.succeed();
    expect(screen.getByTestId('revision-history-panel')).toHaveTextContent('A 산출물2 — 개정 이력');
    expect(screen.getByTestId('deliverable-row-pa-d1')).toHaveTextContent('v1');
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });

  it('deliverables: late slot save of D1 keeps the D2 slot form', async () => {
    const held = backend.hold('PATCH', /\/deliverables\/pa-d1$/);
    await openProject('pa', 'deliverables');
    await user.click(screen.getByTestId('edit-deliverable-btn-pa-d1'));
    await user.click(screen.getByTestId('save-slot-btn'));
    await closeModal();
    await user.click(screen.getByTestId('edit-deliverable-btn-pa-d2'));
    await setText('slot-title-input', 'D2 새 이름');
    await held.succeed();
    expect(screen.getByTestId('slot-title-input')).toHaveValue('D2 새 이름');
  });

  it('gates: a late submit failure is not shown in a reopened submit form', async () => {
    const held = backend.hold('POST', /\/gates\/pa-g\/submit$/);
    await openProject('pa', 'gates');
    const openForm = async () => {
      await user.click(screen.getByTestId('open-submit-gate-btn-PLAN'));
      await user.click(screen.getByTestId('gate-approver-checkbox-u-qa'));
    };
    await openForm();
    await user.click(screen.getByTestId('confirm-submit-gate-btn'));
    await closeModal();
    await openForm();
    await held.fail(500, 'INTERNAL_ERROR', '이전 상신 실패');
    expect(screen.getByTestId('gate-approver-checkbox-u-qa')).toBeChecked();
    expect(screen.queryByText(/이전 상신 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId('confirm-submit-gate-btn')).toBeEnabled();
  });

  it('wbs: late save of T1 keeps the T2 form', async () => {
    const held = backend.hold('PATCH', /\/tasks\/pa-t1$/);
    await openProject('pa', 'wbs');
    await user.click(screen.getByTestId('wbs-edit-pa-t1'));
    await user.click(screen.getByTestId('save-task-btn'));
    await closeModal();
    await user.click(screen.getByTestId('wbs-edit-pa-t2'));
    await setText('task-title-input', 'T2 새 이름');
    expect(screen.getByTestId('save-task-btn')).toBeEnabled();
    await held.succeed();
    expect(screen.getByTestId('task-title-input')).toHaveValue('T2 새 이름');
  });

  it('wbs: late dependency save keeps the reopened dependency form', async () => {
    const held = backend.hold('POST', /\/dependencies$/);
    await openProject('pa', 'wbs');
    const pick = async (pred: string, succ: string) => {
      await user.click(screen.getByTestId('open-add-dependency-btn'));
      await user.selectOptions(screen.getByTestId('dep-pred-select'), pred);
      await user.selectOptions(screen.getByTestId('dep-succ-select'), succ);
    };
    await pick('pa-t1', 'pa-t2');
    await user.click(screen.getByTestId('save-dep-btn'));
    await closeModal();
    await pick('pa-t2', 'pa-t1');
    await held.fail(409, 'DEPENDENCY_CYCLE', '이전 의존선 실패');
    expect(screen.queryByText(/이전 의존선 실패/)).not.toBeInTheDocument();
    expect(screen.getByTestId('dep-pred-select')).toHaveValue('pa-t2');
    expect(screen.getByTestId('save-dep-btn')).toBeEnabled();
  });

  it('tickets page: late save of K1 keeps the K2 form', async () => {
    const held = backend.hold('PATCH', /\/tickets\/pa-k1$/);
    renderApp('/tickets?projectId=pa');
    await user.click(await screen.findByTestId('edit-ticket-btn-pa-k1'));
    await user.click(screen.getByTestId('save-ticket-btn'));
    await closeModal();
    await user.click(screen.getByTestId('edit-ticket-btn-pa-k2'));
    await setText('ticket-title-input', 'K2 새 제목');
    expect(screen.getByTestId('save-ticket-btn')).toBeEnabled();
    await held.succeed();
    expect(screen.getByTestId('ticket-title-input')).toHaveValue('K2 새 제목');
  });

  it('tickets page: a late write of project A leaves project B tickets on screen', async () => {
    const held = backend.hold('PATCH', /\/tickets\/pa-k1$/);
    renderApp('/tickets?projectId=pa');
    await user.click(await screen.findByTestId('toggle-blocking-btn-pa-k1'));
    await user.selectOptions(screen.getByTestId('tickets-project-select'), 'pb');
    await screen.findByTestId('ticket-row-pb-k1');
    await held.succeed();
    expect(screen.getByTestId('ticket-row-pb-k1')).toBeInTheDocument();
    expect(screen.queryByTestId('remote-update-banner')).not.toBeInTheDocument();
  });

  it('projects page: a late create does not pull the user away from the page they moved to', async () => {
    const held = backend.hold('POST', /^\/projects$/);
    const app = renderApp('/projects');
    await user.click(await screen.findByTestId('open-create-project-btn'));
    await user.type(screen.getByTestId('create-project-code'), 'NEW-1');
    await user.type(screen.getByTestId('create-project-name'), '새 프로젝트');
    await user.click(screen.getByTestId('submit-create-project-btn'));
    await closeModal();
    await app.go('/approvals?box=mine');
    await held.succeed();
    expect(app.path()).toBe('/approvals?box=mine');
  });

  it('projects page: a late create does not pull the user away when leaving with the create modal still open', async () => {
    const held = backend.hold('POST', /^\/projects$/);
    const app = renderApp('/projects');
    await user.click(await screen.findByTestId('open-create-project-btn'));
    await user.type(screen.getByTestId('create-project-code'), 'NEW-2');
    await user.type(screen.getByTestId('create-project-name'), '열린 창 새 프로젝트');
    await user.click(screen.getByTestId('submit-create-project-btn'));
    await app.go('/approvals?box=mine');
    await held.succeed();
    expect(app.path()).toBe('/approvals?box=mine');
  });
});
