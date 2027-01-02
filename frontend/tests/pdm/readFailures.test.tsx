import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { PdmDocument } from '../../src/api/types';
import { PdmBomPage } from '../../src/features/pdm/bom/PdmBomPage';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { LOCALE_STORAGE_KEY } from '../../src/i18n/I18nContext';
import {
  apiErrorResponse, bomTreeOf, installMockFetch, jsonResponse, makeBomDetail, makeLine, makePart, makeRevision, makeScope,
  renderWithProviders,
} from './testUtils';

/**
 * 읽지 못한 것을 없는 것처럼 말하지 않고, 사용자가 그 자리에서 다시 읽을 수 있어야 한다.
 * 앞서 읽은 내용이 남아 있으면 지우지 않고 최신이 아닐 수 있다고 알린다.
 */

const BASE = '/api/v1/pdm/scopes/scope-1';
const RETRY = 'error-retry-btn';
const OUTDATED = '아래는 앞서 불러온 내용이라 최신이 아닐 수 있습니다.';
const SAVED = '변경은 저장했지만 최신 내용을 불러오지 못했습니다.';
const FILE = { fileName: 'a.pdf', sizeBytes: 9, sha256: 'a'.repeat(64), mimeType: 'application/pdf' };
const MEMBERS = [{ userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' }];

const released = (id: string) => makeRevision({ revisionId: id, state: 'RELEASED' });
const root = makePart({ id: 'part-root', number: 'P-ROOT', name: '상위', revision: makeRevision({ revisionId: 'rev-root-a1' }) });
const child = makePart({ id: 'part-1', number: 'P-1001', name: '하위', revision: makeRevision({ revisionId: 'rev-1' }) });
const ebom = makeBomDetail({ id: 'bom-1', revision: makeRevision({ revisionId: 'b-a1' }) });
const childBom = makeBomDetail({
  id: 'bom-2', rootPartId: child.id, rootPartNumber: child.number, rootPartName: child.name, rootPartRevisionId: 'rev-1',
  revision: released('b2-a1'),
});
const mbom = makeBomDetail({
  id: 'mbom-1', usage: 'MBOM', revision: makeRevision({ revisionId: 'm-a1' }), lines: [makeLine({ lineKey: 'm' })],
  source: { ebomBomId: 'bom-2', ebomRevisionId: 'b2-a1', revisionLabel: 'A', iteration: 1 }, lineMappings: [{ lineKey: 'm', sourceLineKey: 'k1' }],
});
const boms = [ebom, childBom, mbom];
const doc: PdmDocument = {
  id: 'doc-1', number: 'DOC-001', title: '조립 도면', ownerId: 'u-pm', revision: makeRevision({ revisionId: 'doc-rev-1' }),
  latestRevisionId: 'doc-rev-1', file: FILE, checkout: null,
};

function open(page: 'parts' | 'documents' | 'boms', query: string, fail: RegExp | null = null) {
  /** 실패시킬 조회. 경로와 질의의 끝을 본다. */
  const state = { version: 5, fail };
  const reads: string[] = [];
  const writes: string[] = [];
  installMockFetch((req) => {
    const path = req.pathname.replace(BASE, '');
    const reply = (body: object) => jsonResponse({ scopeVersion: state.version, ...body });
    if (req.method !== 'GET') {
      writes.push(`${req.method} ${path}`);
      state.version += 1;
      const result = path.startsWith('/documents') ? doc : path.startsWith('/parts') ? child : { ownerId: 'u-engineer' };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result });
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    const asked = `${path}${req.params.get('partId') ? `?partId=${req.params.get('partId')}` : ''}${req.params.get('page') ? '#page' : ''}`;
    reads.push(asked);
    if (state.fail?.test(asked)) return apiErrorResponse(503, 'SERVICE_UNAVAILABLE', '잠시 뒤 다시 시도하세요.');
    if (path === '/members') return reply({ items: MEMBERS });
    if (path === '/parts') return reply({ items: [root, child] });
    if (path === '/documents') return reply({ items: [doc] });
    if (path === '/boms') {
      const partId = req.params.get('partId');
      return reply({ items: partId ? boms.filter((bom) => bom.rootPartId === partId) : boms });
    }
    const [, kind, id, side] = path.split('/');
    if (kind === 'parts') {
      const part = id === root.id ? root : child;
      if (!side) return reply({ item: part });
      if (path.endsWith('/attachments')) return reply({ items: [] });
      if (side === 'where-used') return reply({ items: [] });
      return reply({ items: [part.revision] });
    }
    if (kind === 'documents') return side ? reply({ items: [{ revision: doc.revision, file: FILE }] }) : reply({ item: doc });
    const bom = boms.find((item) => item.id === id);
    if (!bom) return undefined;
    if (!side) return reply({ item: bom });
    if (side === 'tree') return reply({ item: bomTreeOf(bom) });
    return side === 'revisions' ? reply({ items: [bom.revision] }) : undefined;
  });
  const Page = { parts: PdmPartsPage, documents: PdmDocumentsPage, boms: PdmBomPage }[page];
  renderWithProviders(<Page />, { entries: [`/pdm/${page}?scope=scope-1${query}`] });
  return { state, reads, writes, user: userEvent.setup() };
}

type User = ReturnType<typeof userEvent.setup>;
const click = async (user: User, testId: string) => {
  await waitFor(() => expect(screen.getByTestId(testId)).toBeEnabled());
  await user.click(screen.getByTestId(testId));
};
const pick = async (user: User, testId: string, name: RegExp) => {
  const select = screen.getByTestId(testId);
  const option = await within(select).findByRole('option', { name });
  await user.selectOptions(select, option);
};

const picker = async (user: User) => {
  await screen.findByTestId('bom-row-/k1');
  await click(user, 'bom-add-line-btn');
};
const createBom = async (user: User) => {
  await screen.findByTestId('pdm-bom-list');
  await click(user, 'pdm-open-create-bom-btn');
};
const createMbom = async (user: User) => {
  await createBom(user);
  await user.selectOptions(screen.getByTestId('pdm-bom-create-usage'), 'MBOM');
};
const attachments = (user: User) => click(user, 'pdm-part-attachments-open');

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

interface Case {
  name: string;
  page: 'parts' | 'documents' | 'boms';
  query: string;
  fail: RegExp;
  steps?: (user: User) => Promise<void>;
  area: () => HTMLElement;
  /** 읽지 못했을 때 사실이 아닌 말. */
  never: RegExp;
  /** 다시 읽은 뒤 보이는 것. */
  then: RegExp;
}

const region = (name: string) => () => screen.getByRole('region', { name });
const byId = (id: string) => () => screen.getByTestId(id);

const FIRST: Case[] = [
  { name: '품목 상세', page: 'parts', query: '&part=part-1', fail: /^\/parts\/part-1$/, area: region('품목 상세'), never: /없습니다/, then: /초안 편집/ },
  { name: '품목 개정 이력', page: 'parts', query: '&part=part-1', fail: /part-1\/revisions$/, area: region('개정 이력'), never: /개정 이력이 없습니다/, then: /A\.1/ },
  { name: '역조회', page: 'parts', query: '&part=part-1', fail: /where-used/, steps: (user) => click(user, 'pdm-part-where-used-btn'), area: region('역조회'), never: /사용하는 M?BOM이 없습니다/, then: /사용하는 BOM이 없습니다/ },
  { name: '첨부 목록', page: 'parts', query: '&part=part-1', fail: /attachments$/, steps: attachments, area: byId('pdm-part-attachments'), never: /첨부한 PDF가 없습니다/, then: /첨부한 PDF가 없습니다/ },
  { name: '첨부할 문서', page: 'parts', query: '&part=part-1', fail: /^\/documents$/, steps: attachments, area: byId('pdm-part-attachment-link-form'), never: /문서 선택/, then: /DOC-001/ },
  {
    name: '첨부할 문서의 개정', page: 'parts', query: '&part=part-1', fail: /doc-1\/revisions/,
    steps: async (user) => {
      await attachments(user);
      await screen.findByTestId('pdm-part-attachment-document');
      await pick(user, 'pdm-part-attachment-document', /DOC-001/);
    },
    area: byId('pdm-part-attachment-link-form'), never: /개정 선택|개정이 없습니다/, then: /a\.pdf/,
  },
  { name: '문서 상세', page: 'documents', query: '&doc=doc-1', fail: /^\/documents\/doc-1$/, area: region('문서 상세'), never: /없습니다/, then: /DOC-001/ },
  { name: '문서 체크인 이력', page: 'documents', query: '&doc=doc-1', fail: /doc-1\/revisions/, area: region('문서 상세'), never: /체크인 이력이 없습니다/, then: /현재 보는 개정/ },
  { name: '새 BOM의 품목', page: 'boms', query: '', fail: /^\/parts$/, steps: createBom, area: byId('pdm-create-bom-modal'), never: /등록된 품목 없음/, then: /P-1001/ },
  { name: '새 MBOM의 원본', page: 'boms', query: '', fail: /^\/boms$/, steps: createMbom, area: byId('pdm-create-bom-modal'), never: /등록된 EBOM 없음/, then: /P-1001/ },
  {
    name: '새 MBOM의 원본 개정', page: 'boms', query: '', fail: /bom-2\/revisions/,
    steps: async (user) => {
      await createMbom(user);
      await pick(user, 'pdm-mbom-create-source', /P-1001/);
    },
    area: byId('pdm-create-bom-modal'), never: /발행된 개정 없음/, then: /A\.1/,
  },
  { name: '라인에 넣을 품목', page: 'boms', query: '&bom=bom-1', fail: /^\/parts$/, steps: picker, area: byId('pdm-bom-picker-modal'), never: /등록된 품목 없음/, then: /P-1001/ },
  {
    name: '라인의 품목 개정', page: 'boms', query: '&bom=bom-1', fail: /part-1\/revisions$/,
    steps: async (user) => {
      await picker(user);
      await pick(user, 'pdm-bom-picker-part', /P-1001/);
    },
    area: byId('pdm-bom-picker-modal'), never: /(^|[^M] )개정 선택/, then: /A\.1/,
  },
  {
    name: '라인의 하위 BOM', page: 'boms', query: '&bom=bom-1', fail: /^\/boms\?partId=part-1/,
    steps: async (user) => {
      await picker(user);
      await pick(user, 'pdm-bom-picker-part', /P-1001/);
    },
    area: () => screen.getByTestId('pdm-bom-picker-child-bom').closest('form')!, never: /^(?!.*하위 BOM 목록을 불러오지 못함)/, then: /P-1001 하위/,
  },
  {
    name: '하위 BOM의 개정', page: 'boms', query: '&bom=bom-1', fail: /bom-2\/revisions/,
    steps: async (user) => {
      await picker(user);
      await pick(user, 'pdm-bom-picker-part', /P-1001/);
      await pick(user, 'pdm-bom-picker-child-bom', /P-1001/);
    },
    area: byId('pdm-bom-picker-modal'), never: /하위 BOM 개정이 없습니다|하위 BOM 개정 선택/, then: /고정 하위 BOM 개정 A\.1/,
  },
  { name: 'MBOM의 원본 행', page: 'boms', query: '&bom=mbom-1', fail: /^\/boms\/bom-2$/, area: byId('pdm-mbom-line-map'), never: /원본 없음/, then: /원본 없음 0행/ },
];

describe('처음 읽기가 실패하면 없다고 하지 않고 그 자리에서 다시 읽는다', () => {
  it.each(FIRST)('$name', async ({ page, query, fail, steps, area, never, then }) => {
    const { state, reads, writes, user } = open(page, query, steps ? null : fail);
    if (steps) {
      // 창을 여는 데 필요한 첫 목록은 읽는다.
      await waitFor(() => expect(reads.length).toBeGreaterThan(0));
      if (page === 'boms') await screen.findByTestId('pdm-bom-list');
      state.fail = fail;
      await steps(user);
    }
    const retry = await waitFor(() => within(area()).getByTestId(RETRY));
    expect(area().textContent).not.toMatch(never);
    expect(area()).toHaveTextContent('잠시 뒤 다시 시도하세요.');
    expect(screen.queryByText(OUTDATED)).not.toBeInTheDocument();

    state.fail = null;
    const before = reads.filter((read) => fail.test(read)).length;
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(area().textContent).toMatch(then));
    await waitFor(() => expect(screen.queryByTestId(RETRY)).not.toBeInTheDocument());
    expect(reads.filter((read) => fail.test(read))).toHaveLength(before + 1);
    expect(document.activeElement).not.toBe(document.body);
    expect(writes).toEqual([]);
  });
});

