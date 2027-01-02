import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import { ApiError } from '../../../api/client';
import type { PdmScope } from '../../../api/types';
import type { PdmScopeState } from '../common/usePdmScope';

export const EcnDenial = createContext<((error: ApiError) => void) | null>(null);

export const isReadDenial = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);

/** Only the current scoped query can invalidate the mounted notice workspace. */
export function useEcnReadAccess(error: unknown) {
  const deny = useContext(EcnDenial);
  useLayoutEffect(() => {
    if (isReadDenial(error)) deny?.(error);
  }, [deny, error]);
}

/**
 * Denial of the whole notice page for one account, session and scope (`key`).
 *
 * A denied notice read rechecks the scope list. Once `retryFrom` is set, the denial lasts only while
 * that same scope object is current, so a successful scope reload lifts it.
 */
export function useEcnPageDenial(key: string, { scope, query, reloadScopes }: PdmScopeState) {
  const [denied, setDenied] = useState<{ key: string; error: ApiError; retryFrom?: PdmScope } | null>(null);
  const active = denied?.key === key && (!denied.retryFrom || denied.retryFrom === scope) ? denied : null;
  const recheck = active !== null && !active.retryFrom;
  useEffect(() => {
    if (recheck) void reloadScopes();
  }, [recheck, reloadScopes]);
  useEffect(() => {
    if (denied && !active) setDenied(null);
  }, [denied, active]);

  useLayoutEffect(() => {
    const error = query.error;
    if (isReadDenial(error)) setDenied({ key, error, retryFrom: scope ?? undefined });
  }, [query.error, scope, key]);

  return {
    error: active?.error ?? null,
    deny: (error: ApiError) => setDenied({ key, error }),
    reloadScopes: () => {
      if (active && scope) setDenied({ ...active, retryFrom: scope });
      return reloadScopes();
    },
  };
}
