import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, fillRevision, makeApproval, makeProjectState, renderApp, settle } from './lateWriteHarness';

describe('CDX-R3-01: OverviewTab preserves dirty draft and starting If-Match across non-explicit reloads', () => {
  let user: UserEvent;
  let backend: FakeBackend;

  beforeEach(() => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  });

  const version = () => screen.getByTestId('project-header-version');

  async function setInput(testId: string, value: string) {
    const el = await screen.findByTestId(testId);
    await user.clear(el);
    await user.type(el, value);
  }

  async function openProject(tab: string) {
    renderApp(`/projects/pa?tab=${tab}`);
    await screen.findByTestId('project-detail-page');
    await settle();
  }

  it('(a)(b)(d) delayed reload after revision registration keeps dirty inputs & starting If-Match, preserves inputs on 409, and recovers on explicit reload', async () => {
    await openProject('deliverables');

    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    const slowReload = backend.hold('GET', /^\/projects\/pa$/);
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await waitFor(() => expect(slowReload.arrived()).toBe(true));

    // Switch to overview before the post-revision reload finishes
    await user.click(screen.getByTestId('project-tab-overview'));
    await screen.findByTestId('overview-tab');
    expect(version()).toHaveTextContent('v5');

    await setInput('overview-project-name', 'A 개정 중 초안');
    await setInput('overview-end-date', '2027-07-15');

    // Simulate server project name also updated by another change at v6
    backend.projects.pa.project.name = 'A 서버 최신';

    // Delayed reload finishes (v6)
    await slowReload.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v6'));

    // (a) Dirty draft inputs are preserved
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A 개정 중 초안');
    expect(screen.getByTestId('overview-end-date')).toHaveValue('2027-07-15');

    // (b) Saving the dirty draft sends the starting If-Match ("5"), NOT "6"
    await user.click(screen.getByTestId('save-project-meta-btn'));
    const conflictBanner = await screen.findByTestId('stale-version-banner');
    expect(conflictBanner).toHaveTextContent('409 STALE_VERSION');
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"5"' });

    // (d) Inputs remain intact after 409, and server's concurrent change was not overwritten
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A 개정 중 초안');
    expect(screen.getByTestId('overview-end-date')).toHaveValue('2027-07-15');
    expect(backend.projects.pa.project.name).toBe('A 서버 최신');

    // User clicks existing 409 reload button to pull latest and continue
    await user.click(screen.getByTestId('stale-reload-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
      expect(screen.getByTestId('overview-project-name')).toHaveValue('A 서버 최신');
      expect(screen.getByTestId('overview-end-date')).toHaveValue('2027-06-30');
    });

    await setInput('overview-project-name', 'A 최신 반영 후 저장');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"6"' });
  });

  it('(a)(b) delayed reload after revision submission keeps dirty period input & starting If-Match', async () => {
    await openProject('deliverables');

    // First register a revision and let it settle at v6
    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await screen.findByTestId('revision-item-v1');
    await waitFor(() => expect(version()).toHaveTextContent('v6'));

    // Submit the revision while holding the post-submit project reload (server bumps to v7)
    await user.click(screen.getByTestId('submit-revision-btn-pa-d1'));
    await user.click(screen.getByTestId('rev-approver-checkbox-u-qa'));
    const slowReload = backend.hold('GET', /^\/projects\/pa$/);
    await user.click(screen.getByTestId('confirm-submit-revision-btn'));
    await waitFor(() => expect(slowReload.arrived()).toBe(true));

    await user.click(screen.getByTestId('project-tab-overview'));
    await screen.findByTestId('overview-tab');
    await setInput('overview-start-date', '2027-01-15');

    await slowReload.succeed();
    await waitFor(() => expect(version()).toHaveTextContent('v7'));

    expect(screen.getByTestId('overview-start-date')).toHaveValue('2027-01-15');

    await user.click(screen.getByTestId('save-project-meta-btn'));
    await screen.findByTestId('stale-version-banner');
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"6"' });
    expect(screen.getByTestId('overview-start-date')).toHaveValue('2027-01-15');
  });

  it('(c) unmodified overview form updates to the latest values and version on delayed reload', async () => {
    await openProject('deliverables');

    await user.click(screen.getByTestId('new-revision-btn-pa-d1'));
    const slowReload = backend.hold('GET', /^\/projects\/pa$/);
    await fillRevision(user);
    await user.click(screen.getByTestId('save-revision-btn'));
    await waitFor(() => expect(slowReload.arrived()).toBe(true));

    await user.click(screen.getByTestId('project-tab-overview'));
    await screen.findByTestId('overview-tab');
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A');

    backend.projects.pa.project.name = 'A 원격 갱신';
    backend.projects.pa.project.endDate = '2027-08-31';

    await slowReload.succeed();
    await waitFor(() => {
      expect(version()).toHaveTextContent('v6');
      expect(screen.getByTestId('overview-project-name')).toHaveValue('A 원격 갱신');
      expect(screen.getByTestId('overview-end-date')).toHaveValue('2027-08-31');
    });

    await setInput('overview-project-name', 'A 갱신 후 저장');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"6"' });
  });

  it('same-screen member add & role change keep dirty meta draft & starting If-Match, and preserve draft on 409', async () => {
    backend.projects.pa.members = [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }];
    await openProject('overview');

    await setInput('overview-project-name', 'A 멤버변경 중 초안');

    // Add u-qa as MEMBER (v5 -> v6)
    await user.selectOptions(screen.getByTestId('member-add-user-select'), 'u-qa');
    await user.selectOptions(screen.getByTestId('member-add-role-select'), 'MEMBER');
    await user.click(screen.getByTestId('member-add-btn'));
    await screen.findByTestId('member-row-u-qa');
    await waitFor(() => expect(version()).toHaveTextContent('v6'));
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A 멤버변경 중 초안');

    // Change u-qa role to APPROVER (v6 -> v7)
    await user.selectOptions(screen.getByTestId('member-role-select-u-qa'), 'APPROVER');
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A 멤버변경 중 초안');

    // Saving meta sends starting If-Match "5" -> 409, keeps draft, and stale-reload-btn recovers
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await screen.findByTestId('stale-version-banner');
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"5"' });
    expect(screen.getByTestId('overview-project-name')).toHaveValue('A 멤버변경 중 초안');

    await user.click(screen.getByTestId('stale-reload-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('stale-version-banner')).not.toBeInTheDocument();
      expect(screen.getByTestId('overview-project-name')).toHaveValue('A');
    });
  });

  it('successful draft save resets dirty state so subsequent non-explicit reloads update the clean form', async () => {
    backend.projects.pa.members = [{ userId: 'u-pm', displayName: '박프로 PM', role: 'PM' }];
    await openProject('overview');

    // Unmodified form before member add receives v6
    await user.selectOptions(screen.getByTestId('member-add-user-select'), 'u-qa');
    await user.click(screen.getByTestId('member-add-btn'));
    await screen.findByTestId('member-row-u-qa');
    await waitFor(() => expect(version()).toHaveTextContent('v6'));

    // Edit & save succeeds (v6 -> v7) and clears dirty state
    await setInput('overview-project-name', 'A 저장 완료');
    await user.click(screen.getByTestId('save-project-meta-btn'));
    await waitFor(() => expect(version()).toHaveTextContent('v7'));
    expect(backend.writes().at(-1)).toEqual({ method: 'PATCH', path: '/projects/pa', ifMatch: '"6"' });

    // Subsequent reload from role change updates the now-clean form
    const slowReload = backend.hold('GET', /^\/projects\/pa$/);
    await user.selectOptions(screen.getByTestId('member-role-select-u-qa'), 'APPROVER');
    await waitFor(() => expect(slowReload.arrived()).toBe(true));
    backend.projects.pa.project.name = 'A 후속 서버값';
    await slowReload.succeed();

    await waitFor(() => {
      expect(version()).toHaveTextContent('v8');
      expect(screen.getByTestId('overview-project-name')).toHaveValue('A 후속 서버값');
    });
  });
});

