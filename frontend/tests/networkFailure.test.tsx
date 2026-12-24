import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, requestBlob, requestForm, requestJson } from '../src/api/client';
import { ErrorBanner } from '../src/components/CarbonUI';

const GUIDANCE = '서버와 연결하지 못했거나 연결이 끊겼습니다. 네트워크를 확인한 뒤 다시 시도하세요.';

/** 응답 헤더와 본문 앞부분만 온 뒤 끊긴 응답. */
function cutResponse(status: number): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.error(new TypeError('network error'));
    },
  });
  return new Response(body, { status });
}

describe('network failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['requestJson', () => requestJson('/x')],
    ['requestForm', () => requestForm('/x', new FormData())],
    ['requestBlob', () => requestBlob('/x')],
  ])('%s explains a request that got no response', async (_name, send) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(send()).rejects.toMatchObject({ name: 'ApiError', status: 0, message: GUIDANCE, traceId: '', violations: [] });
  });

  it('explains a body that is cut while it is received', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => cutResponse(200));
    await expect(requestBlob('/x')).rejects.toMatchObject({ status: 0, message: GUIDANCE });
    await expect(requestJson('/x')).rejects.toMatchObject({ status: 0, message: GUIDANCE });
  });

  it('passes a cancelled request through', async () => {
    const abort = new DOMException('취소', 'AbortError');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(abort);
    await expect(requestJson('/x')).rejects.toBe(abort);
  });

  it('shows no server code when no response was received', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const error = await requestJson('/x').catch((err: unknown) => err as ApiError);
    render(<ErrorBanner error={error as ApiError} />);
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent(GUIDANCE);
    expect(banner).not.toHaveTextContent('INTERNAL_ERROR');
    expect(banner).not.toHaveTextContent('Failed to fetch');
  });
});
