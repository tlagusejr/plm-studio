import { ApiError } from '../../../api/client';

/** A denied read also invalidates content that was already loaded. */
export const isReadDenied = (error: unknown) =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);