describe('CDX-R3-02: ApprovalsPage separates list GET errors from selected item decision errors', () => {
  it('keeps B violation reason and navigable link visible when list GET fails with 500 after A succeeds', async () => {
    const user = userEvent.setup();
    const backend = new FakeBackend(makeProjectState('pa', 'A', 5), makeProjectState('pb', 'B', 5));
    backend.approvals = [
      makeApproval('A', 'pa', 'u-qa', 'u-pm'),
      makeApproval('B', 'pb', 'u-qa', 'u-pm'),
    ];
    backend.install();

    const detail = () => screen.getByTestId('approval-detail');
    const showDetail = async (id: string) => {
      await waitFor(() => expect(within(detail()).getByRole('heading', { name: `결재 ${id}` })).toBeInTheDocument());
    };

    const heldA = backend.hold('POST', /^\/approvals\/A\/approve$/);
    renderApp('/approvals?box=mine', 'qa');
    await screen.findByTestId('approval-item-A');
    await showDetail('A');
    await user.click(screen.getByTestId('approve-approval-btn'));
    expect(heldA.arrived()).toBe(true);

    // Move to B and get a 409 GATE_BLOCKED violation with navigable link
    await user.click(screen.getByTestId('approval-item-B'));
    await showDetail('B');
    const heldB = backend.hold('POST', /^\/approvals\/B\/approve$/);
    await user.click(screen.getByTestId('approve-approval-btn'));
    expect(heldB.arrived()).toBe(true);
    await heldB.fail(409, 'GATE_BLOCKED', 'B 게이트가 차단되었습니다.', [
      { code: 'BLOCKING_TICKET_OPEN', entityId: 'pb-k1', message: 'B의 차단 티켓이 열려 있습니다' },
    ]);

    expect(screen.getByText('B의 차단 티켓이 열려 있습니다')).toBeInTheDocument();
    expect(screen.getByTestId('banner-violation-link-BLOCKING_TICKET_OPEN-pb-k1')).toBeInTheDocument();

    // A succeeds, triggering a background list GET that fails with 500
    const heldList = backend.hold('GET', /^\/approvals\?box=mine$/);
    await heldA.succeed();
    await waitFor(() => expect(heldList.arrived()).toBe(true));
    await heldList.fail(500, 'INTERNAL_ERROR', '결재 목록 조회 실패');

    // Both the list GET error AND B's violation reason + link must remain visible
    expect(screen.getByText(/결재 목록 조회 실패/)).toBeInTheDocument();
    expect(screen.getByText(/B 게이트가 차단되었습니다/)).toBeInTheDocument();
    expect(screen.getByText('B의 차단 티켓이 열려 있습니다')).toBeInTheDocument();

    const violationLink = screen.getByTestId('banner-violation-link-BLOCKING_TICKET_OPEN-pb-k1');
    expect(violationLink).toBeInTheDocument();

    // Clicking B's preserved violation link still navigates to B's project tickets tab
    await user.click(violationLink);
    await waitFor(() => {
      expect(screen.getByTestId('tickets-panel')).toBeInTheDocument();
      expect(screen.getByTestId('ticket-row-pb-k1')).toBeInTheDocument();
    });
  });
});
