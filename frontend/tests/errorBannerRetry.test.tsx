import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client';
import type { ErrorCode } from '../src/api/types';
import { ErrorBanner, Modal } from '../src/components/CarbonUI';

const errorOf = (status: number, code: ErrorCode = 'INTERNAL_ERROR') =>
  new ApiError(status, { code, message: '읽지 못했습니다.', traceId: '', violations: [] });

/** 누를 때마다 답을 직접 정하는 조회. 공통 조회 훅처럼 다시 읽는 동안 오류를 비운다. */
function useFakeRead(first: ApiError | null) {
  const [error, setError] = useState<ApiError | null>(first);
  const reload = () => {
    reads.count += 1;
    setError(null);
    return new Promise<void>((resolve) => {
      reads.answer = (next) => {
        setError(next);
        resolve();
      };
    });
  };
  return { error, reload };
}
const reads = { count: 0, answer: (_next: ApiError | null) => {} };
const answer = (next: ApiError | null) => act(async () => reads.answer(next));
const retryButton = () => screen.queryByRole('button', { name: '다시 시도' });

/** 누르고 있는 Enter의 반복 한 번. 브라우저는 keydown을 막지 않으면 초점이 있는 단추를 누른다. */
const repeatEnter = () => {
  const pressed = document.activeElement!;
  if (fireEvent.keyDown(pressed, { key: 'Enter', code: 'Enter', repeat: true })) fireEvent.click(pressed);
};

const Screen: React.FC<{ first?: ApiError | null }> = ({ first = errorOf(503) }) => {
  const read = useFakeRead(first);
  return (
    <>
      <button type="button">다른 곳</button>
      <section aria-label="목록">
        <ErrorBanner error={read.error} onRetry={read.reload} />
      </section>
    </>
  );
};

describe('ErrorBanner의 다시 시도', () => {
  it.each([0, 408, 429, 500, 503])('일시적인 실패(%i)에는 다시 시도를 보여 준다', (status) => {
    render(<ErrorBanner error={errorOf(status)} onRetry={async () => {}} />);
    expect(retryButton()).toBeInTheDocument();
  });

  it.each([400, 401, 403, 404, 409, 422])('다시 보내도 같은 실패(%i)에는 보이지 않는다', (status) => {
    render(<ErrorBanner error={errorOf(status)} onRetry={async () => {}} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(retryButton()).toBeNull();
  });

  it('버전 충돌의 다시 불러오기(onReload)는 그대로이고, 거절된 쓰기에 다시 시도를 붙이지 않는다', async () => {
    const onReload = vi.fn();
    const view = render(<ErrorBanner error={errorOf(503)} onReload={onReload} />);
    expect(screen.queryAllByRole('button')).toEqual([]);
    view.rerender(<ErrorBanner error={errorOf(409, 'STALE_VERSION')} onReload={onReload} onRetry={async () => {}} />);
    expect(retryButton()).toBeNull();
    await userEvent.click(screen.getByTestId('stale-reload-btn'));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('다시 읽는 동안 단추와 초점을 지키고 두 번 보내지 않으며, 성공하면 초점을 영역으로 옮긴다', async () => {
    reads.count = 0;
    const user = userEvent.setup();
    render(<Screen />);
    retryButton()!.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(reads.count).toBe(1);
    expect(retryButton()).toHaveAttribute('aria-disabled', 'true');
    expect(retryButton()).toHaveFocus();

    await answer(errorOf(503));
    expect(retryButton()).toHaveFocus();
    expect(retryButton()).not.toHaveAttribute('aria-disabled');

    await user.keyboard('{Enter}');
    await answer(null);
    expect(retryButton()).toBeNull();
    expect(screen.getByRole('region', { name: '목록' })).toHaveFocus();
  });

  it('누르고 있는 Enter는 실패할 때마다 다시 보내지 않는다', async () => {
    reads.count = 0;
    const user = userEvent.setup();
    render(<Screen />);
    retryButton()!.focus();
    await user.keyboard('{Enter>}');
    expect(reads.count).toBe(1);
    await answer(errorOf(503));
    for (let count = 0; count < 3; count += 1) repeatEnter();
    expect(reads.count).toBe(1);
    await user.keyboard('{/Enter}{Enter}');
    expect(reads.count).toBe(2);
  });

  it('그사이 사용자가 옮긴 초점은 건드리지 않는다', async () => {
    const user = userEvent.setup();
    render(<Screen />);
    await user.click(retryButton()!);
    screen.getByRole('button', { name: '다른 곳' }).focus();
    await answer(null);
    expect(screen.getByRole('button', { name: '다른 곳' })).toHaveFocus();
  });

  it('창 안에서는 초점이 창을 벗어나지 않는다', async () => {
    const Dialog = () => {
      const read = useFakeRead(errorOf(0));
      return (
        <Modal open title="고르기" onClose={() => {}}>
          <ErrorBanner error={read.error} onRetry={read.reload} />
        </Modal>
      );
    };
    render(<Dialog />);
    await userEvent.click(retryButton()!);
    await answer(null);
    expect(retryButton()).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  });

  it('다시 읽는 동안 화면이 오류 알림째 불러오는 중으로 바뀌어도 초점을 영역에 남긴다', async () => {
    const Detail = () => {
      const read = useFakeRead(errorOf(503));
      return (
        <section aria-label="상세">{read.error ? <ErrorBanner error={read.error} onRetry={read.reload} /> : <p>불러오는 중</p>}</section>
      );
    };
    render(<Detail />);
    await userEvent.click(retryButton()!);
    expect(screen.getByText('불러오는 중')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '상세' })).toHaveFocus();
  });
});
