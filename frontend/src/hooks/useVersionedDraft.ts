import { useCallback, useRef, useState } from 'react';
import { useTargetKey, type TargetParts } from './targetKey';

export interface VersionedSnapshot<T> {
  value: T;
  /** 응답의 scopeVersion. */
  version: number;
}

/** 저장을 보낸 순간의 초안. 응답이 오면 그대로 markSaved에 돌려준다. */
export interface DraftSubmission<T> {
  value: T;
  /** 편집을 시작한 기준 버전. If-Match로 보낸다. */
  baseVersion: number;
  revision: number;
  /** 보낸 대상과 방문. 대상을 떠난 뒤의 markSaved는 같은 대상으로 되돌아와도 무시된다. */
  key: string;
}

export interface VersionedDraft<T> {
  /** 아직 스냅샷이 없으면 null이다. */
  value: T | null;
  baseVersion: number | null;
  dirty: boolean;
  /** 편집 중 서버가 앞서 나갔을 때의 최신본. 초안을 대신하지 않고 안내에만 쓴다. */
  remote: VersionedSnapshot<T> | null;
  edit: (change: (current: T) => T) => void;
  /** 저장 요청에 쓸 초안과 기준 버전을 함께 고정한다. */
  submission: () => DraftSubmission<T> | null;
  /** 저장 성공. 요청 뒤 더 편집했으면 그 편집은 새 버전 위에 유지한다. */
  markSaved: (submitted: DraftSubmission<T>, saved: VersionedSnapshot<T>) => void;
  /** 사용자가 내 변경을 버리고 최신본을 받는다. */
  discard: () => void;
  /** 사용자가 최신본을 확인한 뒤 내 변경을 그 버전 위에 유지한다. 저장하면 최신본을 덮어쓴다. */
  rebase: () => void;
}

export interface VersionedDraftOptions<T> extends TargetParts {
  /** 현재 대상의 조회 결과. 조회 중이거나 실패하면 null이며 그동안 초안은 유지된다. */
  snapshot: VersionedSnapshot<T> | null;
  isEqual?: (a: T, b: T) => boolean;
}

interface DraftState<T> {
  key: string;
  base: VersionedSnapshot<T> | null;
  value: T | null;
  remote: VersionedSnapshot<T> | null;
  revision: number;
  /** 마지막으로 처리한 스냅샷. 렌더마다 새 객체로 와도 값이 같으면 다시 적용하지 않는다. */
  seen: VersionedSnapshot<T> | null;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 편집 시작 버전과 초안을 한 묶음으로 보존한다.
 *
 * - 편집 전이면 새 스냅샷을 그대로 받는다.
 * - 편집 중에는 재조회·409·저장 실패가 초안과 기준 버전을 바꾸지 않는다. 바꾸는 것은 discard, rebase, markSaved뿐이다.
 * - 사용자·범위·대상이 바뀌면 같은 렌더에서 이전 초안을 버린다.
 */
export function useVersionedDraft<T>({ scopeId, targetId, snapshot, isEqual = sameJson }: VersionedDraftOptions<T>): VersionedDraft<T> {
  const { key, keyRef } = useTargetKey({ scopeId, targetId });
  const [stored, setStored] = useState<DraftState<T>>(() => absorb(empty<T>(key), snapshot, isEqual));

  let state = stored.key === key ? stored : empty<T>(key);
  state = absorb(state, snapshot, isEqual);
  // 렌더 중 보정: 이전 대상의 초안이 한 프레임도 보이지 않는다.
  if (state !== stored) setStored(state);

  const stateRef = useRef(state);
  stateRef.current = state;

  const update = useCallback(
    (change: (prev: DraftState<T>) => DraftState<T>) => {
      const prev = stateRef.current;
      if (prev.key !== keyRef.current) return;
      const next = change(prev);
      if (next === prev) return;
      // 같은 이벤트에서 이어 부르는 edit·submission이 최신 초안을 보도록 바로 반영한다.
      stateRef.current = next;
      setStored(next);
    },
    [keyRef],
  );

  const edit = useCallback(
    (change: (current: T) => T) =>
      update((prev) => (prev.value === null ? prev : { ...prev, value: change(prev.value), revision: prev.revision + 1 })),
    [update],
  );

  const submission = useCallback((): DraftSubmission<T> | null => {
    const { value, base, revision, key: draftKey } = stateRef.current;
    return value === null || base === null ? null : { value, baseVersion: base.version, revision, key: draftKey };
  }, []);

  const markSaved = useCallback(
    (submitted: DraftSubmission<T>, saved: VersionedSnapshot<T>) =>
      update((prev) => {
        if (prev.key !== submitted.key || prev.base === null || saved.version <= prev.base.version) return prev;
        const untouched = prev.revision === submitted.revision;
        return {
          ...prev,
          base: saved,
          value: untouched ? saved.value : prev.value,
          remote: prev.remote && prev.remote.version > saved.version ? prev.remote : null,
        };
      }),
    [update],
  );

  const discard = useCallback(
    () =>
      update((prev) => {
        const target = prev.remote ?? prev.base;
        return target ? { ...prev, base: target, value: target.value, remote: null, revision: prev.revision + 1 } : prev;
      }),
    [update],
  );

  const rebase = useCallback(
    () => update((prev) => (prev.remote ? { ...prev, base: prev.remote, remote: null, revision: prev.revision + 1 } : prev)),
    [update],
  );

  return {
    value: state.value,
    baseVersion: state.base?.version ?? null,
    dirty: isDirty(state, isEqual),
    remote: state.remote,
    edit,
    submission,
    markSaved,
    discard,
    rebase,
  };
}

function empty<T>(key: string): DraftState<T> {
  return { key, base: null, value: null, remote: null, revision: 0, seen: null };
}

function isDirty<T>(state: DraftState<T>, isEqual: (a: T, b: T) => boolean): boolean {
  return state.base !== null && state.value !== null && !isEqual(state.value, state.base.value);
}

function absorb<T>(state: DraftState<T>, snapshot: VersionedSnapshot<T> | null, isEqual: (a: T, b: T) => boolean): DraftState<T> {
  if (!snapshot || (state.seen?.version === snapshot.version && isEqual(state.seen.value, snapshot.value))) return state;
  const seen = snapshot;
  // 저장 직후의 이전 조회 결과처럼 기준보다 오래된 스냅샷은 버린다.
  if (state.base && snapshot.version < state.base.version) return { ...state, seen };
  if (!isDirty(state, isEqual)) return { ...state, seen, base: snapshot, value: snapshot.value, remote: null };
  if (snapshot.version === state.base!.version) return { ...state, seen };
  if (state.remote && snapshot.version < state.remote.version) return { ...state, seen };
  return { ...state, seen, remote: snapshot };
}
