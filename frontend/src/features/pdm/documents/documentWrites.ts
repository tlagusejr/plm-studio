import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { isAbortError } from '../../../api/client';
import { useSession } from '../../../context/SessionContext';

export type DocumentWriteKind = 'checkout' | 'cancel' | 'checkin';

/** 답을 기다리거나, 떠나 있는 동안 거절된 쓰기. 파일과 메모는 담지 않는다. */
interface DocumentWrite {
  kind: DocumentWriteKind;
  /** 거절된 까닭. null이면 아직 답을 기다린다. */
  error: unknown;
}

export interface DocumentWriteResult {
  kind: DocumentWriteKind;
  saved: boolean;
  /** 떠났다 돌아온 사이의 쓰기다. 보낸 화면은 결과를 받지 못한다. */
  returned: boolean;
}

interface DocumentViewer {
  scopeId: string;
  onSettled: (result: DocumentWriteResult) => void;
  onOtherSaved: () => void;
}

interface DocumentWriteLog {
  writes: Map<string, DocumentWrite>;
  /** 지금 그 문서를 보고 있는 화면. */
  viewers: Map<string, DocumentViewer>;
}

// 화면을 떠났다 돌아와도 남도록 컴포넌트 밖에 둔다. 세션마다 새로 생기는 중단 신호로 나눠 다른 사용자나 다음 로그인에 보이지 않는다.
const logs = new WeakMap<object, DocumentWriteLog>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const logOf = (session: object) => {
  const log = logs.get(session) ?? { writes: new Map(), viewers: new Map() };
  logs.set(session, log);
  return log;
};

/**
 * 한 문서의 체크아웃, 그 취소, 체크인. 답을 기다리는 동안 문서나 화면을 떠났다 돌아와도 같은 쓰기를 또 보내지 않게 한다.
 *
 * 답이 왔을 때 그 문서를 보고 있으면 [onSettled]를 부른다. 보고 있지 않으면 저장된 것은 잊고, 거절된 것은 다시 볼 때 알린다.
 * 저장됐는데 같은 범위의 다른 문서를 보고 있으면 그 화면의 [onOtherSaved]를 부른다. 범위 버전이 올라 그 화면의 버전이 낡았다.
 */
export function useDocumentWrite(
  scopeId: string,
  documentKey: string,
  onSettled: (result: DocumentWriteResult) => void,
  onOtherSaved: () => void,
) {
  const { getRequestContext } = useSession();
  const log = logOf(getRequestContext().signal ?? getRequestContext);
  const write = useSyncExternalStore(subscribe, () => log.writes.get(documentKey));
  const settledRef = useRef(onSettled);
  const otherSavedRef = useRef(onOtherSaved);
  settledRef.current = onSettled;
  otherSavedRef.current = onOtherSaved;

  const put = useCallback(
    (next: DocumentWrite | null) => {
      if (next) log.writes.set(documentKey, next);
      else log.writes.delete(documentKey);
      listeners.forEach((listener) => listener());
    },
    [log, documentKey],
  );

  useEffect(() => {
    const viewer: DocumentViewer = {
      scopeId,
      onSettled: (result) => settledRef.current(result),
      onOtherSaved: () => otherSavedRef.current(),
    };
    log.viewers.set(documentKey, viewer);
    return () => {
      if (log.viewers.get(documentKey) === viewer) log.viewers.delete(documentKey);
    };
  }, [log, scopeId, documentKey]);

  /** 앞선 쓰기가 답을 기다리면 null이다. 아니면 결과를 알릴 함수를 돌려준다. */
  const begin = useCallback(
    (kind: DocumentWriteKind) => {
      const current = log.writes.get(documentKey);
      if (current && current.error === null) return null;
      put({ kind, error: null });
      return ({ saved, returned, error }: { saved: boolean; returned: boolean; error: unknown }) => {
        // 떠나지 않았으면 보낸 화면이 오류를 직접 보인다.
        put(!saved && returned && error !== null && !isAbortError(error) ? { kind, error } : null);
        const viewer = log.viewers.get(documentKey);
        if (viewer) viewer.onSettled({ kind, saved, returned });
        else if (saved) log.viewers.forEach((other) => other.scopeId === scopeId && other.onOtherSaved());
      };
    },
    [log, scopeId, documentKey, put],
  );

  /** 개정과 소유자 변경처럼 [begin]을 쓰지 않는 쓰기의 답. 보낸 방문을 떠난 뒤 저장됐으면 같은 범위의 지금 화면에 알린다. */
  const watchAnswer = useCallback(
    async <R>(answer: Promise<R>): Promise<R> => {
      const visit = log.viewers.get(documentKey);
      const result = await answer;
      if (log.viewers.get(documentKey) !== visit) {
        log.viewers.forEach((viewer) => viewer.scopeId === scopeId && viewer.onOtherSaved());
      }
      return result;
    },
    [log, scopeId, documentKey],
  );

  const pending = write && write.error === null ? write.kind : null;
  const clearError = useCallback(() => {
    if ((log.writes.get(documentKey)?.error ?? null) !== null) put(null);
  }, [log, documentKey, put]);
  return { pending, error: write?.error ?? null, clearError, begin, watchAnswer };
}
