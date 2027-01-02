import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Lock, Plus } from 'lucide-react';
import { ApiError } from '../../api/client';
import { codesApi, type CodeGroup, type CodeItem, type GroupInput, type ItemInput } from '../../api/codes';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, TableScroll } from '../../components/CarbonUI';
import { useScopedMutation, useScopedQuery } from '../../hooks';
import { isStaleVersion, toDisplayError } from '../pdm/common/pdmHelpers';
import { ActiveBadge } from './UserManageModal';
import { useForbidden } from './useForbidden';

/** 서버의 코드 규칙과 같다. 서버는 앞뒤 공백을 지우고 대문자로 바꿔 저장한다. */
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOCKED_REASON = '시스템 그룹은 비활성화할 수 없습니다.';
const LATEST_UNCONFIRMED = '최신 상태를 확인하지 못했습니다. 최신 데이터를 다시 불러오세요.';
/** 보내기 전에 막은 저장. 서버가 답한 409와 구별한다. */
const NOT_SENT = '다른 관리자가 먼저 변경했습니다. 저장 요청은 보내지 않았습니다. 최신 상태를 불러와 확인한 뒤 다시 저장하세요.';
const MIN_INT = -2_147_483_648;
const MAX_INT = 2_147_483_647;

type Write =
  | { kind: 'group'; body: GroupInput; create: boolean }
  | { kind: 'item'; groupCode: string; body: ItemInput; id?: string };
type Written = { kind: 'group'; value: CodeGroup } | { kind: 'item'; value: CodeItem };

/** 편집 창이 보여 주는 값. `base`가 null이면 추가다. 목록을 다시 읽어도 사용자가 최신 상태를 부르기 전에는 바꾸지 않는다. */
type Editor =
  | { kind: 'group'; base: CodeGroup | null }
  | { kind: 'item'; base: CodeItem | null; groupCode: string; nextSort: number };

type Field = 'code' | 'nameKo' | 'nameEn' | 'description' | 'sortOrder' | 'extraJson';
type Values = Record<Field, string>;

const FIELD_LABELS: Record<Field, string> = {
  code: '코드',
  nameKo: '한국어 이름',
  nameEn: '영어 이름',
  description: '설명',
  sortOrder: '정렬 순서',
  extraJson: '추가 속성 (JSON)',
};
const FIELDS: Record<Editor['kind'], Field[]> = {
  group: ['code', 'nameKo', 'nameEn', 'description'],
  item: ['code', 'nameKo', 'nameEn', 'sortOrder', 'extraJson'],
};
const MAX_LENGTH: Partial<Record<Field, number>> = { code: 64, nameKo: 120, nameEn: 120, description: 500, extraJson: 2000 };

function baseValues(editor: Editor): Values {
  const { base } = editor;
  return {
    code: base?.code ?? '',
    nameKo: base?.nameKo ?? '',
    nameEn: base?.nameEn ?? '',
    description: (editor.kind === 'group' && editor.base?.description) || '',
    sortOrder: editor.kind === 'item' ? String(editor.base?.sortOrder ?? editor.nextSort) : '',
    extraJson: (editor.kind === 'item' && editor.base?.extraJson) || '',
  };
}

function validate(kind: Editor['kind'], values: Values): string | null {
  if (!CODE_PATTERN.test(values.code.trim())) {
    return '코드는 영문이나 숫자로 시작하고, 영문, 숫자, . _ - 로 64자까지 쓸 수 있습니다.';
  }
  if (!values.nameKo.trim()) return '한국어 이름을 입력하세요.';
  if (!values.nameEn.trim()) return '영어 이름을 입력하세요.';
  if (kind === 'group') return null;
  const sort = values.sortOrder.trim();
  if (!/^-?\d+$/.test(sort)) return '정렬 순서는 정수로 입력하세요.';
  if (Number(sort) < MIN_INT || Number(sort) > MAX_INT) {
    return `정렬 순서는 ${MIN_INT}부터 ${MAX_INT}까지 입력하세요.`;
  }
  if (values.extraJson.trim()) {
    try {
      JSON.parse(values.extraJson);
    } catch {
      return '추가 속성은 올바른 JSON이어야 합니다.';
    }
  }
  return null;
}

function toWrite(editor: Editor, values: Values): Write {
  const common = {
    code: values.code.trim().toUpperCase(),
    nameKo: values.nameKo.trim(),
    nameEn: values.nameEn.trim(),
    active: editor.base?.active ?? true,
  };
  return editor.kind === 'group'
    ? { kind: 'group', create: !editor.base, body: { ...common, description: values.description.trim() || null } }
    : {
        kind: 'item',
        groupCode: editor.groupCode,
        id: editor.base?.id,
        body: { ...common, sortOrder: Number(values.sortOrder), extraJson: values.extraJson.trim() || null },
      };
}

