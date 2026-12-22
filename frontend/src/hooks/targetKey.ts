import { useRef, type MutableRefObject } from 'react';
import type { RequestContext } from '../api/client';
import { useSession } from '../context/SessionContext';

export interface TargetParts {
  /** PDM 범위 ID. 범위가 없는 화면(범위 목록)은 null이다. */
  scopeId: string | null;
  /** 범위 안의 대상과 조회 조건. 예: `bom:${bomId}:${revisionId ?? 'latest'}` */
  targetId: string;
}

export interface TargetKey {
  /** 사용자 전환 횟수·로그인·범위·대상을 모두 합친 값. 하나라도 바뀌면 다른 대상이다. */
  key: string;
  /** 비동기 완료 시점에 현재 값을 읽는 ref. */
  keyRef: MutableRefObject<string>;
  /** 사용자와 범위까지만 합친 값의 ref. 같은 범위의 다른 대상으로 옮긴 경우를 구분한다. */
  scopeKeyRef: MutableRefObject<string>;
  getRequestContext: () => RequestContext;
}

/** 공통 훅이 응답의 소속을 판정하는 단일 기준. 화면에서 직접 쓰지 않는다. */
export function useTargetKey({ scopeId, targetId }: TargetParts): TargetKey {
  // 데모 사용자 보정은 sessionEpoch 없이 currentLogin만 바꾸므로 둘 다 넣는다.
  const { sessionEpoch, currentLogin, getRequestContext } = useSession();
  const scopeKey = JSON.stringify([sessionEpoch, currentLogin, scopeId]);
  const key = JSON.stringify([sessionEpoch, currentLogin, scopeId, targetId]);
  const keyRef = useRef(key);
  const scopeKeyRef = useRef(scopeKey);
  keyRef.current = key;
  scopeKeyRef.current = scopeKey;
  return { key, keyRef, scopeKeyRef, getRequestContext };
}
