import type { MbomSourceDiff, MbomSourceDiffEntry, MbomSourceView, PdmRevisionView } from '../../../api/types';

/** Where the compared revision sits relative to the pinned source. */
export type SourceOrder = 'older' | 'same' | 'newer' | 'unconfirmed';

/** Undefined when the history does not prove a usable position for a released revision. */
export function releasedSequence(history: PdmRevisionView[], revisionId?: string): number | undefined {
  const sequence = history.find((rev) => rev.state === 'RELEASED' && rev.revisionId === revisionId)?.sequenceNo;
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

/**
 * Pass only a diff and history read at the displayed scope version. Anything else is unconfirmed.
 * An empty target means the automatic comparison with the latest release.
 */
export function sourceOrder({ pin, target, diff, history }: {
  pin?: MbomSourceView;
  target: string;
  diff?: MbomSourceDiff | null;
  history: PdmRevisionView[];
}): SourceOrder {
  if (!pin || !diff) return 'unconfirmed';
  const samePair = diff.source.ebomBomId === pin.ebomBomId && diff.source.ebomRevisionId === pin.ebomRevisionId &&
    diff.target.ebomBomId === pin.ebomBomId && (!target || diff.target.ebomRevisionId === target);
  if (!samePair) return 'unconfirmed';
  const from = releasedSequence(history, pin.ebomRevisionId);
  const to = releasedSequence(history, diff.target.ebomRevisionId);
  if (from === undefined || to === undefined) return 'unconfirmed';
  // Only the automatic endpoint guarantees latest. An explicit target must differ from the source.
  if (from === to) return target ? 'unconfirmed' : 'same';
  return to < from ? 'older' : 'newer';
}

/** A removed or re-revisioned source row drops its MBOM links when the source is switched. */
export const dropsLinks = (entry: MbomSourceDiffEntry) =>
  entry.kinds.includes('REMOVED') || entry.kinds.includes('REVISION_CHANGED');

export function switchImpact(entries: MbomSourceDiffEntry[]): { lostLinks: number; ambiguous: boolean } {
  const dropped = entries.filter(dropsLinks);
  const lostLinks = dropped.reduce((count, entry) => count + entry.lineKeys.length, 0);
  // A removed key and a new occurrence of the same part do not prove continuity.
  const droppedParts = new Set(dropped.flatMap((entry) =>
    entry.before && entry.lineKeys.length ? [entry.before.childPartId] : []));
  const ambiguous = entries.some((entry) => !!entry.after && !entry.before && droppedParts.has(entry.after.childPartId));
  return { lostLinks, ambiguous };
}
