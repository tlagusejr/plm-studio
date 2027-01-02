import { useCallback, useRef, useState } from 'react';
import type { ScopedQuery } from '../../../hooks';

/**
 * 저장에 성공했지만 아직 다시 읽지 못했는지. 저장하던 때의 내용이 그대로 화면에 있는 동안만 참이고, 새로 읽거나 대상이 바뀌면 끝난다.
 *
 * [change]는 그동안 옛값 대신 보여 줄 저장한 변경이다.
 */
export function useSavedUnread<Change = never>({ data }: Pick<ScopedQuery<unknown>, 'data'>) {
  const dataRef = useRef(data);
  dataRef.current = data;
  const [saved, setSaved] = useState<{ over: unknown; change?: Change } | null>(null);
  const current = saved !== null && saved.over !== null && saved.over === data ? saved : null;
  const markSaved = useCallback((change?: Change) => {
    const over = dataRef.current;
    // 앞선 변경도 아직 읽지 못했으면 함께 남긴다.
    setSaved((prev) => ({ over, change: change ?? (prev?.over === over ? prev?.change : undefined) }));
  }, []);
  return { unread: current !== null, change: current?.change, markSaved };
}