type Versioned = { version: number };
/** 정수가 아닌 버전은 견줄 수 없으므로 새 값으로 보지 않는다. */
const isNewer = (next: Versioned, than: Versioned) => Number.isSafeInteger(next.version) && next.version > than.version;

/** 충돌 뒤 확인한 그룹의 항목. `over`는 그때 보이던 목록 응답이다. */
type Confirmed = { groupCode: string; items: CodeItem[]; over: unknown };

/** 확인한 뒤 새 목록이 오기 전에는 확인한 목록을, 온 뒤에는 새 목록을 쓴다. 같은 항목은 버전이 높은 쪽을 통째로 쓴다. */
function withConfirmed(list: { items: CodeItem[] }, confirmed: Confirmed | null, groupCode: string | null): CodeItem[] {
  if (!confirmed || confirmed.groupCode !== groupCode) return list.items;
  const [shown, other] = confirmed.over === list ? [confirmed.items, list.items] : [list.items, confirmed.items];
  return shown.map((item) => {
    const same = other.find((o) => o.id === item.id);
    return same && isNewer(same, item) ? same : item;
  });
}

type KnownGroups = Record<string, CodeGroup>;

/** 조회나 저장 응답에서 확인한 그룹을 버전이 높은 것만 통째로 기억한다. 바뀐 값이 없으면 서버는 같은 버전으로 답한다. */
function remember(known: KnownGroups, rows: CodeGroup[]): KnownGroups {
  const newer = rows.filter((row) => isNewer(row, known[row.code] ?? { version: -1 }));
  return newer.length === 0 ? known : { ...known, ...Object.fromEntries(newer.map((row) => [row.code, row])) };
}

/** 목록에 이미 확인한 것보다 낮거나 견줄 수 없는 버전이 있으면 확인한 그룹을 쓴다. */
function withKnown(rows: CodeGroup[], known: KnownGroups): CodeGroup[] {
  return rows.map((row) => {
    const seen = known[row.code];
    return seen && seen.version !== row.version && !isNewer(row, seen) ? seen : row;
  });
}

/** 서버가 버전 충돌로 거절했거나 보내기 전에 낡은 것으로 확인한 버전. 그룹 자체는 id가 null이다. */
type Rejection = Versioned & { groupCode: string; id: string | null; error: unknown };

const nameOf = ({ kind, value }: Written) => `코드 ${kind === 'group' ? '그룹' : '항목'} ${value.code}`;

