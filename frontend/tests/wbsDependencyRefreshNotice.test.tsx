import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';
import { serveInServerOrder } from './wbsServerOrder';

/**
 * 비교하지 못한 목록에서 처음 누른 연결 삭제는 새로 읽기만 한다(wbsFailedCompareDependencyDelete.test.tsx).
 * 읽기에 성공하면 삭제하지 않았음을 의존선 목록 위와 화면 낭독기에 알리고, 다음 동작이나 조회가 시작되면 지운다.
 */

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const DETAIL = /^\/projects\/pa$/;
const LIST = /^\/projects\/pa\/wbs$/;
const NONE = { project: 0, wbs: 0 };
const ONCE = { project: 1, wbs: 1 };
const EDGE = { id: 'e1', predecessorId: 'pa-t1', successorId: 'pa-t2', type: 'FS' } as const;
const BUTTON = 'wbs-delete-dep-e1';
const SAVED = 'PATCH tasks/pa-t1 "5"';
const KEPT = '목록을 새로 불러왔습니다. 삭제하지 않았습니다.';
const AGAIN = `${KEPT} 삭제하려면 연결을 확인하고 다시 선택하세요.`;
const AGAIN_EN = 'The list has been refreshed. Nothing was deleted. To delete the dependency, check it in the list and choose Delete again.';

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

