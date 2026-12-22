import React, { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../src/api/client';
import { SessionProvider } from '../../src/context/SessionContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../src/hooks';
import { BOM_ROOT_KEY, bomPathKey, type BomPathKey, type BomViewProps, type BomViewRow } from '../../src/features/pdm/contract/bomView';
import { apiError, Controlled, stubSessionApi } from './hookHarness';

/**
 * docs/pdm/ui-contract.md의 연결 예시를 그대로 실행한다. 표시 컴포넌트와 컨테이너는 모두 테스트 전용이다.
 */
interface Line {
  lineKey: string;
  partId: string;
  quantity: string;
}
interface Bom {
  scopeVersion: number;
  lines: Line[];
}

const StubBomView: React.FC<BomViewProps> = (p) => (
  <div>
    <output data-testid="load">{p.load.kind}</output>
    <output data-testid="conflict">{p.draft?.conflict ? `${p.draft.conflict.kind}:${p.draft.conflict.remoteVersion}` : 'none'}</output>
    <output data-testid="base">{p.draft?.baseVersion}</output>
    {p.rows.map((row) => (
      <div key={row.pathKey} data-testid={row.pathKey} aria-selected={row.pathKey === p.selectedKey} role="row" onClick={() => p.onSelect(row.pathKey)}>
        <input aria-label={`수량 ${row.pathKey}`} value={row.quantity} disabled={!row.editable} onChange={(e) => p.onEditLine(row.lineKey, { quantity: e.target.value })} />
      </div>
    ))}
    <button onClick={p.onSave}>저장</button>
    <button onClick={p.onReload}>다시 조회</button>
    <button onClick={p.onRebase}>내 변경 유지</button>
  </div>
);

function rowsOf(lines: Line[]): BomViewRow[] {
  const row = (path: string[], partId: string, quantity: string): BomViewRow => ({
    pathKey: bomPathKey(path), parentKey: bomPathKey(path.slice(0, -1)), depth: path.length, lineKey: path[path.length - 1],
    partId, partRevisionId: `${partId}-r`, number: partId, name: partId, partRevision: 'A.1', hasChildren: path.length === 1,
    quantity, totalQuantity: quantity, unit: 'EA', note: null, sortNo: 1, editable: path.length === 1, change: null,
  });
  // 모든 직접 하위 조립품이 같은 부품을 같은 lineKey로 공유한다.
  return lines.flatMap((l) => [row([l.lineKey], l.partId, l.quantity), row([l.lineKey, 'shared'], 'bolt', '4')]);
}

const reads = { api: new Controlled<Bom>() };
const writes = { api: new Controlled<Bom>(), sent: [] as Array<{ lines: Line[]; version: number }> };

const Container: React.FC<{ bomId: string }> = ({ bomId }) => {
  const target = { scopeId: 's1', targetId: `bom:${bomId}:latest` };
  const query = useScopedQuery<Bom>({ ...target, load: reads.api.request });
  const draft = useVersionedDraft<Line[]>({ ...target, snapshot: query.data && { value: query.data.lines, version: query.data.scopeVersion } });
  const save = useScopedMutation<Line[], Bom>({
    ...target,
    send: (lines, version, ctx) => {
      writes.sent.push({ lines, version });
      return writes.api.request(ctx);
    },
    onLateScopeChange: () => void query.reload(),
  });
  const [selected, setSelected] = useState<{ bomId: string; key: BomPathKey } | null>(null);
  const stale = save.error instanceof ApiError && save.error.isStaleVersion;

  const onSave = async () => {
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run(submitted.value, submitted.baseVersion);
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, { value: outcome.result.lines, version: outcome.result.scopeVersion });
      await query.reload();
    } else if (outcome.kind === 'failed' && outcome.error instanceof ApiError && outcome.error.isStaleVersion) {
      await query.reload();
    }
  };

  return (
    <StubBomView
      contextKey={bomId}
      load={draft.value ? { kind: 'ready', refreshing: query.status === 'refreshing', refreshError: null } : { kind: 'loading' }}
      root={null}
      rows={rowsOf(draft.value ?? [])}
      selectedKey={selected?.bomId === bomId ? selected.key : null}
      permission={{ mode: 'edit' }}
      draft={
        draft.baseVersion === null
          ? null
          : {
              dirty: draft.dirty,
              baseVersion: draft.baseVersion,
              saving: save.pending,
              saveError: null,
              conflict: stale
                ? { kind: 'save-rejected', remoteVersion: draft.remote?.version ?? null }
                : draft.remote
                  ? { kind: 'remote-changed', remoteVersion: draft.remote.version }
                  : null,
              fieldErrors: {},
            }
      }
      onSelect={(key) => setSelected({ bomId, key })}
      onEditLine={(lineKey, edit) => draft.edit((lines) => lines.map((l) => (l.lineKey === lineKey ? { ...l, quantity: edit.quantity ?? l.quantity } : l)))}
      onAddLine={() => {}}
      onReplaceComponent={() => {}}
      onRemoveLine={() => {}}
      onSave={() => void onSave()}
      onDiscard={draft.discard}
      onRebase={() => {
        draft.rebase();
        save.clearError();
      }}
      onReload={() => void query.reload()}
      onOpenPart={() => {}}
    />
  );
};