export const AdminCodesPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const [picked, setPicked] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saved, setSaved] = useState<Written | null>(null);
  const [latestWanted, setLatestWanted] = useState(false);
  const [latestAttempt, setLatestAttempt] = useState(0);
  const [latestFailure, setLatestFailure] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);
  const [knownGroups, setKnownGroups] = useState<KnownGroups>({});
  const [rejections, setRejections] = useState<Rejection[]>([]);
  const [toggleRejection, setToggleRejection] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const groupsQuery = useScopedQuery({ scopeId: null, targetId: 'admin-code-groups', load: codesApi.groups });
  const groupList = groupsQuery.data;
  useEffect(() => {
    if (groupList) setKnownGroups((prev) => remember(prev, groupList.items));
  }, [groupList]);
  // 저장한 뒤의 목록이 늦거나 실패해도 이전 버전으로 되돌아가지 않는다.
  const groups = withKnown(groupList?.items ?? [], knownGroups);
  const groupCode = picked ?? groups[0]?.code ?? null;
  const group = groups.find((g) => g.code === groupCode) ?? null;
  // 그룹이 대상에 들어 있어, 다른 그룹을 고른 뒤 늦게 온 항목은 버려진다.
  const itemsQuery = useScopedQuery({
    scopeId: null,
    targetId: `admin-code-items:${groupCode}`,
    enabled: groupCode !== null,
    load: (ctx) => codesApi.items(groupCode!, ctx),
  });
  const itemList = itemsQuery.data;
  const items = itemList && withConfirmed(itemList, confirmed, groupCode);
  // 편집 중에도 기본 그룹은 바뀔 수 있어, 충돌한 항목은 화면의 그룹이 아니라 편집을 시작한 그룹에서 읽는다.
  // 시도마다 대상이 달라 닫은 창이나 앞선 시도의 늦은 응답은 버려진다.
  const editedGroup = editor?.kind === 'item' ? editor.groupCode : null;
  const latestItemsQuery = useScopedQuery({
    scopeId: null,
    targetId: `admin-code-latest-items:${latestAttempt}:${editedGroup}`,
    enabled: latestWanted && editedGroup !== null,
    load: (ctx) => codesApi.items(editedGroup!, ctx),
  });

  // 한 번에 하나만 저장한다. 저장 중에는 창을 닫지 않으므로 늦은 실패가 조용히 사라지지 않는다.
  const write = useScopedMutation<Write, Written>({
    scopeId: null,
    targetId: 'admin-code-write',
    send: async (input, version, ctx) =>
      input.kind === 'group'
        ? { kind: 'group', value: await codesApi.saveGroup(input.body, input.create ? undefined : version, ctx) }
        : { kind: 'item', value: await codesApi.saveItem(input.groupCode, input.body, input.id, version, ctx) },
  });
  useForbidden(onForbidden, groupsQuery.error, itemsQuery.error, latestItemsQuery.error, write.error);

  // 거절된 버전은 창을 닫고 다시 열어도 다시 보내지 않는다. 더 높은 버전을 받으면 저절로 풀린다.
  const rejectionOf = (row: CodeGroup | CodeItem) => {
    const [code, id] = 'groupCode' in row ? [row.groupCode, row.id] : [row.code, null];
    return rejections.find((r) => r.id === id && r.groupCode === code && !isNewer(row, r)) ?? null;
  };
  const reject = (rejected: Rejection) =>
    setRejections((prev) => [...prev.filter((r) => r.id !== rejected.id || r.groupCode !== rejected.groupCode), rejected]);
  const editorRejection = editor?.base ? rejectionOf(editor.base) : null;

  const { clearError } = write;
  const reload = () => {
    void groupsQuery.reload();
    void itemsQuery.reload();
  };

  // 최신 상태를 부른 조회가 끝나면 창의 바탕값과 버전만 바꾼다. 고친 값은 창이 들고 있다.
  const editorQuery = editor?.kind === 'item' ? latestItemsQuery : groupsQuery;
  const latestItems = latestItemsQuery.data?.items;
  useEffect(() => {
    if (!editor || !latestWanted || editorQuery.status !== 'ready') return;
    setLatestWanted(false);
    const next: Editor =
      editor.kind === 'group'
        ? { ...editor, base: groups.find((g) => g.code === editor.base?.code) ?? null }
        : { ...editor, base: latestItems?.find((i) => i.id === editor.base?.id && i.groupCode === editor.groupCode) ?? null };
    // 이미 확인한 것보다 낮은 응답은 최신이 아니다. 목록에는 확인한 그룹이 남는다.
    const outdated = editor.kind === 'group' && next.base !== null && !groupList?.items.some((g) => g === next.base);
    // 충돌한 버전보다 새 값을 찾지 못했으면 충돌을 풀지 않는다. 추가하던 창에는 견줄 버전이 없다.
    if (editor.base && (!next.base || outdated || !isNewer(next.base, editor.base) || (editorRejection && !isNewer(next.base, editorRejection)))) {
      setLatestFailure(LATEST_UNCONFIRMED);
      return;
    }
    // 응답이 반영된 직후 닫은 창은 되살리지 않는다. 다시 연 창은 다른 객체다.
    setEditor((current) => (current === editor ? next : current));
    clearError();
    // 다시 조회하지 않고 뒤의 목록에도 반영한다. 창을 닫고 바로 다시 열어도 이전 버전으로 시작하지 않는다.
    if (editor.kind === 'item' && latestItems) setConfirmed({ groupCode: editor.groupCode, items: latestItems, over: itemList });
  }, [editor, latestWanted, editorQuery.status, groups, groupList, latestItems, itemList, editorRejection, clearError]);

  const open = (next: Editor) => {
    if (write.pending) return;
    setNotice(null);
    setLatestWanted(false);
    setLatestFailure(null);
    setToggleRejection(null);
    clearError();
    setEditor(next);
  };
  const close = () => {
    if (write.pending) return;
    // 다 읽기 전에 닫아도 보고 있는 목록은 최신으로 맞춘다.
    if (latestItemsQuery.status === 'loading' && editedGroup === groupCode) void itemsQuery.reload();
    setEditor(null);
    setSaved(null);
    setLatestWanted(false);
    setLatestFailure(null);
    clearError();
  };

  const save = async (input: Write, version: number, message: (written: Written) => string, review = false) => {
    if (write.pending) return;
    setNotice(null);
    // 닫은 창이 부른 목록이 늦게 와 편집 중인 그룹의 새 버전을 이미 알면, 보내지 않고 알린다.
    const known = input.kind === 'group' && !input.create ? groups.find((g) => g.code === input.body.code) : undefined;
    if (known && isNewer(known, { version })) {
      clearError();
      reject({ groupCode: known.code, id: null, version, error: NOT_SENT });
      return;
    }
    const outcome = await write.run(input, version);
    if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      if (input.kind === 'group' && !input.create) reject({ groupCode: input.body.code, id: null, version, error: outcome.error });
      if (input.kind === 'item' && input.id !== undefined) reject({ groupCode: input.groupCode, id: input.id, version, error: outcome.error });
    }
    if (outcome.kind !== 'applied') return;
    const { result } = outcome;
    if (result.kind === 'group') setKnownGroups((prev) => remember(prev, [result.value]));
    if (review) setSaved(outcome.result);
    else setEditor(null);
    setNotice(message(outcome.result));
    if (input.kind === 'group' && input.create) setPicked(outcome.result.value.code);
    reload();
  };
  const toggle = (target: Written) => {
    const rejection = write.pending ? null : rejectionOf(target.value);
    setToggleRejection(rejection?.error ?? null);
    if (rejection) {
      setNotice(null);
      // 앞서 실패한 다른 그룹의 오류가 이 그룹의 안내를 가리지 않는다.
      if (target.kind === 'group') clearError();
      return;
    }
    const active = !target.value.active;
    const input: Write =
      target.kind === 'group'
        ? { kind: 'group', create: false, body: groupBody(target.value, active) }
        : { kind: 'item', groupCode: target.value.groupCode, id: target.value.id, body: itemBody(target.value, active) };
    void save(input, target.value.version, (w) => `${nameOf(w)}을(를) ${active ? '재활성화' : '비활성화'}했습니다.`);
  };

  const groupsError = toDisplayError(groupsQuery.error);
  const itemsError = toDisplayError(itemsQuery.error);

  return (
    <div className="space-y-4" data-testid="admin-codes-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <h2 className="text-base font-semibold text-carbon-ink">공통 코드</h2>
          <p className="text-xs text-carbon-ink-muted [overflow-wrap:anywhere]">
            새 품목 창에서는 측정 단위(UNIT_OF_MEASURE) 그룹의 활성 코드 중 16자 이하만 추천합니다.
            공통 코드는 대문자로 저장됩니다. mm, kg처럼 소문자가 필요하면 품목에 직접 입력하세요.
          </p>
        </div>
        <Button size="sm" data-testid="code-group-create-btn" onClick={() => open({ kind: 'group', base: null })}>
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          그룹 추가
        </Button>
      </div>

      <div role="status" data-testid="code-notice">
        {notice && <p className="border border-carbon-success border-l-4 bg-carbon-canvas p-3 text-sm text-carbon-ink">{notice}</p>}
      </div>
      {!editor && (
        <ErrorBanner
          error={toDisplayError(write.error ?? toggleRejection)}
          onReload={() => {
            clearError();
            setToggleRejection(null);
            reload();
          }}
          onDismiss={() => {
            clearError();
            setToggleRejection(null);
          }}
        />
      )}
      {groupsError && (
        <div className="space-y-2">
          <ErrorBanner error={groupsError} />
          <Button variant="tertiary" size="sm" onClick={reload} data-testid="code-groups-retry">
            코드 그룹 다시 읽기
          </Button>
        </div>
      )}

      {!groupsQuery.data ? (
        groupsQuery.status === 'loading' && <LoadingState label="코드 그룹을 불러오는 중입니다..." />
      ) : groups.length === 0 ? (
        <EmptyState title="등록된 코드 그룹이 없습니다." description="그룹을 추가한 뒤 코드 항목을 등록하세요." />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[18rem_minmax(0,1fr)] gap-4 items-start">
          <ul
            aria-label="코드 그룹 목록"
            className="border border-carbon-hairline bg-carbon-canvas max-h-64 lg:max-h-[70vh] overflow-y-auto"
          >
            {groups.map((g) => (
              <li key={g.code} className="border-b border-carbon-hairline last:border-b-0">
                <button
                  type="button"
                  aria-current={g.code === groupCode ? 'true' : undefined}
                  data-testid={`code-group-${g.code}`}
                  onClick={() => {
                    setPicked(g.code);
                    setNotice(null);
                  }}
                  className={`w-full text-left px-3 py-2.5 border-l-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus ${
                    g.code === groupCode ? 'border-l-carbon-accent bg-carbon-selected' : 'border-l-transparent hover:bg-carbon-hover'
                  }`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="min-w-0 text-sm font-medium text-carbon-ink [overflow-wrap:anywhere]">{g.nameKo}</span>
                    {!g.active && <ActiveBadge active={false} />}
                  </span>
                  <span className="block font-mono-num text-xs text-carbon-ink-muted [overflow-wrap:anywhere]">{g.code}</span>
                </button>
              </li>
            ))}
          </ul>

          <section aria-label="선택한 코드 그룹" className="min-w-0 space-y-3">
            {group && (
              <div className="border border-carbon-hairline bg-carbon-surface-1 p-4 space-y-3" data-testid="code-group-detail">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="min-w-0 text-sm font-semibold text-carbon-ink [overflow-wrap:anywhere]">
                      {group.nameKo} <span className="font-normal text-carbon-ink-muted">({group.nameEn})</span>
                    </h3>
                    <ActiveBadge active={group.active} />
                    {group.systemLocked && (
                      <span className="inline-flex items-center gap-1 text-xs text-carbon-ink-muted" title={LOCKED_REASON}>
                        <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                        시스템 그룹
                      </span>
                    )}
                  </div>
                  <p className="font-mono-num text-xs text-carbon-ink-muted [overflow-wrap:anywhere]">{group.code}</p>
                  {group.description && (
                    <p className="text-xs text-carbon-ink whitespace-pre-line [overflow-wrap:anywhere]">{group.description}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="tertiary" size="sm" data-testid="code-group-edit-btn" onClick={() => open({ kind: 'group', base: group })}>
                    그룹 수정
                  </Button>
                  <Button
                    variant="tertiary"
                    size="sm"
                    data-testid="code-group-toggle-btn"
                    aria-disabled={write.pending}
                    disabled={group.systemLocked && group.active}
                    disabledReason={LOCKED_REASON}
                    onClick={() => toggle({ kind: 'group', value: group })}
                  >
                    {group.active ? '그룹 비활성화' : '그룹 재활성화'}
                  </Button>
                  <Button
                    size="sm"
                    data-testid="code-item-create-btn"
                    disabled={!items}
                    onClick={() =>
                      open({
                        kind: 'item',
                        base: null,
                        groupCode: group.code,
                        nextSort: items && items.length > 0 ? Math.min(MAX_INT, items[items.length - 1].sortOrder + 10) : 10,
                      })
                    }
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    항목 추가
                  </Button>
                </div>
                {!group.active && (
                  <p className="text-xs text-carbon-ink-muted">비활성 그룹의 코드는 다른 화면에서 조회되지 않습니다.</p>
                )}
              </div>
            )}

            {itemsError && (
              <div className="space-y-2">
                <ErrorBanner error={itemsError} />
                <Button variant="tertiary" size="sm" onClick={() => void itemsQuery.reload()} data-testid="code-items-retry">
                  코드 항목 다시 읽기
                </Button>
              </div>
            )}
            {!items ? (
              itemsQuery.status === 'loading' && <LoadingState label="코드 항목을 불러오는 중입니다..." />
            ) : items.length === 0 ? (
              <EmptyState title="등록된 코드 항목이 없습니다." />
            ) : (
              <TableScroll label="코드 항목 표" className="border border-carbon-hairline bg-carbon-canvas">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted whitespace-nowrap">
                      <th className="py-2.5 px-4 font-semibold">순서</th>
                      <th className="py-2.5 px-4 font-semibold">코드</th>
                      <th className="py-2.5 px-4 font-semibold">이름</th>
                      <th className="py-2.5 px-4 font-semibold">상태</th>
                      <th className="py-2.5 px-4 font-semibold text-right">관리</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr key={item.id} className="border-b border-carbon-hairline hover:bg-carbon-hover" data-testid={`code-item-row-${item.code}`}>
                        <td className="py-3 px-4 font-mono-num text-xs">{item.sortOrder}</td>
                        <td className="cell-number py-3 px-4 font-mono-num text-xs font-semibold">{item.code}</td>
                        <td className="cell-name py-3 px-4">
                          <div className="text-carbon-ink">{item.nameKo}</div>
                          <div className="text-xs text-carbon-ink-muted">{item.nameEn}</div>
                          {item.extraJson && <div className="font-mono-num text-xs text-carbon-ink-muted mt-0.5">{item.extraJson}</div>}
                        </td>
                        <td className="py-3 px-4">
                          <ActiveBadge active={item.active} />
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              variant="tertiary"
                              size="sm"
                              aria-label={`${item.code} 수정`}
                              data-testid={`code-item-edit-${item.code}`}
                              onClick={() => open({ kind: 'item', base: item, groupCode: item.groupCode, nextSort: item.sortOrder })}
                            >
                              수정
                            </Button>
                            <Button
                              variant="tertiary"
                              size="sm"
                              // disabled로 막으면 저장하는 동안 키보드 초점을 잃는다.
                              aria-disabled={write.pending}
                              aria-label={`${item.code} ${item.active ? '비활성화' : '재활성화'}`}
                              data-testid={`code-item-toggle-${item.code}`}
                              onClick={() => toggle({ kind: 'item', value: item })}
                            >
                              {item.active ? '비활성화' : '재활성화'}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            )}
          </section>
        </div>
      )}

      {editor && (
        <CodeEditorModal
          editor={editor}
          saved={saved}
          pending={write.pending}
          error={write.error ?? editorRejection?.error ?? null}
          loadingLatest={latestWanted && editorQuery.status !== 'error'}
          latestError={latestWanted ? editorQuery.error : latestFailure}
          onLoadLatest={() => {
            setLatestFailure(null);
            setLatestWanted(true);
            if (editor.kind === 'group') void groupsQuery.reload();
            else setLatestAttempt((n) => n + 1);
          }}
          onSave={(input, review) =>
            void save(input, editor.base?.version ?? 0, (w) => `${nameOf(w)}을(를) ${editor.base ? '수정' : '추가'}했습니다.`, review)
          }
          onDismissError={clearError}
          onClose={close}
        />
      )}
    </div>
  );
};

function groupBody({ code, nameKo, nameEn, description }: CodeGroup, active: boolean): GroupInput {
  return { code, nameKo, nameEn, description, active };
}
function itemBody({ code, nameKo, nameEn, sortOrder, extraJson }: CodeItem, active: boolean): ItemInput {
  return { code, nameKo, nameEn, sortOrder, extraJson, active };
}

type TextField = HTMLInputElement | HTMLTextAreaElement;
type SelectionProps = {
  children: React.ReactNode;
  form: React.RefObject<HTMLFormElement | null>;
  groupBase: CodeGroup | null;
};
type Selected = {
  field: TextField;
  value: string;
  start: number;
  end: number;
  direction?: 'forward' | 'backward' | 'none';
} | null;

/**
 * 값이 바뀌면 브라우저가 선택을 풀고 커서를 끝에 둔다. 전체 선택은 새 값 전체로 늘리고,
 * 그룹 충돌 복구를 위한 직접 조회에서는 부분 선택과 커서도 새 값의 길이 안에서 유지한다.
 *
 * React가 DOM을 고치기 직전에 읽고 고친 직후에 되살린다. 둘 사이에는 사용자의 입력이 끼어들 수 없어,
 * 먼저 옮긴 초점이나 친 글자를 되돌리지 않는다. 훅에는 고치기 직전 시점이 없어 클래스로 둔다.
 */
class KeepSelection extends React.Component<SelectionProps> {
  getSnapshotBeforeUpdate({ groupBase: previous }: SelectionProps): Selected {
    const field = document.activeElement;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return null;
    const { value, selectionStart: start, selectionEnd: end } = field;
    if (start === null || end === null) return null;
    // 열린 창의 편집 기준은 직접 요청한 최신 조회가 성공할 때만 바뀐다.
    const { groupBase, form } = this.props;
    if (
      previous && groupBase && previous.code === groupBase.code && isNewer(groupBase, previous) &&
      form.current?.contains(field) && ['code-editor-nameKo', 'code-editor-nameEn', 'code-editor-description'].includes(field.id)
    ) {
      return { field, value, start, end, direction: field.selectionDirection ?? undefined };
    }
    return value && start === 0 && end === value.length ? { field, value, start, end } : null;
  }

  componentDidUpdate(_props: unknown, _state: unknown, selected: Selected) {
    if (!selected) return;
    const { field, value, start, end, direction } = selected;
    if (!field.isConnected || field !== document.activeElement || field.value === value) return;
    const length = field.value.length;
    const full = value.length > 0 && start === 0 && end === value.length;
    field.setSelectionRange(Math.min(start, length), full ? length : Math.min(end, length), direction);
  }

  render() {
    return this.props.children;
  }
}

/** 초점이 안내 영역 밖의 조작 요소에 있다. 누른 버튼이 사라졌거나 창의 빈 곳을 눌렀으면 false다. */
function movedElsewhere(messages: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.tabIndex >= 0 && !messages?.contains(active);
}

/** Enter로 보낸 이름은 복사할 수 있게 하되, 결과를 살펴보는 동안 폼 제출이나 목록 조작으로 이어지지 않는다. */
function SubmittedNames({ value }: { value: GroupInput | ItemInput }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(['nameKo', 'nameEn'] as const).map((field) => (
        <label key={field} className="min-w-0 text-xs font-semibold">
          {FIELD_LABELS[field]}
          <input className="carbon-input mt-1 font-normal read-only:bg-carbon-canvas read-only:border read-only:border-carbon-hairline-medium" readOnly value={value[field]} />
        </label>
      ))}
    </div>
  );
}

