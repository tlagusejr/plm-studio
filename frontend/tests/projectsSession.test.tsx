import { screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

const get = (id: string) => screen.getByTestId(id);
const query = (id: string) => screen.queryByTestId(id);
const LIST = /^\/projects$/;
const page = () => within(get('projects-page'));

describe('프로젝트 목록의 세션 경계와 실패', () => {
  let user: UserEvent;
  let backend: FakeBackend;
  beforeEach(() => {
    user = userEvent.setup();
    backend = new FakeBackend(makeProjectState('pa', 'Alpha', 5), makeProjectState('pb', 'Beta', 3)).install();
  });
  afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

  const open = async () => {
    renderApp('/projects');
    await screen.findByText('CODE-pa');
    await settle();
  };
  const switchTo = (login: string) => user.selectOptions(get('demo-user-select'), login);

  it('사용자를 바꾸면 새 목록이 오기 전에 이전 행, 역할, 검색어, 생성 초안을 지운다', async () => {
    await open();
    await user.type(screen.getByLabelText('프로젝트 검색'), 'Alpha');
    await user.click(get('open-create-project-btn'));
    await user.type(get('create-project-code'), 'SECRET');
    // 상단 목록과 화면 목록을 모두 붙잡는다.
    const held = [backend.hold('GET', LIST), backend.hold('GET', LIST)];
    await switchTo('qa');
    expect(page().queryByText('CODE-pa')).toBeNull();
    expect(query('create-project-modal')).toBeNull();
    expect(screen.getByLabelText('프로젝트 검색')).toHaveValue('');
    for (const one of held) await one.succeed();
    expect(page().getByText('CODE-pa')).toBeInTheDocument();
    await user.click(get('open-create-project-btn'));
    expect(get('create-project-code')).toHaveValue('');
  });

  it('이전 사용자의 늦은 목록과 늦은 생성은 새 화면을 바꾸거나 옮기지 않는다', async () => {
    await open();
    await user.click(get('open-create-project-btn'));
    await user.type(get('create-project-code'), 'OLD');
    await user.type(get('create-project-name'), '이전 사용자');
    const created = backend.hold('POST', LIST);
    await user.click(get('submit-create-project-btn'));
    await switchTo('qa');
    await settle();
    const lists = () => backend.calls.filter((c) => c.method === 'GET' && c.path === '/projects').length;
    const before = lists();
    await created.succeed();
    expect(get('projects-page')).toBeInTheDocument();
    expect(lists()).toBe(before);
  });

  it.each([
    ['ko', '프로젝트 목록을 불러오지 못했습니다.', '다시 불러오기'],
    ['en', 'Could not load the project list.', 'Try again'],
  ])('%s: 실패를 빈 목록으로 보이지 않고, 생성을 막은 채 다시 읽게 한다', async (locale, title, retry) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    // 상단 목록이 먼저일 수 있으므로 둘 다 실패시킨다.
    const held = [backend.hold('GET', LIST), backend.hold('GET', LIST)];
    renderApp('/projects');
    await screen.findByTestId('projects-page');
    await settle();
    for (const one of held) await one.fail(503, 'INTERNAL_ERROR', '일시 실패');
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(query('projects-none')).toBeNull();
    expect(get('open-create-project-btn')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: retry }));
    await settle();
    expect(page().getByText('CODE-pa')).toBeInTheDocument();
    expect(get('open-create-project-btn')).toBeEnabled();
    expect(document.body).not.toHaveFocus();
  });

  it('프로젝트가 없는 것과 조건에 맞지 않는 것을 구분한다', async () => {
    await open();
    await user.type(screen.getByLabelText('프로젝트 검색'), '없는 이름');
    expect(get('projects-no-match')).toBeInTheDocument();
    await user.click(get('projects-reset-filters'));
    expect(page().getByText('CODE-pb')).toBeInTheDocument();
    expect(screen.getByLabelText('프로젝트 검색')).toHaveFocus();
    backend.projects = {};
    await switchTo('qa');
    await settle();
    expect(get('projects-none')).toBeInTheDocument();
  });
});
