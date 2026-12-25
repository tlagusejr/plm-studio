import { createContext, useContext } from 'react';

export interface ProjectWriteEvent {
  sessionEpoch: number;
  projectId: string;
  projectVersion?: number;
  /** 이벤트를 발행한 프로젝트 상세 방문 ID. 같은 방문 인스턴스는 자체 reload로 반영하므로 중복 재조회하지 않는다. */
  sourceId: number | null;
  /** 모듈 전역 완료 순번. */
  seq: number;
}

export type ProjectWriteListener = (event: ProjectWriteEvent) => void;

export interface ProjectWriteSyncScope {
  projectId: string;
  sourceId: number;
  /** 해당 프로젝트 상세 방문이 아직 같은 세션·프로젝트로 마운트되어 있는지. */
  isActive: () => boolean;
}

const listenersByKey = new Map<string, Set<ProjectWriteListener>>();
let nextSourceId = 1;
let nextEventSeq = 1;

function makeKey(sessionEpoch: number, projectId: string): string {
  return `${sessionEpoch}:${projectId}`;
}

export function nextProjectWriteSourceId(): number {
  const id = nextSourceId;
  nextSourceId += 1;
  return id;
}

/**
 * `(sessionEpoch, projectId)` 단위로 프로젝트 쓰기 완료 이벤트를 구독한다.
 * 반환된 해제 함수를 언마운트 시 호출하면 빈 Set과 키까지 함께 정리되어 누수가 남지 않는다.
 */
export function subscribeProjectWrite(
  sessionEpoch: number,
  projectId: string,
  listener: ProjectWriteListener,
): () => void {
  if (!projectId) return () => {};
  const key = makeKey(sessionEpoch, projectId);
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

/**
 * 완료된 프로젝트 쓰기를 같은 `(sessionEpoch, projectId)` 구독자에게 알린다.
 * `sessionEpoch`가 다른 화면(사용자 전환 후)에는 전달되지 않는다.
 */
export function publishProjectWrite(event: Omit<ProjectWriteEvent, 'seq'>): void {
  if (!event.projectId) return;
  const key = makeKey(event.sessionEpoch, event.projectId);
  const current = listenersByKey.get(key);
  if (!current || current.size === 0) return;

  const published: ProjectWriteEvent = {
    ...event,
    seq: nextEventSeq++,
  };
  for (const listener of [...current]) {
    listener(published);
  }
}

/** 현재 등록된 구독자 수를 반환한다. 테스트에서 언마운트 정리 누수를 검증할 때 사용한다. */
export function getProjectWriteSubscriberCount(sessionEpoch?: number, projectId?: string): number {
  if (sessionEpoch !== undefined && projectId !== undefined) {
    return listenersByKey.get(makeKey(sessionEpoch, projectId))?.size ?? 0;
  }
  let total = 0;
  for (const set of listenersByKey.values()) {
    total += set.size;
  }
  return total;
}

export const ProjectWriteSyncContext = createContext<ProjectWriteSyncScope | null>(null);

export function useProjectWriteSyncScope(): ProjectWriteSyncScope | null {
  return useContext(ProjectWriteSyncContext);
}
