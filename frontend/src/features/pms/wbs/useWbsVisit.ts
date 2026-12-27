import { useMemo } from 'react';

type Reload = () => Promise<void>;

// 저장을 시작한 탭과 응답을 받는 탭이 달라도 같은 방문의 현재 편집 창만 보호한다.
export function useWbsVisit(visitId: number) {
  return useMemo(() => {
    let pending: Reload | null = null;
    return {
      editing: false,
      reloadWbs: null as Reload | null,
      defer(reload: Reload) {
        pending = reload;
      },
      hasPending() {
        return pending !== null;
      },
      clear() {
        pending = null;
      },
      flush() {
        const reload = pending;
        pending = null;
        return reload?.();
      },
    };
  }, [visitId]);
}
