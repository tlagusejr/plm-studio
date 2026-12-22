import { describe, expect, it } from 'vitest';
import { act } from '@testing-library/react';
import { useVersionedDraft, type VersionedSnapshot } from '../../src/hooks';
import { renderScoped } from './hookHarness';

interface Form {
  name: string;
  note: string;
}
interface Props {
  scopeId: string;
  targetId: string;
  snapshot: VersionedSnapshot<Form> | null;
}

const at = (version: number, name = 'server', note = ''): VersionedSnapshot<Form> => ({ version, value: { name, note } });
const a = (snapshot: Props['snapshot']): Props => ({ scopeId: 's1', targetId: 'a', snapshot });
const setup = (snapshot: Props['snapshot'] = at(5)) => renderScoped((p: Props) => useVersionedDraft<Form>(p), a(snapshot));
type View = Awaited<ReturnType<typeof setup>>;
const type = (view: View, name: string) => act(async () => view.current.edit((v) => ({ ...v, name })));

describe('useVersionedDraft', () => {
  it('follows new snapshots until the first edit', async () => {
    const view = await setup(null);
    expect(view.current).toMatchObject({ value: null, baseVersion: null, dirty: false });
    expect(view.current.submission()).toBeNull();
    await view.show(a(at(5)));
    await view.show(a(at(6, 'newer')));
    expect(view.current).toMatchObject({ value: { name: 'newer' }, baseVersion: 6, dirty: false, remote: null });
  });

  it('keeps the draft and its base version through a refetch while editing', async () => {
    const view = await setup();
    await type(view, 'mine');
    await view.show(a(null));
    await view.show(a(at(8, 'theirs')));
    expect(view.current).toMatchObject({ value: { name: 'mine' }, baseVersion: 5, dirty: true, remote: { version: 8, value: { name: 'theirs' } } });
    await view.show(a(at(7, 'older response')));
    expect(view.current.remote?.version).toBe(8);
    expect(view.current.submission()).toMatchObject({ value: { name: 'mine' }, baseVersion: 5 });
  });

  it('changes the base version only by an explicit rebase or discard', async () => {
    const view = await setup();
    await type(view, 'mine');
    await view.show(a(at(8, 'theirs')));
    await act(async () => view.current.rebase());
    expect(view.current).toMatchObject({ value: { name: 'mine' }, baseVersion: 8, dirty: true, remote: null });
    await view.show(a(at(9, 'again')));
    await act(async () => view.current.discard());
    expect(view.current).toMatchObject({ value: { name: 'again' }, baseVersion: 9, dirty: false, remote: null });
  });

  it('adopts the saved value, but keeps edits typed after the save was sent on top of the new version', async () => {
    const view = await setup();
    await type(view, 'first');
    const sent = view.current.submission()!;
    await act(async () => view.current.markSaved(sent, at(6, 'first')));
    expect(view.current).toMatchObject({ value: { name: 'first' }, baseVersion: 6, dirty: false });

    await type(view, 'second');
    const again = view.current.submission()!;
    await type(view, 'second and more');
    await act(async () => view.current.markSaved(again, at(7, 'second')));
    expect(view.current).toMatchObject({ value: { name: 'second and more' }, baseVersion: 7, dirty: true, remote: null });
    // 저장 전에 시작한 조회가 늦게 끝나도 저장 결과를 되돌리지 않는다.
    await view.show(a(at(5, 'before save')));
    expect(view.current).toMatchObject({ value: { name: 'second and more' }, baseVersion: 7, remote: null });
  });

  it('sees an edit made in the same event when submitting', async () => {
    const view = await setup();
    await act(async () => {
      view.current.edit((v) => ({ ...v, name: 'x' }));
      view.current.edit((v) => ({ ...v, note: 'y' }));
      expect(view.current.submission()).toMatchObject({ value: { name: 'x', note: 'y' }, baseVersion: 5 });
    });
    expect(view.current.value).toEqual({ name: 'x', note: 'y' });
  });

  it('ignores a save submitted before leaving the target and coming back', async () => {
    const view = await setup(at(1));
    await type(view, 'old edit');
    const sent = view.current.submission()!;
    await view.show({ scopeId: 's1', targetId: 'b', snapshot: at(1, 'b') });
    await view.show(a(at(1)));
    expect(view.current).toMatchObject({ value: { name: 'server' }, baseVersion: 1, dirty: false });
    await type(view, 'new edit');
    await act(async () => view.current.markSaved(sent, at(2, 'old edit')));
    expect(view.current).toMatchObject({ value: { name: 'new edit' }, baseVersion: 1, dirty: true });
    await view.show(a(at(2, 'old edit')));
    expect(view.current).toMatchObject({ value: { name: 'new edit' }, baseVersion: 1, remote: { version: 2, value: { name: 'old edit' } } });
  });

  it('drops the draft in the same render when the target or user changes and ignores a late markSaved', async () => {
    const view = await setup();
    await type(view, 'secret');
    const sent = view.current.submission()!;
    const b: Props = { scopeId: 's1', targetId: 'b', snapshot: null };
    await view.show(b);
    expect(view.frames.filter((f) => f.props === b).every((f) => f.result.value === null)).toBe(true);
    const loaded: Props = { ...b, snapshot: at(5, 'b') };
    await view.show(loaded);
    await act(async () => view.current.markSaved(sent, at(6, 'secret')));
    expect(view.current).toMatchObject({ value: { name: 'b' }, baseVersion: 5, dirty: false });

    await type(view, 'secret b');
    await view.show({ ...loaded, snapshot: null });
    await view.switchUser('qa');
    expect(view.frames.filter((f) => f.login === 'qa').every((f) => f.result.value === null)).toBe(true);
  });
});
