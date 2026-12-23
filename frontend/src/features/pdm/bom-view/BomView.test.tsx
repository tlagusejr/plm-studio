import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  BOM_ROOT_KEY,
  bomPathKey,
  type BomDraftState,
  type BomLineEdit,
  type BomPathKey,
  type BomPermission,
  type BomReadonlyReason,
  type BomViewProps,
  type BomViewRoot,
  type BomViewRow,
} from '../contract/bomView';
import { BomView } from './index';

const ROOT: BomViewRoot = {
  partId: 'part-root',
  partRevisionId: 'rev-root-a2',
  number: 'ASM-1000',
  name: '전동 드라이브 어셈블리',
  partRevision: 'A.2',
  bomRevision: 'A.1',
  state: 'IN_WORK',
};

function makeRows(): BomViewRow[] {
  const k1 = bomPathKey(['k1']);
  const k1Bolt = bomPathKey(['k1', 'bolt']);
  const k2 = bomPathKey(['k2']);
  const k2Bolt = bomPathKey(['k2', 'bolt']);
  const k3 = bomPathKey(['k3']);

  return [
    {
      pathKey: k1,
      parentKey: BOM_ROOT_KEY,
      depth: 1,
      lineKey: 'k1',
      partId: 'part-frame',
      partRevisionId: 'rev-frame-a1',
      number: 'SUB-100',
      name: '좌측 프레임 조립품',
      partRevision: 'A.1',
      hasChildren: true,
      quantity: '1',
      totalQuantity: '1',
      unit: 'EA',
      note: '좌측 기준',
      sortNo: 10,
      editable: true,
      change: null,
    },
    {
      pathKey: k1Bolt,
      parentKey: k1,
      depth: 2,
      lineKey: 'bolt',
      partId: 'part-bolt',
      partRevisionId: 'rev-bolt-a1',
      number: 'BOLT-M6',
      name: '육각 볼트 M6',
      partRevision: 'A.1',
      hasChildren: false,
      quantity: '4',
      totalQuantity: '4',
      unit: 'EA',
      note: '좌측 체결',
      sortNo: 10,
      editable: false,
      change: null,
    },
    {
      pathKey: k2,
      parentKey: BOM_ROOT_KEY,
      depth: 1,
      lineKey: 'k2',
      partId: 'part-frame',
      partRevisionId: 'rev-frame-a1',
      number: 'SUB-100',
      name: '우측 프레임 조립품',
      partRevision: 'A.1',
      hasChildren: true,
      quantity: '2',
      totalQuantity: '2',
      unit: 'EA',
      note: '우측 기준',
      sortNo: 20,
      editable: true,
      change: 'modified',
    },
    {
      pathKey: k2Bolt,
      parentKey: k2,
      depth: 2,
      lineKey: 'bolt',
      partId: 'part-bolt',
      partRevisionId: 'rev-bolt-a1',
      number: 'BOLT-M6',
      name: '육각 볼트 M6',
      partRevision: 'A.1',
      hasChildren: false,
      quantity: '4',
      totalQuantity: '8',
      unit: 'EA',
      note: '우측 체결',
      sortNo: 10,
      editable: false,
      change: null,
    },
    {
      pathKey: k3,
      parentKey: BOM_ROOT_KEY,
      depth: 1,
      lineKey: 'k3',
      partId: 'part-seal',
      partRevisionId: 'rev-seal-a1',
      number: 'SEAL-01',
      name: '방수 패킹',
      partRevision: 'A.1',
      hasChildren: false,
      quantity: '0.125000',
      totalQuantity: '0.125000',
      unit: 'KG',
      note: null,
      sortNo: 30,
      editable: true,
      change: 'added',
    },
  ];
}

function makeDraft(overrides: Partial<BomDraftState> = {}): BomDraftState {
  return {
    dirty: false,
    baseVersion: 5,
    saving: false,
    saveError: null,
    conflict: null,
    fieldErrors: {},
    ...overrides,
  };
}

