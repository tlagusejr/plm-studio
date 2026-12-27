import { useLayoutEffect, useMemo, useRef, type FocusEvent } from 'react';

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

/**
 * 초점을 둔 요소가 화면 갱신으로 사라져 초점이 본문으로 빠지면 알린다. 돌려주는 속성을 감시할 영역에 붙인다.
 * 이용자가 다른 곳으로 옮기거나 직접 비운 초점은 알리지 않는다. 요소가 남아 있으면 초점도 그대로 둔다.
 */
export function useVanishedFocus(onVanished: (element: HTMLElement) => void) {
  const held = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const element = held.current;
    if (!element || element.isConnected) return;
    held.current = null;
    if (document.activeElement === document.body) onVanished(element);
  });
  return {
    onFocus: (event: FocusEvent<HTMLElement>) => {
      // 창은 body에 그려지지만 React 이벤트는 이 영역까지 올라온다. 창의 초점은 창이 관리한다.
      held.current = event.currentTarget.contains(event.target) ? event.target : null;
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      // 브라우저 창만 바꾼 경우에는 초점을 둔 요소가 그대로다.
      if (document.activeElement !== event.target) held.current = null;
    },
  };
}