async function open() {
  const state = makeProjectState('pa', 'A', 5);
  state.members[1].role = 'PM';
  const backend = new FakeBackend(state, makeProjectState('pb', 'B', 3)).install();
  const { dependencies, holdRead } = serveInServerOrder(backend);
  dependencies.pa = [{ ...EDGE }];
  const app = renderApp('/projects/pa?tab=wbs', 'qa');
  const user = userEvent.setup();
  await screen.findByTestId(BUTTON);
  await settle();

  /** 다른 사용자의 쓰기 한 번. 서버처럼 버전을 하나 올린다. */
  const remote = (change: () => void) => {
    change();
    state.project = { ...state.project, projectVersion: state.project.projectVersion + 1 };
  };
  const click = async (id: string = BUTTON) => {
    await user.click(get(id));
    await settle();
  };
  const refresh = async () => {
    await user.click(within(get('wbs-tab')).getByRole('button', { name: '새로고침' }));
    await settle();
  };
  const sent = () => backend.writes().map((w) => `${w.method} ${w.path.replace('/projects/pa/', '')} ${w.ifMatch}`);
  const readsDuring = async (act: () => Promise<void>) => {
    const from = backend.calls.length;
    await act();
    const reads = backend.calls.slice(from).filter((c) => c.method === 'GET');
    return {
      project: reads.filter((c) => c.path === '/projects/pa').length,
      wbs: reads.filter((c) => c.path === '/projects/pa/wbs').length,
    };
  };
  const edges = () => dependencies.pa.map((edge) => edge.id);
  return { state, dependencies, holdRead, app, user, remote, click, refresh, sent, readsDuring, edges };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** v5로 보낸 저장이 거절되고, 비교 조회가 일시 실패한 창을 닫는다. 닫을 때는 아무것도 읽거나 보내지 않는다. */
async function failedCompare() {
  const t = await open();
  await t.click('wbs-edit-pa-t1');
  await t.user.clear(get('task-progress-input'));
  await t.user.type(get('task-progress-input'), '60');
  t.remote(() => {
    t.state.tasks = t.state.tasks.map((task) => (task.id === 'pa-t1' ? { ...task, title: '서버 이름' } : task));
  });
  await t.click('save-task-btn');
  const list = t.holdRead(LIST);
  await t.click('task-compare-btn');
  await list.fail(503, 'INTERNAL_ERROR', '비교 실패');
  expect(get('task-compare-failed')).toHaveTextContent('비교 실패');
  expect(await t.readsDuring(async () => {
    await t.user.keyboard('{Escape}');
    await settle();
  })).toEqual(NONE);
  expect(screen.queryAllByRole('dialog')).toEqual([]);
  expect(t.sent()).toEqual([SAVED]);
  return t;
}

/** 보이는 안내와 낭독 영역에 같은 말이 한 번씩 있다. */
function expectNotice(text: string, lang = 'ko') {
  const notice = get('wbs-dependency-read-notice');
  expect(notice).toHaveTextContent(new RegExp(`^${text}$`));
  expect(notice).toHaveAttribute('lang', lang);
  expect(screen.getByRole('region', { name: 'FS 선후행 의존선' })).toContainElement(notice);
  expect(get('wbs-dependency-read-status')).toHaveTextContent(new RegExp(`^${text}$`));
  expect(get('wbs-dependency-read-status')).toHaveAttribute('role', 'status');
}
function expectNoNotice() {
  expect(screen.queryAllByText(/삭제하지 않았습니다|Nothing was deleted/)).toEqual([]);
  expect(query('wbs-dependency-read-notice')).toBeNull();
}
async function refreshedByDelete() {
  const t = await failedCompare();
  expectNoNotice();
  await t.click();
  expectNotice(AGAIN);
  return t;
}

describe('연결 삭제가 새로 읽기만 했을 때', () => {
  it.each([['ko', AGAIN], ['en', AGAIN_EN]])('%s: 삭제하지 않았다고 알리고 초점을 두며, 다시 누르면 지우고 안내를 없앤다', async (lang, text) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, lang);
    const t = await failedCompare();
    expectNoNotice();
    expect(await t.readsDuring(() => t.click())).toEqual(ONCE);
    expectNotice(text, lang);
    expect(get(BUTTON)).toHaveFocus();
    expect(t.sent()).toEqual([SAVED]);
    await t.click();
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
    expectNoNotice();
  });

  it('두 번 클릭의 나머지와 누르고 있는 Enter는 지우지 않고 안내를 남긴다', async () => {
    const t = await failedCompare();
    fireEvent.click(get(BUTTON), { detail: 1 });
    await settle();
    fireEvent.click(get(BUTTON), { detail: 2 });
    await settle();
    expect(fireEvent.keyDown(get(BUTTON), { key: 'Enter', repeat: true })).toBe(false);
    expectNotice(AGAIN);
    expect(t.sent()).toEqual([SAVED]);
  });

  it('상세와 목록이 모두 온 뒤에만 알린다', async () => {
    const t = await failedCompare();
    const [detail, list] = [t.holdRead(DETAIL), t.holdRead(LIST)];
    await t.click();
    expectNoNotice();
    // 낭독 영역은 글보다 먼저 있어야 바뀐 글을 읽는다.
    expect(get('wbs-dependency-read-status')).toBeEmptyDOMElement();
    await detail.succeed();
    expectNoNotice();
    await list.succeed();
    expectNotice(AGAIN);
  });

  it('그 의존선이 이미 없으면 다시 삭제하라고 하지 않는다', async () => {
    const t = await failedCompare();
    t.remote(() => { t.dependencies.pa = []; });
    await t.click();
    expectNotice(`${KEPT} 선택했던 연결은 이미 목록에 없습니다.`);
    expect(t.sent()).toEqual([SAVED]);
  });

  it.each<[string, (t: Opened) => void]>([
    ['PM이 아니게 됐으면', (t) => {
      t.state.members = t.state.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'VIEWER' } : m));
    }],
    ['프로젝트가 완료됐으면', (t) => { t.state.project = { ...t.state.project, status: 'COMPLETED' }; }],
  ])('%s 삭제하지 않았다고만 알린다', async (_name, change) => {
    const t = await failedCompare();
    t.remote(() => change(t));
    await t.click();
    expectNotice(KEPT);
    expect(query(BUTTON)).toBeNull();
  });
});

