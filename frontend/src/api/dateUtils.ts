/**
 * Returns today's date (YYYY-MM-DD) in the backend business timezone (Asia/Seoul).
 */
export function getBusinessTodayIso(now: Date = new Date(), timeZone = 'Asia/Seoul'): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Creates a child AbortController that automatically aborts if the parent signal aborts.
 */
export function createLinkedAbortController(parentSignal?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parentSignal) {
    return { controller, cleanup: () => {} };
  }
  if (parentSignal.aborted) {
    controller.abort();
    return { controller, cleanup: () => {} };
  }
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  return {
    controller,
    cleanup: () => parentSignal.removeEventListener('abort', onParentAbort),
  };
}