function makeProps(overrides: Partial<BomViewProps> = {}): BomViewProps {
  return {
    contextKey: JSON.stringify(['engineer', 'scope-1', 'bom-1', 'rev-1']),
    load: { kind: 'ready', refreshing: false, refreshError: null },
    root: ROOT,
    rows: makeRows(),
    selectedKey: bomPathKey(['k1']),
    permission: { mode: 'edit' },
    draft: makeDraft(),
    onSelect: vi.fn(),
    onEditLine: vi.fn(),
    onAddLine: vi.fn(),
    onReplaceComponent: vi.fn(),
    onRemoveLine: vi.fn(),
    onSave: vi.fn(),
    onDiscard: vi.fn(),
    onRebase: vi.fn(),
    onReload: vi.fn(),
    onOpenPart: vi.fn(),
    ...overrides,
  };
}

describe('BomView (Wave 2 D)', () => {
  it('VIEW-01 반복 자품목의 경로별 단일 선택과 누락 키·접힌 조상 자동 펼침을 처리한다', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const k1 = bomPathKey(['k1']);
    const k1Bolt = bomPathKey(['k1', 'bolt']);
    const k2Bolt = bomPathKey(['k2', 'bolt']);

    const initialProps = makeProps({ selectedKey: k2Bolt, onSelect });
    const { rerender } = render(<BomView {...initialProps} />);

    // 두 경로에 같은 부품(BOLT-M6)과 같은 lineKey(bolt)가 있어도 선택한 경로 하나만 aria-selected="true"
    const selectedItems = screen.getAllByRole('treeitem', { selected: true });
    expect(selectedItems).toHaveLength(1);
    expect(selectedItems[0]).toHaveAttribute('data-path-key', k2Bolt);
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('bom-detail-path-key')).toHaveTextContent(k2Bolt);
    expect(screen.getByTestId('bom-detail-total-qty')).toHaveTextContent('8 EA');

    // 다른 경로의 동일 부품을 클릭하면 해당 pathKey로 onSelect 호출
    await user.click(screen.getByTestId(`bom-row-${k1Bolt}`));
    expect(onSelect).toHaveBeenCalledWith(k1Bolt);

    // rows에 없는 selectedKey가 오면 선택 없음으로 표시하고 onSelect를 스스로 부르지 않는다
    onSelect.mockClear();
    rerender(<BomView {...makeProps({ selectedKey: bomPathKey(['missing']), onSelect })} />);
    expect(screen.getByTestId('bom-no-selection')).toBeInTheDocument();
    expect(screen.queryAllByRole('treeitem', { selected: true })).toHaveLength(0);
    expect(onSelect).not.toHaveBeenCalled();

    // 부모(/k1)를 접은 뒤 자식(/k1/bolt)이 선택되면 조상을 자동으로 펼친다
    await user.click(screen.getByTestId(`bom-toggle-${k1}`));
    expect(screen.queryByTestId(`bom-row-${k1Bolt}`)).not.toBeInTheDocument();

    rerender(<BomView {...makeProps({ selectedKey: k1Bolt, onSelect })} />);
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toBeInTheDocument();
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
  });

  it('VIEW-02 키보드 탐색과 포커스 이동을 지원하고 입력 안의 방향키는 가로채지 않는다', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const k1 = bomPathKey(['k1']);
    const k1Bolt = bomPathKey(['k1', 'bolt']);
    const k2 = bomPathKey(['k2']);
    const k3 = bomPathKey(['k3']);

    render(<BomView {...makeProps({ selectedKey: k1, onSelect })} />);

    // 트리 안에는 tabIndex=0인 행이 정확히 하나만 존재 (단일 Tab 진입)
    const treeItems = screen.getAllByRole('treeitem');
    const tabbableRows = treeItems.filter((el) => el.getAttribute('tabindex') === '0');
    expect(tabbableRows).toHaveLength(1);
    expect(tabbableRows[0]).toHaveAttribute('data-path-key', k1);

    // 포커스 진입 후 ArrowDown / ArrowUp / End / Home 이동
    act(() => {
      tabbableRows[0].focus();
    });
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toHaveFocus();

    // ArrowUp으로 직전 표시 행으로 초점 이동
    await user.keyboard('{ArrowUp}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toHaveFocus();

    // 자식에서 ArrowLeft는 부모로 이동
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveFocus();

    // 펼쳐진 부모에서 ArrowLeft는 접기 + live region 안내
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`bom-row-${k1Bolt}`)).not.toBeInTheDocument();
    expect(screen.getByTestId('bom-live-region')).toHaveTextContent(/접힘/);

    // 접힌 부모에서 ArrowRight는 펼치기 + live region 안내
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toBeInTheDocument();
    expect(screen.getByTestId('bom-live-region')).toHaveTextContent(/펼침/);

    // 이미 펼쳐진 부모에서 ArrowRight는 첫 번째 자식으로 이동
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toHaveFocus();

    // End -> 마지막 행, Enter -> onSelect 호출
    await user.keyboard('{End}');
    expect(screen.getByTestId(`bom-row-${k3}`)).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledWith(k3);

    // Home -> 첫 행, ArrowDown 두 번 -> /k2, ArrowUp -> /k1/bolt, 다시 ArrowDown -> /k2, Space -> onSelect 호출
    await user.keyboard('{Home}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getByTestId(`bom-row-${k2}`)).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId(`bom-row-${k2}`)).toHaveFocus();
    await user.keyboard(' ');
    expect(onSelect).toHaveBeenCalledWith(k2);

    // 트리에서 Tab 한 번이면 다른 트리 행을 거치지 않고 트리 밖으로 이동한다
    await user.tab();
    expect(screen.getByTestId('bom-tree')).not.toContainElement(document.activeElement as HTMLElement);

    // 입력 안의 방향키는 트리 탐색·접기에 가로채이지 않는다
    const qtyInput = screen.getByLabelText('수량');
    await user.click(qtyInput);
    expect(qtyInput).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowDown}{ArrowRight}');
    expect(qtyInput).toHaveFocus();
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
  });

  it('VIEW-03 contextKey 변경 시 펼침과 포커스 내부 상태를 즉시 초기화한다', async () => {
    const user = userEvent.setup();
    const k1 = bomPathKey(['k1']);
    const k1Bolt = bomPathKey(['k1', 'bolt']);
    const k3 = bomPathKey(['k3']);

    const { rerender } = render(
      <BomView
        {...makeProps({
          contextKey: 'userA|scope1|bom1|rev1',
          selectedKey: null,
        })}
      />,
    );

    // /k1 접고 키보드로 포커스를 마지막 행(/k3)으로 이동
    await user.click(screen.getByTestId(`bom-toggle-${k1}`));
    expect(screen.queryByTestId(`bom-row-${k1Bolt}`)).not.toBeInTheDocument();
    act(() => {
      screen.getByTestId(`bom-row-${k1}`).focus();
    });
    await user.keyboard('{End}');
    const rowK3 = screen.getByTestId(`bom-row-${k3}`);
    expect(rowK3).toHaveFocus();
    expect(rowK3).toHaveAttribute('tabindex', '0');

    // contextKey 변경 -> 펼침 초기화(/k1/bolt 다시 표시) 및 포커스/roving tabIndex 초기화(첫 행 /k1이 tabIndex=0)
    rerender(
      <BomView
        {...makeProps({
          contextKey: 'userB|scope1|bom2|rev1',
          selectedKey: null,
        })}
      />,
    );

    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toBeInTheDocument();
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId(`bom-row-${k3}`)).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId(`bom-row-${k3}`)).not.toHaveFocus();
  });

  it('VIEW-04 읽기 전용 이유 5종과 편집 불가 하위 BOM 행을 구분해 표시한다', async () => {
    const user = userEvent.setup();
    const onOpenPart = vi.fn();
    const k1 = bomPathKey(['k1']);
    const k1Bolt = bomPathKey(['k1', 'bolt']);

    const reasons: Array<{ reason: BomReadonlyReason; expectedText: RegExp }> = [
      { reason: 'ROLE', expectedText: /역할/ },
      { reason: 'NOT_OWNER', expectedText: /소유자/ },
      { reason: 'IN_REVIEW', expectedText: /결재 대기/ },
      { reason: 'RELEASED', expectedText: /발행된 BOM/ },
      { reason: 'NOT_LATEST', expectedText: /최신 개정/ },
    ];

    const { rerender } = render(
      <BomView
        {...makeProps({
          selectedKey: k1,
          permission: { mode: 'readonly', reason: 'ROLE' },
          draft: null,
          onOpenPart,
        })}
      />,
    );

    for (const { reason, expectedText } of reasons) {
      const permission: BomPermission = { mode: 'readonly', reason };
      rerender(
        <BomView
          {...makeProps({
            selectedKey: k1,
            permission,
            draft: null,
            onOpenPart,
          })}
        />,
      );

      expect(screen.getByTestId('bom-readonly-banner')).toHaveTextContent(expectedText);
      expect(screen.getByTestId('bom-detail-readonly').querySelector('dl')).toHaveTextContent(
        /^수량1단위EA순번10비고좌측 기준$/,
      );
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bom-save-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bom-add-line-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bom-replace-component-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('bom-remove-line-btn')).not.toBeInTheDocument();
    }

    // 품목 상세 열기 및 루트 품목 보기는 읽기 전용에서도 동작
    await user.click(screen.getByTestId('bom-open-part-btn'));
    expect(onOpenPart).toHaveBeenCalledWith('part-frame', 'rev-frame-a1');
    await user.click(screen.getByTestId('bom-open-root-part-btn'));
    expect(onOpenPart).toHaveBeenCalledWith('part-root', 'rev-root-a2');

    // M-1: RELEASED 읽기 전용에서 직접 하위 행(editable: false)에는 '하위 BOM' 배지·안내가 없고, 중첩 하위 BOM 행(editable: false)에는 유지된다
    const readonlyRows = makeRows().map((row) => ({ ...row, editable: false }));
    rerender(
      <BomView
        {...makeProps({
          root: { ...ROOT, state: 'RELEASED' },
          rows: readonlyRows,
          selectedKey: k1,
          permission: { mode: 'readonly', reason: 'RELEASED' },
          draft: null,
          onOpenPart,
        })}
      />,
    );
    const directRow = screen.getByTestId(`bom-row-${k1}`);
    const nestedRow = screen.getByTestId(`bom-row-${k1Bolt}`);
    expect(within(directRow).queryByText('하위 BOM')).not.toBeInTheDocument();
    expect(within(directRow).queryByTitle(/하위 BOM에서 편집/)).not.toBeInTheDocument();
    expect(within(nestedRow).getByText('하위 BOM')).toBeInTheDocument();

    // 편집 권한이어도 하위 BOM 행(editable=false)은 값만 표시하고 편집 입력·명령을 내지 않는다
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1Bolt,
          permission: { mode: 'edit' },
          draft: makeDraft(),
          onOpenPart,
        })}
      />,
    );
    expect(screen.getByTestId('bom-detail-subbom-readonly')).toHaveTextContent(/하위 BOM/);
    expect(screen.getByTestId('bom-detail-subbom-readonly').querySelector('dl')).toHaveTextContent(
      /^수량4단위EA순번10비고좌측 체결$/,
    );
    expect(screen.queryByLabelText('수량')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-replace-component-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-remove-line-btn')).not.toBeInTheDocument();
  });

  it('VIEW-05 저장 중·저장 오류·충돌(remoteVersion 유/무) 표시와 각 콜백을 정확히 호출한다', async () => {
    const user = userEvent.setup();
    const k1 = bomPathKey(['k1']);
    const k1Bolt = bomPathKey(['k1', 'bolt']);
    const k2 = bomPathKey(['k2']);
    const k3 = bomPathKey(['k3']);

    // 1. 수정됨(dirty=true) -> 저장·버리기·편집·교체·삭제·추가 콜백
    const callbacks = {
      onSelect: vi.fn(),
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onRebase: vi.fn(),
      onReload: vi.fn(),
      onAddLine: vi.fn(),
      onReplaceComponent: vi.fn(),
      onRemoveLine: vi.fn(),
      onEditLine: vi.fn(),
    };

    const { rerender } = render(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({ dirty: true }),
          ...callbacks,
        })}
      />,
    );

    expect(screen.getByTestId('bom-save-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-discard-btn')).toBeEnabled();

    await user.click(screen.getByTestId('bom-save-btn'));
    expect(callbacks.onSave).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('bom-discard-btn'));
    expect(callbacks.onDiscard).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('bom-add-line-btn'));
    expect(callbacks.onAddLine).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('bom-replace-component-btn'));
    expect(callbacks.onReplaceComponent).toHaveBeenCalledWith('k1');

    await user.click(screen.getByTestId('bom-remove-line-btn'));
    expect(callbacks.onRemoveLine).toHaveBeenCalledWith('k1');

    // 2. 저장 중(saving=true) -> 수량·단위·순번·비고 입력은 계속 가능하고 저장·추가·교체·삭제·버리기 5개 버튼은 비활성, 종료 후 복귀
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({ dirty: true, saving: true }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-saving-banner')).toBeInTheDocument();
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-add-line-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-replace-component-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-remove-line-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-discard-btn')).toBeDisabled();

    const qtyInput = screen.getByLabelText('수량');
    const unitInput = screen.getByLabelText('단위');
    const sortNoInput = screen.getByLabelText('순번');
    const noteInput = screen.getByLabelText('비고');
    expect(qtyInput).toBeEnabled();
    expect(unitInput).toBeEnabled();
    expect(sortNoInput).toBeEnabled();
    expect(noteInput).toBeEnabled();
    expect(qtyInput).toHaveValue('1');

    await user.type(qtyInput, '2');
    expect(callbacks.onEditLine).toHaveBeenCalledWith('k1', { quantity: '12' });
    await user.type(unitInput, 'X');
    expect(callbacks.onEditLine).toHaveBeenCalledWith('k1', { unit: 'EAX' });
    await user.type(sortNoInput, '5');
    expect(callbacks.onEditLine).toHaveBeenCalledWith('k1', { sortNo: '105' });
    await user.type(noteInput, '!');
    expect(callbacks.onEditLine).toHaveBeenCalledWith('k1', { note: '좌측 기준!' });

    // 저장 중에도 행 선택(클릭·키보드 Enter)과 트리 펼침/접힘(클릭·방향키)은 그대로 유지
    await user.click(screen.getByTestId(`bom-row-${k2}`));
    expect(callbacks.onSelect).toHaveBeenCalledWith(k2);
    await user.keyboard('{End}{Enter}');
    expect(callbacks.onSelect).toHaveBeenCalledWith(k3);

    await user.click(screen.getByTestId(`bom-toggle-${k1}`));
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`bom-row-${k1Bolt}`)).not.toBeInTheDocument();
    await user.click(screen.getByTestId(`bom-toggle-${k1}`));
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toBeInTheDocument();

    act(() => {
      screen.getByTestId(`bom-row-${k1}`).focus();
    });
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId(`bom-row-${k1Bolt}`)).not.toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId(`bom-row-${k1}`)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId(`bom-row-${k1Bolt}`)).toBeInTheDocument();

    // 저장 완료 후(saving=false) 5개 버튼 정상 복귀 및 콜백 재동작 확인
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({ dirty: true, saving: false }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-add-line-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-replace-component-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-remove-line-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-discard-btn')).toBeEnabled();
    await user.click(screen.getByTestId('bom-save-btn'));
    expect(callbacks.onSave).toHaveBeenCalledTimes(2);

    // 3. 저장 오류(saveError) -> 메시지·traceId 표시 및 초안 유지
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            saveError: { message: '순환 참조가 감지되었습니다.', traceId: 'trace-bom-409' },
          }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-error-banner')).toHaveTextContent('순환 참조가 감지되었습니다.');
    expect(screen.getByTestId('bom-save-error-trace-id')).toHaveTextContent('trace-bom-409');
    expect(screen.getByLabelText('수량')).toHaveValue('1');

    // 4. 충돌(save-rejected, remoteVersion=null) -> 저장 막고 onReload만 제공
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            conflict: { kind: 'save-rejected', remoteVersion: null },
          }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.queryByTestId('bom-conflict-rebase-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-conflict-discard-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bom-discard-btn')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('bom-conflict-reload-btn'));
    expect(callbacks.onReload).toHaveBeenCalledTimes(1);

    // 5. 충돌(save-rejected, remoteVersion=8) -> 저장 막고 onRebase / onDiscard 제공
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            conflict: { kind: 'save-rejected', remoteVersion: 8 },
          }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('v8');
    await user.click(screen.getByTestId('bom-conflict-rebase-btn'));
    expect(callbacks.onRebase).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId('bom-conflict-discard-btn'));
    expect(callbacks.onDiscard).toHaveBeenCalledTimes(2);

    // 6. 충돌(remote-changed, remoteVersion=9) -> 저장 막고 onRebase / onDiscard 제공
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            conflict: { kind: 'remote-changed', remoteVersion: 9 },
          }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-conflict-banner')).toHaveTextContent('v9');

    // 7. dirty=false일 때는 저장·버리기 막힘
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({ dirty: false }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-save-btn')).toBeDisabled();
    expect(screen.getByTestId('bom-discard-btn')).toBeDisabled();

    // 8. 저장 중 빈 BOM 추가 비활성 및 응답 후 복귀 (ui-contract.md 저장 응답 대기)
    const addCallsBeforeEmptySaving = callbacks.onAddLine.mock.calls.length;
    rerender(
      <BomView
        {...makeProps({
          rows: [],
          selectedKey: null,
          draft: makeDraft({ dirty: true, saving: true }),
          ...callbacks,
        })}
      />,
    );
    const emptyAddBtn = screen.getByTestId('bom-empty-add-line');
    expect(emptyAddBtn).toBeDisabled();
    await user.click(emptyAddBtn);
    expect(callbacks.onAddLine).toHaveBeenCalledTimes(addCallsBeforeEmptySaving);

    rerender(
      <BomView
        {...makeProps({
          rows: [],
          selectedKey: null,
          draft: makeDraft({ dirty: true, saving: false }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-empty-add-line')).toBeEnabled();
    await user.click(screen.getByTestId('bom-empty-add-line'));
    expect(callbacks.onAddLine).toHaveBeenCalledTimes(addCallsBeforeEmptySaving + 1);

    // 9. 저장 중 충돌(remoteVersion 있음)에서 rebase·discard 비활성 및 응답 후 복귀
    const rebaseCallsBeforeSaving = callbacks.onRebase.mock.calls.length;
    const discardCallsBeforeSaving = callbacks.onDiscard.mock.calls.length;
    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            saving: true,
            conflict: { kind: 'remote-changed', remoteVersion: 9 },
          }),
          ...callbacks,
        })}
      />,
    );
    const savingRebaseBtn = screen.getByTestId('bom-conflict-rebase-btn');
    const savingDiscardBtn = screen.getByTestId('bom-conflict-discard-btn');
    expect(savingRebaseBtn).toBeDisabled();
    expect(savingDiscardBtn).toBeDisabled();
    await user.click(savingRebaseBtn);
    await user.click(savingDiscardBtn);
    expect(callbacks.onRebase).toHaveBeenCalledTimes(rebaseCallsBeforeSaving);
    expect(callbacks.onDiscard).toHaveBeenCalledTimes(discardCallsBeforeSaving);

    rerender(
      <BomView
        {...makeProps({
          selectedKey: k1,
          draft: makeDraft({
            dirty: true,
            saving: false,
            conflict: { kind: 'remote-changed', remoteVersion: 9 },
          }),
          ...callbacks,
        })}
      />,
    );
    expect(screen.getByTestId('bom-conflict-rebase-btn')).toBeEnabled();
    expect(screen.getByTestId('bom-conflict-discard-btn')).toBeEnabled();
    await user.click(screen.getByTestId('bom-conflict-rebase-btn'));
    expect(callbacks.onRebase).toHaveBeenCalledTimes(rebaseCallsBeforeSaving + 1);
    await user.click(screen.getByTestId('bom-conflict-discard-btn'));
    expect(callbacks.onDiscard).toHaveBeenCalledTimes(discardCallsBeforeSaving + 1);
  });

  it('VIEW-06 로딩·첫 조회 오류·재조회 중 및 재조회 오류에서 초안을 유지하고 빈 상태를 표시한다', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    const onAddLine = vi.fn();
    const k3 = bomPathKey(['k3']);

    // 1. 첫 로딩 -> 이전 행을 남기지 않는다
    const { rerender } = render(
      <BomView
        {...makeProps({
          load: { kind: 'loading' },
          rows: makeRows(),
          selectedKey: k3,
          onReload,
        })}
      />,
    );
    expect(screen.getByTestId('bom-loading-state')).toBeInTheDocument();
    expect(screen.queryByRole('tree')).not.toBeInTheDocument();
    expect(screen.queryByRole('treeitem')).not.toBeInTheDocument();

    // 2. 첫 조회 오류 -> 메시지, traceId, onReload 버튼 표시 및 행 미표시
    rerender(
      <BomView
        {...makeProps({
          load: {
            kind: 'error',
            error: { message: '고정 개정을 찾을 수 없습니다.', traceId: 'trace-404-pin' },
          },
          root: null,
          rows: [],
          selectedKey: null,
          draft: null,
          onReload,
        })}
      />,
    );
    expect(screen.getByTestId('bom-error-state')).toHaveTextContent('고정 개정을 찾을 수 없습니다.');
    expect(screen.getByTestId('bom-error-trace-id')).toHaveTextContent('trace-404-pin');
    await user.click(screen.getByTestId('bom-error-reload-btn'));
    expect(onReload).toHaveBeenCalledTimes(1);

    // 3. 재조회 중 -> 행과 초안(소수 원문 '0.125000') 유지
    rerender(
      <BomView
        {...makeProps({
          load: { kind: 'ready', refreshing: true, refreshError: null },
          selectedKey: k3,
          draft: makeDraft({ dirty: true }),
          onReload,
        })}
      />,
    );
    expect(screen.getByTestId('bom-refreshing-banner')).toBeInTheDocument();
    expect(screen.getByRole('tree')).toBeInTheDocument();
    expect(screen.getByLabelText('수량')).toHaveValue('0.125000');

    // 4. 재조회 오류 -> 행과 초안 유지, traceId와 재조회 버튼 표시
    rerender(
      <BomView
        {...makeProps({
          load: {
            kind: 'ready',
            refreshing: false,
            refreshError: { message: '일시적 네트워크 오류', traceId: 'trace-refresh-503' },
          },
          selectedKey: k3,
          draft: makeDraft({ dirty: true }),
          onReload,
        })}
      />,
    );
    expect(screen.getByTestId('bom-refresh-error-banner')).toHaveTextContent('일시적 네트워크 오류');
    expect(screen.getByTestId('bom-refresh-error-banner')).toHaveTextContent('trace-refresh-503');
    expect(screen.getByLabelText('수량')).toHaveValue('0.125000');
    await user.click(screen.getByTestId('bom-refresh-retry-btn'));
    expect(onReload).toHaveBeenCalledTimes(2);

    // 5. 빈 BOM -> 편집 가능 시 onAddLine 노출, 읽기 전용 시 미노출
    rerender(
      <BomView
        {...makeProps({
          load: { kind: 'ready', refreshing: false, refreshError: null },
          rows: [],
          selectedKey: null,
          permission: { mode: 'edit' },
          onAddLine,
        })}
      />,
    );
    expect(screen.getByTestId('bom-empty-state')).toBeInTheDocument();
    await user.click(screen.getByTestId('bom-empty-add-line'));
    expect(onAddLine).toHaveBeenCalledTimes(1);

    rerender(
      <BomView
        {...makeProps({
          load: { kind: 'ready', refreshing: false, refreshError: null },
          rows: [],
          selectedKey: null,
          permission: { mode: 'readonly', reason: 'ROLE' },
          draft: null,
          onAddLine,
        })}
      />,
    );
    expect(screen.queryByTestId('bom-empty-add-line')).not.toBeInTheDocument();
  });

  it('VIEW-07 필드 오류를 각 입력에 aria-invalid·aria-describedby로 연결하고 요약에서 행 이동을 지원한다', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const k1 = bomPathKey(['k1']);
    const k3 = bomPathKey(['k3']);

    render(
      <BomView
        {...makeProps({
          selectedKey: k1,
          onSelect,
          draft: makeDraft({
            dirty: true,
            fieldErrors: {
              k1: {
                row: '이 행은 하위 BOM 개정과 자품목 개정이 일치하지 않습니다.',
                quantity: '수량은 0보다 큰 소수여야 합니다.',
                unit: '단위는 필수입니다.',
                sortNo: '순번은 0 이상 정수여야 합니다.',
                note: '비고는 200자 이하로 입력하세요.',
              },
              k3: {
                quantity: '소수부 6자리까지만 허용됩니다.',
              },
            },
          }),
        })}
      />,
    );

    // 각 입력이 aria-invalid="true" 및 accessible description으로 오류 문구와 연결됨
    const qtyInput = screen.getByLabelText('수량');
    expect(qtyInput).toHaveAttribute('aria-invalid', 'true');
    expect(qtyInput).toHaveAccessibleDescription('수량은 0보다 큰 소수여야 합니다.');

    const unitInput = screen.getByLabelText('단위');
    expect(unitInput).toHaveAttribute('aria-invalid', 'true');
    expect(unitInput).toHaveAccessibleDescription('단위는 필수입니다.');

    const sortNoInput = screen.getByLabelText('순번');
    expect(sortNoInput).toHaveAttribute('aria-invalid', 'true');
    expect(sortNoInput).toHaveAccessibleDescription('순번은 0 이상 정수여야 합니다.');

    const noteInput = screen.getByLabelText('비고');
    expect(noteInput).toHaveAttribute('aria-invalid', 'true');
    expect(noteInput).toHaveAccessibleDescription('비고는 200자 이하로 입력하세요.');

    // 행 수준 오류 및 트리 행 오류 배지(색 외 텍스트+아이콘)
    expect(screen.getByTestId('bom-row-level-error')).toHaveTextContent(
      '하위 BOM 개정과 자품목 개정이 일치하지 않습니다.',
    );
    expect(screen.getByTestId(`bom-row-error-badge-${k1}`)).toHaveTextContent('입력 오류');
    expect(screen.getByTestId(`bom-row-error-badge-${k3}`)).toHaveTextContent('입력 오류');

    // 오류 요약 배너에서 다른 행(k3) 오류를 클릭하면 해당 pathKey로 onSelect 호출
    const summary = screen.getByTestId('bom-field-errors-summary');
    const jumpBtn = within(summary).getByRole('button', { name: /SEAL-01.*소수부 6자리/ });
    await user.click(jumpBtn);
    expect(onSelect).toHaveBeenCalledWith(k3);
  });

  it('입력 원문을 숫자 변환이나 반올림 없이 onEditLine으로 전달하고 C 컨테이너 패턴으로 제어된다', async () => {
    const user = userEvent.setup();
    const receivedEdits: Array<{ lineKey: string; edit: BomLineEdit }> = [];

    const ControlledHost: React.FC = () => {
      const [rows, setRows] = useState<BomViewRow[]>(() => makeRows());
      const [selectedKey, setSelectedKey] = useState<BomPathKey | null>(bomPathKey(['k3']));

      const handleEdit = (lineKey: string, edit: BomLineEdit) => {
        receivedEdits.push({ lineKey, edit });
        setRows((prev) =>
          prev.map((row) => {
            if (row.lineKey !== lineKey || !row.editable) return row;
            return {
              ...row,
              quantity: edit.quantity ?? row.quantity,
              unit: edit.unit ?? row.unit,
              note: edit.note !== undefined ? edit.note : row.note,
              sortNo:
                edit.sortNo !== undefined && /^\d+$/.test(edit.sortNo)
                  ? Number(edit.sortNo)
                  : row.sortNo,
              change: row.change ?? 'modified',
            };
          }),
        );
      };

      return (
        <BomView
          {...makeProps({
            rows,
            selectedKey,
            draft: makeDraft({ dirty: receivedEdits.length > 0 }),
            onSelect: setSelectedKey,
            onEditLine: handleEdit,
          })}
        />
      );
    };

    render(<ControlledHost />);

    // 정밀 소수 원문 유지('0.125000' -> '0.000125')
    const qtyInput = screen.getByLabelText('수량');
    expect(qtyInput).toHaveValue('0.125000');
    await user.clear(qtyInput);
    await user.type(qtyInput, '0.000125');
    expect(qtyInput).toHaveValue('0.000125');
    expect(receivedEdits[receivedEdits.length - 1]).toEqual({
      lineKey: 'k3',
      edit: { quantity: '0.000125' },
    });

    // 순번도 문자열 원문으로 전달
    const sortNoInput = screen.getByLabelText('순번');
    await user.type(sortNoInput, '5');
    expect(receivedEdits[receivedEdits.length - 1]).toEqual({
      lineKey: 'k3',
      edit: { sortNo: '305' },
    });

    // 작업 영역에서 트리가 상세보다 먼저 배치되어 좁은 화면(390px)에서 상세가 트리 아래로 내려간다
    const workspace = screen.getByTestId('bom-workspace');
    const treePane = screen.getByTestId('bom-tree-pane');
    const detailPane = screen.getByTestId('bom-detail-pane');
    expect(
      treePane.compareDocumentPosition(detailPane) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(workspace).toContainElement(treePane);
    expect(workspace).toContainElement(detailPane);
  });
});
