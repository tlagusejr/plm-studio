import { beforeEach, describe, expect, it, vi } from 'vitest';
import { trackBlobUrlMocks } from './testUtils';

describe('Blob URL 대역 정리', () => {
  let removeBlobUrlMocks: ReturnType<typeof trackBlobUrlMocks>;

  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:same'), configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    removeBlobUrlMocks = trackBlobUrlMocks();
    URL.createObjectURL(new Blob());
    URL.createObjectURL(new Blob());
    URL.revokeObjectURL('blob:same');
    // 공통 정리가 먼저 실행되어도 만든 기록이 남아야 한다.
    vi.restoreAllMocks();
  });

  it('같은 URL을 두 번 만들고 한 번만 해제하면 실패하고, 실패해도 대역은 지운다', async () => {
    await expect(removeBlobUrlMocks(100)).rejects.toThrow('해제되지 않은 Blob URL');

    expect(URL.createObjectURL).toBeUndefined();
    expect(URL.revokeObjectURL).toBeUndefined();
  });

  it('같은 URL을 만든 횟수만큼 해제하면 끝나고 대역을 지운다', async () => {
    URL.revokeObjectURL('blob:same');

    await removeBlobUrlMocks(100);

    expect(URL.createObjectURL).toBeUndefined();
    expect(URL.revokeObjectURL).toBeUndefined();
  });
});
