import { ApiError } from '../../../api/client';

/** 잡은 오류를 ErrorBanner에 넘길 값으로 바꾼다. */
export function toBannerError(err: unknown): ApiError | string {
  return err instanceof ApiError ? err : String(err);
}
