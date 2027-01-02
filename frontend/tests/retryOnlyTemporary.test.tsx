import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { FakeBackend, makeApproval, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 다시 읽어도 같은 답이 올 실패에는 문구만 두고 다시 읽는 버튼을 붙이지 않는다. */

let user: UserEvent;
let backend: FakeBackend;
const only = (path: string) => new RegExp(`^${path}$`);
const retry = (el: HTMLElement) => within(el).queryByRole('button', { name: /^(목록 )?다시 (시도|불러오기)$/ });

beforeEach(() => {
  user = userEvent.setup();
  backend = new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  backend.approvals = [makeApproval('A', 'pa', 'u-qa', 'u-pm')];
});

const byId = (id: string) => () => screen.getByTestId(id);
const region = (name: string) => () => screen.getByRole('region', { name });
const PLACES = [
  { name: '산출물 탭', at: '/projects/pa?tab=deliverables', read: '/projects/pa/deliverables', area: byId('deliverables-tab'), text: '산출물 목록을 불러오지 못했습니다.' },
  { name: '개정 이력', at: '/projects/pa?tab=deliverables', read: '/projects/pa/deliverables/pa-d1/revisions', area: byId('revision-history-panel'), text: '개정 이력을 불러오지 못했습니다.' },
  { name: '티켓 탭', at: '/projects/pa?tab=tickets', read: '/projects/pa/tickets', area: byId('tickets-panel'), text: '이슈/리스크 목록을 불러오지 못했습니다.' },
  { name: '결재함', at: '/approvals?box=sent', read: '/approvals\\?box=sent', area: byId('approvals-page'), text: '결재 목록을 불러오지 못했습니다.' },
  { name: '감사 기록', at: '/projects/pa?tab=overview', read: '/projects/pa/audit', area: region('최근 감사 로그'), text: '감사 기록을 불러오지 못했습니다.' },
  { name: 'PDM 연결', at: '/projects/pa?tab=overview', read: '/projects/pa/links', area: region('PDM 모듈 연결'), text: 'PDM 연결을 불러오지 못했습니다.' },
];

describe.each(PLACES)('$name의 첫 조회', ({ at, read, area, text }) => {
  const fail = async (status: number) => {
    const held = backend.hold('GET', only(read));
    renderApp(at);
    await waitFor(() => expect(held.arrived()).toBe(true));
    await held.fail(status, 'FAILED', '응답 문구');
    expect(area()).toHaveTextContent(text);
  };

  it.each([403, 404])('%i에는 버튼이 없다', async (status) => {
    await fail(status);
    expect(retry(area())).not.toBeInTheDocument();
  });

  it('다시 읽었더니 거절되면 문구는 남고 버튼과 초점만 옮긴다', async () => {
    await fail(503);
    const again = backend.hold('GET', only(read));
    await user.click(retry(area())!);
    await again.fail(403, 'FORBIDDEN', '볼 권한이 없습니다');
    expect(area()).toHaveTextContent(text);
    expect(retry(area())).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });
});

it.each([
  ['산출물', '/projects/pa?tab=deliverables', 'deliverables', 'edit-deliverable-btn-pa-d1', 'save-slot-btn'],
  ['티켓', '/projects/pa?tab=tickets', 'tickets', 'edit-ticket-btn-pa-k1', 'save-ticket-btn'],
])('%s을 저장한 뒤의 목록이 거절되면 저장했다는 안내에 버튼이 없다', async (_name, at, path, edit, save) => {
  renderApp(at);
  await user.click(await screen.findByTestId(edit));
  const list = only(`/projects/pa/${path}`);
  const reads = [backend.hold('GET', list), backend.hold('GET', list)];
  await user.click(screen.getByTestId(save));
  await settle();
  for (const held of reads) await held.fail(403, 'FORBIDDEN', '볼 권한이 없습니다');
  await settle();
  const notice = screen.getByTestId('saved-unread-notice');
  expect(notice).toHaveTextContent('저장했습니다.');
  expect(retry(notice)).not.toBeInTheDocument();
});
