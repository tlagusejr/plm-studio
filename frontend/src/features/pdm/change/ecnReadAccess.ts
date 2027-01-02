import { createContext, useContext, useLayoutEffect } from 'react';
import { ApiError } from '../../../api/client';

export const EcnDenial = createContext<((error: ApiError) => void) | null>(null);

/** Only the current scoped query can invalidate the mounted notice workspace. */
export function useEcnReadAccess(error: unknown) {
  const deny = useContext(EcnDenial);
  useLayoutEffect(() => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) deny?.(error);
  }, [deny, error]);
}
