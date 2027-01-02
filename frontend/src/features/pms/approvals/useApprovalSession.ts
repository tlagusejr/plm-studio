import { useLayoutEffect, useMemo } from 'react';
import { CSRF_COOKIE_NAME, readCookie } from '../../../api/client';
import { onAccountChange } from '../../../context/accountSignal';
import { useSession } from '../../../context/SessionContext';
import type { Approval, ApprovalBox } from '../../../api/types';

/** A decision comment and a withdrawal reason for the same request are separate texts. */
export type DraftPurpose = 'decision' | 'withdrawal';

type Decision = { result: Approval } | { error: unknown };

// As in NotificationBell, compare the per-login marker only in memory. A
// matching user ID alone cannot distinguish logout followed by the same login.
function loginMark() {
  try {
    return readCookie(CSRF_COOKIE_NAME);
  } catch {
    return null;
  }
}

// Bind a /me check to the login that initiated it, including while the inbox
// is unmounted. A second signal or rotation makes that response insufficient.
function loginGuard() {
  let mark = loginMark();
  let changed = false;
  return {
    matches: () => !changed && loginMark() === mark,
    invalidate: () => { changed = true; },
    beginCheck: () => {
      mark = loginMark();
      changed = false;
    },
  };
}

// One inbox can be mounted at a time. Route changes detach its listener, not the
// pending decision. A response can only reach an inbox in this same session.
export class ApprovalSession {
  private invalid = false;
  private notify?: () => void;
  constructor(private readonly login?: ReturnType<typeof loginGuard>) {}

  current = () => !this.invalid && (!this.login || this.login.matches());

  check() {
    if (this.invalid) return false;
    if (this.current()) return true;
    this.invalidate();
    return false;
  }

  beginCheck() {
    this.invalidate();
    this.login?.beginCheck();
  }

  subscribe = (notify: () => void) => {
    this.notify = notify;
    return () => {
      this.notify = undefined;
      // Without a readable generation marker, don't carry private text across visits.
      if (this.login && !loginMark() && this.drafts.size) this.invalidate();
    };
  };

  invalidate = () => {
    this.invalid = true;
    this.login?.invalidate();
    this.drafts.clear();
    this.pending.clear();
    this.onDecision = undefined;
    this.notify?.();
  };

  readonly drafts = new Map<string, Record<DraftPurpose, string> & { listedIn: ApprovalBox | null; revision: number }>();
  revision = 0;
  readonly pending = new Set<string>();
  onDecision?: (box: ApprovalBox, id: string, decision: Decision) => void;

  edit(id: string, purpose: DraftPurpose, text: string, listedIn: ApprovalBox | null) {
    const draft = { decision: '', withdrawal: '', ...this.drafts.get(id), [purpose]: text };
    if (draft.decision || draft.withdrawal) this.drafts.set(id, { ...draft, listedIn, revision: ++this.revision });
    else this.drafts.delete(id);
  }

  /** The user no longer has the role this text was written for. The other text is untouched. */
  drop(id: string, purpose: DraftPurpose) {
    const draft = this.drafts.get(id);
    if (!draft?.[purpose]) return;
    const rest = { ...draft, [purpose]: '' };
    if (rest.decision || rest.withdrawal) this.drafts.set(id, rest);
    else this.drafts.delete(id);
  }

  // Linked approvals can be outside the box. Only infer removal for a draft
  // previously listed here. Absence alone cannot discard newer edits.
  reconcile(box: ApprovalBox, items: Approval[], beforeRead: number, retainedMine: string | null) {
    const byId = new Map(items.map((item) => [item.id, item]));
    const removed = new Set<string>();
    for (const [id, draft] of this.drafts) {
      const item = byId.get(id);
      if (!item && id === retainedMine) continue;
      // A completed decision is authoritative even if typing continued during the GET.
      if (item ? item.status !== 'PENDING' : draft.listedIn === box && draft.revision <= beforeRead) {
        this.drafts.delete(id);
        removed.add(id);
      }
    }
    return removed;
  }
}

export function useApprovalSession(shared?: ApprovalSession) {
  const { sessionEpoch, currentUser, demoAvailable } = useSession();
  const principal = demoAvailable ? currentUser?.id : currentUser;
  const login = useMemo(() => shared || demoAvailable ? undefined : loginGuard(), [shared, sessionEpoch, demoAvailable]);
  const session = useMemo(() => shared ?? new ApprovalSession(login), [shared, sessionEpoch, principal, login]);
  useLayoutEffect(() => {
    if (shared || demoAvailable || !principal) return;
    const check = () => {
      if (!loginMark() || !session.current()) session.invalidate();
    };
    const visible = () => { if (document.visibilityState === 'visible') check(); };
    const stop = onAccountChange(session.invalidate);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', visible);
    return () => {
      stop();
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [shared, session, demoAvailable, principal]);
  useLayoutEffect(() => () => {
    if (shared) return;
    session.drafts.clear();
    session.pending.clear();
  }, [session, shared]);
  return session;
}