describe('안내를 남기지 않는 때', () => {
  it('목록을 읽지 못하면 오류만 알리고, 다시 눌러 읽으면 알린다', async () => {
    const t = await failedCompare();
    const list = t.holdRead(LIST);
    await t.click();
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    expect(within(get('wbs-tab')).getByRole('alert')).toHaveTextContent('목록 조회 실패');
    expectNoNotice();
    await t.click();
    expectNotice(AGAIN);
    expect(t.sent()).toEqual([SAVED]);
  });

  it('상세를 읽지 못하면 직접 다시 읽은 뒤에도 알리지 않는다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click();
    await detail.fail(503, 'INTERNAL_ERROR', '상세 조회 실패');
    expectNoNotice();
    await t.click('project-detail-retry');
    expect(get('dep-row-e1')).toBeInTheDocument();
    expectNoNotice();
  });

  it.each(['wbs-edit-pa-t1', 'open-add-task-btn', 'wbs-delete-pa-t1', 'open-add-dependency-btn'])(
    '%s 창을 열면 지우고, 닫아도 되살리지 않는다',
    async (button) => {
      const t = await refreshedByDelete();
      await t.click(button);
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      expectNoNotice();
      await t.user.keyboard('{Escape}');
      await settle();
      expect(screen.queryAllByRole('dialog')).toEqual([]);
      expectNoNotice();
    },
  );

  it('직접 새로고침하면 지우고, 그 조회가 실패해도 오류를 닫은 뒤 되살리지 않는다', async () => {
    const t = await refreshedByDelete();
    const list = t.holdRead(LIST);
    await t.refresh();
    expectNoNotice();
    await list.fail(503, 'INTERNAL_ERROR', '목록 조회 실패');
    await t.user.click(screen.getByRole('button', { name: '오류 닫기' }));
    await settle();
    expectNoNotice();
    await t.refresh();
    expectNoNotice();
  });

  it('다시 누른 삭제가 거절되면 오류만 알리고, 최신 정보를 불러와도 되살리지 않는다', async () => {
    const t = await refreshedByDelete();
    t.remote(() => {});
    await t.click();
    expect(within(get('wbs-tab')).getByRole('alert')).toHaveTextContent('STALE_VERSION');
    expectNoNotice();
    await t.user.click(within(get('wbs-tab')).getByTestId('stale-reload-btn'));
    await settle();
    expectNoNotice();
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
  });

  it.each(['다른 탭', '다른 프로젝트', '다른 사용자'])('%s: 옮기면 지우고, 돌아와도 되살리지 않는다', async (to) => {
    const t = await refreshedByDelete();
    if (to === '다른 사용자') await t.user.selectOptions(get('demo-user-select'), 'pm');
    else await t.app.go(to === '다른 탭' ? '/projects/pa?tab=gates' : '/projects/pb?tab=wbs');
    await settle();
    expectNoNotice();
    if (to !== '다른 사용자') await t.app.go('/projects/pa?tab=wbs');
    await settle();
    expect(get('dep-row-e1')).toBeInTheDocument();
    expectNoNotice();
  });

  it('읽는 사이 다른 프로젝트로 옮기면 늦은 응답을 알리지 않는다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click();
    expect(detail.arrived()).toBe(true);
    await t.app.go('/projects/pb?tab=wbs');
    await settle();
    await detail.succeed();
    expect(get('wbs-tab')).toHaveTextContent('B 작업1');
    expectNoNotice();
  });

  it('읽는 사이 수정을 누르면 수정만 잇고 알리지 않는다', async () => {
    const t = await failedCompare();
    const detail = t.holdRead(DETAIL);
    await t.click();
    await t.click('wbs-edit-pa-t1');
    await detail.succeed();
    expect(get('task-title-input')).toHaveValue('서버 이름');
    await t.user.keyboard('{Escape}');
    await settle();
    expectNoNotice();
    expect(t.sent()).toEqual([SAVED]);
  });

  it('다른 동작이 먼저 읽었거나 평소처럼 바로 지우면 알리지 않는다', async () => {
    const t = await failedCompare();
    expect(await t.readsDuring(() => t.click('wbs-edit-pa-t1'))).toEqual(ONCE);
    await t.user.keyboard('{Escape}');
    await settle();
    expectNoNotice();
    await t.click();
    expectNoNotice();
    expect(t.sent()).toEqual([SAVED, 'DELETE dependencies/e1 "6"']);
  });
});