/** 목록은 이 화면에서 저장한 뒤에 다시 읽는다. */
const owner = async (user: User) => {
  await click(user, 'pdm-owner-change-btn');
  await pick(user, 'pdm-owner-change-select', /김설계/);
  await click(user, 'pdm-owner-change-submit');
};

const LATER = [
  { name: '품목 목록', page: 'parts', query: '&part=part-1', fail: /^\/parts#page/, again: owner, kept: 'pdm-part-row-part-1' },
  { name: '문서 목록', page: 'documents', query: '&doc=doc-1', fail: /^\/documents#page/, again: owner, kept: 'pdm-doc-row-doc-1' },
  { name: 'BOM 목록', page: 'boms', query: '&bom=bom-1', fail: /^\/boms#page/, again: owner, kept: 'pdm-bom-row-bom-1' },
  { name: '품목 상세', page: 'parts', query: '&part=part-1', fail: /^\/parts\/part-1$/, again: 'pdm-part-edit-refresh-btn', kept: 'pdm-part-edit-form' },
  { name: '문서 상세', page: 'documents', query: '&doc=doc-1', fail: /^\/documents\/doc-1$/, again: 'pdm-doc-refresh-btn', kept: 'pdm-doc-edit-form' },
  { name: '문서 체크인 이력', page: 'documents', query: '&doc=doc-1', fail: /doc-1\/revisions/, again: 'pdm-doc-versions-refresh', kept: 'pdm-doc-versions-list' },
] as const;

describe('다시 읽기가 실패하면 앞서 읽은 내용을 두고 최신이 아닐 수 있다고 알린다', () => {
  it.each(LATER)('$name', async ({ page, query, fail, again, kept }) => {
    const { state, user } = open(page, query);
    await screen.findByTestId(kept);
    expect(screen.queryByText(OUTDATED)).not.toBeInTheDocument();
    state.fail = fail;
    if (typeof again === 'string') await click(user, again);
    else await again(user);
    const note = await screen.findByText(new RegExp(OUTDATED));
    expect(note).not.toHaveTextContent('저장');
    expect(screen.getByTestId(kept)).toBeInTheDocument();
    state.fail = null;
    const retry = screen.queryByTestId('pdm-list-retry') ?? screen.getByTestId(RETRY);
    await user.click(retry);
    await waitFor(() => expect(screen.queryByText(new RegExp(OUTDATED))).not.toBeInTheDocument());
    expect(screen.getByTestId(kept)).toBeInTheDocument();
  });

  it('역조회와 첨부도 앞서 읽은 결과를 둔다', async () => {
    const { state, user } = open('parts', '&part=part-1');
    await click(user, 'pdm-part-where-used-btn');
    await attachments(user);
    await screen.findByText('이 품목을 사용하는 BOM이 없습니다.');
    await screen.findByText('첨부한 PDF가 없습니다.');
    state.fail = /where-used|attachments$/;
    await click(user, 'pdm-part-where-used-btn');
    await click(user, 'pdm-part-attachments-refresh');
    await waitFor(() => expect(screen.getAllByText(new RegExp(OUTDATED))).toHaveLength(2));
    expect(screen.getByText('첨부한 PDF가 없습니다.')).toBeInTheDocument();
  });
});

describe('저장은 됐고 뒤이은 상세만 읽지 못하면 저장했다고 알린다', () => {
  const edit = (field: string, save: string) => async (user: User) => {
    await user.type(await screen.findByTestId(field), ' 수정');
    await click(user, save);
  };
  it.each([
    { name: '품목 초안', page: 'parts', query: '&part=part-1', fail: /^\/parts\/part-1$/, send: edit('pdm-part-edit-name', 'pdm-part-save-btn') },
    {
      name: '품목 새 반복', page: 'parts', query: '&part=part-1', fail: /^\/parts\/part-1$/,
      send: async (user: User) => {
        await click(user, 'pdm-part-new-iteration-btn');
        await click(user, 'pdm-part-revision-confirm');
      },
    },
    { name: '품목 소유자', page: 'parts', query: '&part=part-1', fail: /^\/parts\/part-1$/, send: owner },
    { name: '문서 제목', page: 'documents', query: '&doc=doc-1', fail: /^\/documents\/doc-1$/, send: edit('pdm-doc-edit-title', 'pdm-doc-save-btn') },
    { name: '문서 소유자', page: 'documents', query: '&doc=doc-1', fail: /^\/documents\/doc-1$/, send: owner },
  ] as const)('$name', async ({ page, query, fail, send }) => {
    const { state, writes, user } = open(page, query);
    await screen.findByTestId(page === 'parts' ? 'pdm-part-edit-form' : 'pdm-doc-edit-form');
    state.fail = fail;
    await send(user);
    expect(await screen.findByText(new RegExp(SAVED))).toHaveTextContent(OUTDATED);
    expect(writes).toHaveLength(1);
    await user.click(screen.getByTestId(RETRY));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(screen.getByText(new RegExp(SAVED))).toBeInTheDocument();
    state.fail = null;
    await user.click(screen.getByTestId(RETRY));
    await waitFor(() => expect(screen.queryByText(new RegExp(SAVED))).not.toBeInTheDocument());
    // 그 뒤의 다시 조회 실패는 앞의 저장과 상관없다.
    state.fail = fail;
    await click(user, page === 'parts' ? 'pdm-part-edit-refresh-btn' : 'pdm-doc-refresh-btn');
    expect(await screen.findByText(new RegExp(OUTDATED))).not.toHaveTextContent('저장');
    expect(writes).toHaveLength(1);
  });

  it('영어 화면의 문서는 영어로 알린다', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const { state, user } = open('documents', '&doc=doc-1');
    await screen.findByTestId('pdm-doc-edit-form');
    state.fail = /^\/documents\/doc-1$/;
    await edit('pdm-doc-edit-title', 'pdm-doc-save-btn')(user);
    expect(await screen.findByText(/Your change was saved, but the latest content could not be loaded\./)).toBeInTheDocument();
    expect(screen.getByTestId(RETRY)).toHaveTextContent('Try again');
  });
});

it('추천 단위를 읽지 못하면 다시 부를 수 있고 초점은 단위 칸으로 간다', async () => {
  const { user } = open('parts', '');
  await screen.findByTestId('pdm-part-list');
  await click(user, 'pdm-open-create-part-btn');
  const retry = await screen.findByTestId('pdm-part-unit-retry');
  retry.focus();
  await user.keyboard('{Enter}');
  const input = screen.getByTestId('pdm-part-unit-input');
  expect(input).toHaveFocus();
  // 단추에서 누른 채인 Enter가 옮겨 간 칸에서 만들기를 보내지 않는다. 새로 누른 Enter는 그대로 쓴다.
  expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false);
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
});
