import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../src/api/client';
import { ErrorBanner, Modal } from '../src/components/CarbonUI';

const ModalHarness: React.FC = () => {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="app-root-wrapper">
      <button type="button" data-testid="trigger-btn" onClick={() => setOpen(true)}>
        모달 열기
      </button>
      <Modal open={open} title="테스트 모달" onClose={() => setOpen(false)} testId="a11y-modal">
        <input type="text" data-testid="modal-input" aria-label="이름" />
        <button type="button" data-testid="modal-confirm">
          확인
        </button>
      </Modal>
    </div>
  );
};

describe('Modal keyboard accessibility (WCAG 2.4.3 focus move, inert, Tab trap, restore)', () => {
  it('moves focus inside modal, marks background inert, traps Tab/Shift+Tab, and restores focus on Escape', async () => {
    const user = userEvent.setup();
    render(<ModalHarness />);

    const trigger = screen.getByTestId('trigger-btn');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    // Open modal -> focus moves into modal & background container becomes inert
    await user.click(trigger);
    const modal = screen.getByTestId('a11y-modal');
    expect(modal).toBeInTheDocument();

    const closeBtn = screen.getByRole('button', { name: '모달 닫기' });
    const input = screen.getByTestId('modal-input');
    const confirmBtn = screen.getByTestId('modal-confirm');

    // First focusable element inside modal receives initial focus
    expect(document.activeElement).toBe(closeBtn);

    // Background app wrapper is marked inert & aria-hidden
    const wrapperParent = screen.getByTestId('app-root-wrapper').parentElement!;
    expect(wrapperParent).toHaveAttribute('inert');
    expect(wrapperParent).toHaveAttribute('aria-hidden', 'true');

    // Tab cycles forward: closeBtn -> input -> confirmBtn -> wraps back to closeBtn
    await user.tab();
    expect(document.activeElement).toBe(input);
    await user.tab();
    expect(document.activeElement).toBe(confirmBtn);
    await user.tab();
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab on first element wraps back to last element (confirmBtn)
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(confirmBtn);

    // Escape closes modal, removes inert, and restores focus to trigger button
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('a11y-modal')).not.toBeInTheDocument();
    expect(wrapperParent).not.toHaveAttribute('inert');
    expect(wrapperParent).not.toHaveAttribute('aria-hidden');
    expect(document.activeElement).toBe(trigger);
  });

  it('restores background inert/aria-hidden completely when nested modals close in any order', async () => {
    const NestedModalHarness: React.FC = () => {
      const [firstOpen, setFirstOpen] = useState(false);
      const [secondOpen, setSecondOpen] = useState(false);
      return (
        <div data-testid="nested-root-wrapper">
          <button type="button" data-testid="open-first" onClick={() => setFirstOpen(true)}>
            첫 모달 열기
          </button>
          <Modal open={firstOpen} title="첫 번째 모달" onClose={() => setFirstOpen(false)} testId="modal-first">
            <button type="button" data-testid="open-second" onClick={() => setSecondOpen(true)}>
              둘째 모달 열기
            </button>
          </Modal>
          <Modal open={secondOpen} title="두 번째 모달" onClose={() => setSecondOpen(false)} testId="modal-second">
            <button type="button" data-testid="close-first-while-second-open" onClick={() => setFirstOpen(false)}>
              첫 모달 먼저 닫기
            </button>
            <button type="button" data-testid="close-second" onClick={() => setSecondOpen(false)}>
              둘째 모달 닫기
            </button>
          </Modal>
        </div>
      );
    };

    const user = userEvent.setup();
    render(<NestedModalHarness />);
    const rootParent = screen.getByTestId('nested-root-wrapper').parentElement!;
    const trigger = screen.getByTestId('open-first');

    // Case 1: Out-of-order close (first closes while second is open, then second closes)
    await user.click(trigger);
    expect(rootParent).toHaveAttribute('inert');
    expect(rootParent).toHaveAttribute('aria-hidden', 'true');

    await user.click(screen.getByTestId('open-second'));
    expect(screen.getByTestId('modal-first')).toHaveAttribute('inert');
    expect(screen.getByTestId('modal-first')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('modal-second')).not.toHaveAttribute('inert');
    expect(rootParent).toHaveAttribute('inert');

    await user.click(screen.getByTestId('close-first-while-second-open'));
    expect(screen.queryByTestId('modal-first')).not.toBeInTheDocument();
    expect(screen.getByTestId('modal-second')).toBeInTheDocument();
    // Root stays inert while second modal is still open
    expect(rootParent).toHaveAttribute('inert');
    expect(rootParent).toHaveAttribute('aria-hidden', 'true');

    await user.click(screen.getByTestId('close-second'));
    expect(screen.queryByTestId('modal-second')).not.toBeInTheDocument();
    expect(rootParent).not.toHaveAttribute('inert');
    expect(rootParent).not.toHaveAttribute('aria-hidden');
    expect(document.activeElement).toBe(trigger);

    // Case 2: LIFO close via Escape (only topmost modal closes on each Escape)
    await user.click(trigger);
    await user.click(screen.getByTestId('open-second'));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('modal-second')).not.toBeInTheDocument();
    expect(screen.getByTestId('modal-first')).toBeInTheDocument();
    expect(screen.getByTestId('modal-first')).not.toHaveAttribute('inert');
    expect(rootParent).toHaveAttribute('inert');

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('modal-first')).not.toBeInTheDocument();
    expect(rootParent).not.toHaveAttribute('inert');
    expect(rootParent).not.toHaveAttribute('aria-hidden');
    expect(document.activeElement).toBe(trigger);
  });
});

