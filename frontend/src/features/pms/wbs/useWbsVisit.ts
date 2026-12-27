import { useMemo } from 'react';

type Reload = () => Promise<void>;

// 저장을 시작한 탭과 응답을 받는 탭이 달라도 같은 방문의 현재 편집 창만 보호한다.
export function useWbsVisit(visitId: number) {
  return useMemo(() => {
    let pending: Reload | null = null;
    return {
      editing: false,
      reloadWbs: null as Reload | null,
      // 편집을 마치며 시작한 조회의 단계. 상세를 읽는 중이면 detail, 그 버전에 맞춰 WBS를 다시 읽는 중이면 wbs이다.
      afterEdit: null as 'detail' | 'wbs' | null,
      // 접근 거절로 WBS를 지우기 직전, 함께 사라질 요소에 초점이 있었는지.
      focusLost: false,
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