const CodeEditorModal: React.FC<{
  saved: Written | null;
  editor: Editor;
  pending: boolean;
  error: unknown;
  /** 충돌 뒤 최신 상태를 읽는 중이다. */
  loadingLatest: boolean;
  /** 최신 상태를 읽지 못한 오류. */
  latestError: unknown;
  onLoadLatest: () => void;
  onSave: (input: Write, review: boolean) => void;
  onDismissError: () => void;
  onClose: () => void;
}> = ({ editor, saved, pending, error, loadingLatest, latestError, onLoadLatest, onSave, onDismissError, onClose }) => {
  /** 직접 고친 칸만 담는다. 고치지 않은 칸은 최신 상태를 불러오면 그 값을 따라가 남의 변경을 되돌리지 않는다. */
  const [draft, setDraft] = useState<Partial<Values>>({});
  const [submission, setSubmission] = useState<{ input: Write; review: boolean } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [previous, setPrevious] = useState<{ base: Values; changed: Field[] } | null>(null);
  const base = baseValues(editor);
  const values = { ...base, ...draft };
  const creating = !editor.base;
  const noun = editor.kind === 'group' ? '코드 그룹' : '코드 항목';
  const notSent = error === NOT_SENT;
  const stale = notSent || isStaleVersion(error);
  const formRef = useRef<HTMLFormElement>(null);
  // 연결이 끊겨도 서버에서는 이미 저장했을 수 있다. 이때는 버튼으로 보낸 값도 확인할 수 있게 한다.
  const unconfirmed = error instanceof ApiError && error.status === 0;
  const submitted = submission?.review || unconfirmed ? submission?.input : null;
  const latestLoaded = previous !== null && !stale && !loadingLatest && !latestError && !unconfirmed;
  // 매번 직전 버전과 비교하되, 다음 충돌이 다른 칸에서 나도 앞서 확인한 변경을 잊지 않는다.
  const changed = previous
    ? FIELDS[editor.kind].filter((f) => previous.changed.includes(f) || base[f] !== previous.base[f])
    : [];
  const overlapping = changed.filter((f) => draft[f] !== undefined && base[f] !== draft[f]);

  const messageRef = useRef<HTMLDivElement | null>(null);
  const wasLoadingLatest = useRef(false);
  const opened = useRef(false);
  // 재조회 버튼이 사라지는 커밋에서 바로 복귀해야 다음 Tab이 모달 닫기로 가지 않는다.
  useLayoutEffect(() => {
    const finishedReload = wasLoadingLatest.current && !loadingLatest;
    wasLoadingLatest.current = loadingLatest;
    // 처음부터 막힌 채 연 창의 초점은 Modal이 옮긴다. 먼저 옮기면 닫을 때 돌아갈 곳을 잃는다.
    if (!opened.current) {
      opened.current = true;
      return;
    }
    // 재시도를 시작하며 이전 오류가 사라져도 누른 버튼의 초점을 유지한다.
    if (loadingLatest || (!pending && !saved && !formError && !error && !latestError && !latestLoaded)) return;
    if (finishedReload && movedElsewhere(messageRef.current)) return;
    // 처리 중 이미 확인 중인 이름은 응답이 와도 같은 칸과 선택을 유지한다.
    if (document.activeElement instanceof HTMLInputElement && messageRef.current?.contains(document.activeElement)) return;
    messageRef.current?.focus();
  }, [pending, saved, loadingLatest, formError, error, latestError, latestLoaded]);

  const loadLatest = () => {
    setSubmission(null);
    setPrevious({ base, changed });
    onLoadLatest();
  };
  const submit = (review: boolean) => {
    // 낡은 버전으로는 다시 보내지 않는다. 최신 상태를 본 뒤 사용자가 직접 다시 저장한다.
    if (pending || loadingLatest || stale) return;
    const problem = validate(editor.kind, values);
    setFormError(problem);
    if (problem) return;
    const input = toWrite(editor, values);
    setSubmission({ input, review });
    onSave(input, review);
  };

  if (saved) {
    return (
      <Modal open title={`${noun} 저장 완료`} onClose={onClose} testId="code-save-result">
        <div ref={messageRef} tabIndex={-1} role="status" className="space-y-4 text-sm [overflow-wrap:anywhere]">
          <p>{nameOf(saved)}을(를) 저장했습니다. 아래 값은 읽기 전용입니다.</p>
          <SubmittedNames key="names" value={saved.value} />
          {saved.kind === 'item' && <p>정렬 순서 {saved.value.sortOrder}</p>}
        </div>
        <Button onClick={onClose}>목록으로 돌아가기</Button>
      </Modal>
    );
  }

  return (
    <Modal
      open
      title={`${noun} ${creating ? '추가' : '수정'}`}
      subtitle={editor.kind === 'item' ? editor.groupCode : editor.base?.code}
      onClose={onClose}
      testId="code-editor-modal"
    >
      <div ref={messageRef} tabIndex={-1} className="space-y-4 empty:hidden focus:outline-none" data-testid="code-editor-messages">
        {pending && <p role="status">저장 중입니다. 완료될 때까지 입력할 수 없습니다.</p>}
        {submitted && !pending && <p>{notSent ? '저장하려던 이름입니다.' : '제출한 이름입니다.'} 읽기 전용입니다.</p>}
        {submitted && <SubmittedNames key="names" value={submitted.body} />}
        <ErrorBanner error={formError} />
        {notSent ? (
          <div className="space-y-2">
            <ErrorBanner error={NOT_SENT} />
            <Button size="sm" onClick={loadLatest} data-testid="stale-reload-btn">
              최신 데이터 다시 불러오기
            </Button>
          </div>
        ) : (
          <ErrorBanner
            error={unconfirmed
              ? '저장 결과를 확인할 수 없습니다. 다시 저장하기 전에 목록에서 반영 여부를 확인하세요.'
              : toDisplayError(error)}
            onReload={loadLatest}
            onDismiss={stale ? undefined : () => {
              setSubmission(null);
              onDismissError();
              if (!previous) document.getElementById('code-editor-nameKo')?.focus();
            }}
          />
        )}
        {latestError !== null && <ErrorBanner error={typeof latestError === 'string' ? latestError : toDisplayError(latestError)} />}
        {loadingLatest && <LoadingState label="최신 상태를 불러오는 중입니다..." />}
        {latestLoaded && !pending && (
          <div role="status" className="border border-carbon-hairline bg-carbon-surface-1 p-3 text-xs text-carbon-ink space-y-1" data-testid="code-editor-latest">
            <p>최신 상태를 불러왔습니다. 직접 고친 값은 그대로 두었습니다. 확인한 뒤 다시 저장하세요.</p>
            {overlapping.map((f) => (
              <p key={f} className="[overflow-wrap:anywhere]">
                다른 사용자가 저장한 {FIELD_LABELS[f]}: <strong>{base[f] || '(비어 있음)'}</strong>
              </p>
            ))}
          </div>
        )}
      </div>

      <form
        ref={formRef}
        onSubmit={(event) => {
          event.preventDefault();
          submit(false);
        }}
        className="space-y-4"
        noValidate
      >
        <KeepSelection form={formRef} groupBase={editor.kind === 'group' ? editor.base : null}>
          {FIELDS[editor.kind].map((field) => {
            const id = `code-editor-${field}`;
            const required = field !== 'description' && field !== 'extraJson';
            const fixed = field === 'code' && editor.kind === 'group' && !creating;
            const props = {
              id,
              'data-testid': id,
              value: values[field],
              required,
              disabled: fixed,
              readOnly: pending,
              maxLength: MAX_LENGTH[field],
              'aria-describedby': field === 'code' || field === 'sortOrder' ? `${id}-help` : undefined,
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                setDraft((prev) => ({ ...prev, [field]: e.target.value })),
            };
            return (
              <div key={field}>
                <label htmlFor={id} className="block text-xs font-semibold text-carbon-ink mb-1">
                  {FIELD_LABELS[field]}
                  {required && ' *'}
                </label>
                {required ? (
                  <input
                    type="text"
                    autoComplete="off"
                    onKeyDown={(event) => {
                      // 버튼의 Enter·Space는 기본 동작을 유지하고, 조합 확정은 브라우저에 맡긴다.
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                      event.preventDefault();
                      submit(true);
                    }}
                    className={`carbon-input ${field === 'code' || field === 'sortOrder' ? 'font-mono-num' : ''}`}
                    {...props}
                  />
                ) : (
                  <textarea rows={3} className={`carbon-input ${field === 'extraJson' ? 'font-mono-num' : ''}`} {...props} />
                )}
                {field === 'code' && (
                  <p id={`${id}-help`} className="mt-1 text-xs text-carbon-ink-muted">
                    {fixed ? '그룹 코드는 바꿀 수 없습니다.' : '영문, 숫자, . _ - 로 입력하면 대문자로 저장합니다.'}
                  </p>
                )}
                {field === 'sortOrder' && (
                  <p id={`${id}-help`} className="mt-1 text-xs text-carbon-ink-muted">
                    작은 수가 먼저 나오고, 같으면 코드 순서로 나옵니다.
                  </p>
                )}
              </div>
            );
          })}
        </KeepSelection>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="tertiary" onClick={onClose} disabled={pending}>
            닫기
          </Button>
          <Button type="submit" data-testid="code-editor-submit" disabled={pending || loadingLatest || stale}>
            {pending ? '저장 중...' : creating ? '추가' : '저장'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