describe('ErrorBanner single duplicate violation deduplication', () => {
  it('shows duplicate sentence once while keeping error code and field when single non-navigable violation matches message', () => {
    const err = new ApiError(400, {
      code: 'INVALID_INPUT',
      message: '이름 형식이 올바르지 않습니다.',
      traceId: 'trace-1',
      violations: [
        { code: 'INVALID_FORMAT', field: 'name', message: '이름 형식이 올바르지 않습니다.' },
      ],
    });
    render(<ErrorBanner error={err} />);
    const banner = screen.getByTestId('api-error-banner');
    expect(banner).toHaveTextContent('INVALID_INPUT');
    expect(banner).toHaveTextContent('INVALID_FORMAT');
    expect(banner).toHaveTextContent('[name]');
    expect(within(banner).getAllByText('이름 형식이 올바르지 않습니다.')).toHaveLength(1);
    expect(within(banner).queryByRole('list')).not.toBeInTheDocument();
  });

  it('preserves navigable violation link even when single violation message matches error.message', async () => {
    const onViolationClick = vi.fn();
    const err = new ApiError(409, {
      code: 'GATE_BLOCKED',
      message: '필수 산출물이 승인되지 않았습니다.',
      traceId: 'trace-2',
      violations: [
        {
          code: 'DELIVERABLE_NOT_APPROVED',
          entityId: 'd-1',
          message: '필수 산출물이 승인되지 않았습니다.',
        },
      ],
    });
    render(<ErrorBanner error={err} onViolationClick={onViolationClick} />);
    const link = screen.getByTestId('banner-violation-link-DELIVERABLE_NOT_APPROVED-d-1');
    expect(link).toBeInTheDocument();
    await userEvent.setup().click(link);
    expect(onViolationClick).toHaveBeenCalledTimes(1);
  });

  it('keeps violation list when single violation message differs from error.message', () => {
    const err = new ApiError(400, {
      code: 'INVALID_INPUT',
      message: '입력값을 확인하세요.',
      traceId: 'trace-3',
      violations: [{ code: 'REQUIRED', field: 'title', message: '제목은 필수입니다.' }],
    });
    render(<ErrorBanner error={err} />);
    const banner = screen.getByTestId('api-error-banner');
    expect(within(banner).getByRole('list')).toBeInTheDocument();
    expect(banner).toHaveTextContent('입력값을 확인하세요.');
    expect(banner).toHaveTextContent('제목은 필수입니다.');
  });
});
