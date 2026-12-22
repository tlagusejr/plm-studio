import React, { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from '../src/components/CarbonUI';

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
});