const bom = (scopeVersion: number, q1 = '1', q2 = '2'): Bom => ({
  scopeVersion,
  lines: [{ lineKey: 'k1', partId: 'frame', quantity: q1 }, { lineKey: 'k2', partId: 'frame', quantity: q2 }],
});
const tree = (bomId: string) => (
  <SessionProvider initialLogin="pm">
    <Container bomId={bomId} />
  </SessionProvider>
);
const lastRead = () => reads.api.calls[reads.api.calls.length - 1];
const lastWrite = () => writes.api.calls[writes.api.calls.length - 1];
const quantity = (path: string[]) => screen.getByLabelText(`수량 ${bomPathKey(path)}`);

async function open(initial: Bom) {
  reads.api = new Controlled<Bom>();
  writes.api = new Controlled<Bom>();
  writes.sent = [];
  stubSessionApi();
  const view = render(tree('b1'));
  await act(async () => {});
  await lastRead().resolve(initial);
  return view;
}

describe('BOM view contract', () => {
  it('gives every occurrence of a repeated component its own selection key', async () => {
    expect(BOM_ROOT_KEY).toBe('/');
    expect(bomPathKey(['a/b', 'c'])).not.toBe(bomPathKey(['a', 'b', 'c']));
    await open(bom(5));
    const user = userEvent.setup();
    await user.click(screen.getByTestId(bomPathKey(['k2', 'shared'])));
    expect(screen.getByTestId(bomPathKey(['k2', 'shared']))).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('row', { selected: true })).toHaveLength(1);
    expect(quantity(['k2', 'shared'])).toBeDisabled();
  });

  it('keeps the draft and If-Match after a 409 until the user rebases, then saves on the new version', async () => {
    await open(bom(5));
    const user = userEvent.setup();
    await user.clear(quantity(['k1']));
    await user.type(quantity(['k1']), '1.5');
    await user.click(screen.getByText('저장'));
    await lastWrite().reject(apiError(409, 'STALE_VERSION'));
    expect(screen.getByTestId('conflict')).toHaveTextContent('save-rejected:null');
    await lastRead().resolve(bom(8, '1', '9'));
    expect(screen.getByTestId('conflict')).toHaveTextContent('save-rejected:8');
    expect(quantity(['k1'])).toHaveValue('1.5');
    expect(quantity(['k2'])).toHaveValue('2');
    expect(screen.getByTestId('base')).toHaveTextContent('5');
    expect(writes.sent).toHaveLength(1);

    await user.click(screen.getByText('내 변경 유지'));
    expect(screen.getByTestId('conflict')).toHaveTextContent('none');
    await user.click(screen.getByText('저장'));
    expect(writes.sent.map((w) => w.version)).toEqual([5, 8]);
    await lastWrite().resolve(bom(9, '1.5', '2'));
    expect(screen.getByTestId('base')).toHaveTextContent('9');
  });

  it('reloads but does not disturb the BOM shown after a late save of the previous one', async () => {
    const view = await open(bom(5));
    const user = userEvent.setup();
    await user.clear(quantity(['k1']));
    await user.type(quantity(['k1']), '7');
    await user.click(screen.getByText('저장'));
    const held = lastWrite();
    await act(async () => view.rerender(tree('b2')));
    expect(screen.getByTestId('load')).toHaveTextContent('loading');
    await lastRead().resolve(bom(5, '3', '3'));
    const count = reads.api.calls.length;
    await held.resolve(bom(6, '7'));
    expect(reads.api.calls).toHaveLength(count + 1);
    expect(quantity(['k1'])).toHaveValue('3');
    await lastRead().resolve(bom(6, '3', '3'));
    expect(screen.getByTestId('base')).toHaveTextContent('6');
  });

  it('keeps the new draft when a save from an earlier visit to the same BOM succeeds late', async () => {
    const view = await open(bom(1));
    const user = userEvent.setup();
    await user.type(quantity(['k1']), '7');
    await user.click(screen.getByText('저장'));
    const old = lastWrite();
    await act(async () => view.rerender(tree('b2')));
    await lastRead().resolve(bom(1, '3', '3'));
    await act(async () => view.rerender(tree('b1')));
    expect(screen.getByTestId('load')).toHaveTextContent('loading');
    await lastRead().resolve(bom(1));
    await user.type(quantity(['k1']), '5');
    expect(quantity(['k1'])).toHaveValue('15');

    const count = reads.api.calls.length;
    await old.resolve(bom(2, '17'));
    expect(quantity(['k1'])).toHaveValue('15');
    expect(screen.getByTestId('base')).toHaveTextContent('1');
    expect(reads.api.calls).toHaveLength(count + 1);
    await lastRead().resolve(bom(2, '17'));
    expect(quantity(['k1'])).toHaveValue('15');
    expect(screen.getByTestId('base')).toHaveTextContent('1');
    expect(screen.getByTestId('conflict')).toHaveTextContent('remote-changed:2');
  });
});
