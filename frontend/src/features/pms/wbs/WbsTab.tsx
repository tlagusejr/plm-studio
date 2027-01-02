import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Edit2,
  Link2,
  Plus,
  Trash2,
  RefreshCw,
} from 'lucide-react';
import { ApiError, isAbortError, plmApi, type RequestContext } from '../../../api/client';
import { createLinkedAbortController, getBusinessTodayIso } from '../../../api/dateUtils';
import { formatPercent } from '../../../api/labels';
import type { Dependency, Member, Project, Task, Wbs } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices, useScopedQuery } from '../../../hooks';
import { translate, useCurrentLocale, type Locale, type MessageKey } from '../../../i18n/I18nContext';
import { toBannerError } from '../common/bannerError';
import { useProjectWriteSyncScope } from '../common/projectWriteSync';
import { useProjectQuery } from '../common/useProjectQuery';
import { useProjectSave } from '../common/useProjectSave';
import { useVanishedFocus, useWbsVisit } from './useWbsVisit';
import {
  blockedReason,
  formOf,
  isAccessRefusal,
  isGoneParent,
  isReadDenied,
  needsLatest,
  resolveForm,
  reviewFields,
  sameFieldValue,
  TASK_FIELDS,
  unresolvedFields,
  type FieldChoice,
  type TaskConflict,
  type TaskField,
  type TaskForm,
} from './wbsConflict';
import { WbsConflictPanel } from './WbsConflictPanel';
import { WbsDeleteConfirm } from './WbsDeleteConfirm';

const ROW_HEIGHT = 44;
// 조회 중에는 disabled 대신 aria-disabled로 막아 초점을 지킨다. 모양은 공용 버튼의 disabled와 같다.
const BLOCKED_STYLE =
  'aria-disabled:bg-carbon-disabled aria-disabled:text-carbon-disabled-ink aria-disabled:border-carbon-disabled-line aria-disabled:cursor-not-allowed';

/** 누르고 있는 Enter는 이용자가 새로 누른 것이 아니다. 그사이 초점이 옮겨 간 버튼이나 입력칸에서 폼을 보내지 않게, 뗄 때까지 무시한다. */
const ignoreHeldEnter = (e: React.KeyboardEvent) => {
  if (e.key === 'Enter' && e.repeat) e.preventDefault();
};

/** 다른 창에 가려 늦게 알리는 실패의 문구와 대상. */
interface LateFailure {
  message: 'wbs.late.failed' | 'wbs.late.linkFailed' | 'wbs.late.unlinkFailed';
  params: Record<string, string>;
}

/** 상세와 목록이 새로 온 뒤에 이어 갈 동작. 창을 여는 데까지만 잇고 쓰기는 그 창에서 이용자가 확정한다. */
interface WaitingAction {
  kind: keyof typeof WAITING_TITLE;
  /** 수정·삭제할 작업이나 하위 작업을 붙일 상위 작업. */
  taskId: string | null;
}
const WAITING_TITLE = {
  edit: '작업 수정',
  create: '새 WBS 작업 추가',
  delete: '작업 삭제',
  dependency: 'FS 선후행 의존선 추가',
};

const DEPENDENCY_READ_STYLE =
  'text-xs text-carbon-ink border border-carbon-hairline border-l-4 border-l-carbon-accent bg-carbon-surface-1 px-3 py-2';
/** 연결 삭제를 눌렀지만 새로 읽기만 했을 때의 안내. 뒷말은 새 목록에서 할 수 있는 일에 맞춘다. */
const DEPENDENCY_READ_TEXT: Record<Locale, Record<'kept' | 'again' | 'gone', string>> = {
  ko: {
    kept: '목록을 새로 불러왔습니다. 삭제하지 않았습니다.',
    again: '삭제하려면 연결을 확인하고 다시 선택하세요.',
    gone: '선택했던 연결은 이미 목록에 없습니다.',
  },
  en: {
    kept: 'The list has been refreshed. Nothing was deleted.',
    again: 'To delete the dependency, check it in the list and choose Delete again.',
    gone: 'The dependency you selected is no longer in the list.',
  },
};

interface VisibleWbsRow {
  task: Task;
  depth: number;
  hasChildren: boolean;
}

interface WbsTabProps {
  project: Project;
  members: Member[];
  isPm: boolean;
  isMember: boolean;
  isReadOnly: boolean;
  highlightTaskId?: string | null;
  overdueOnly?: boolean;
  onRemoteVersionDetected: (version: number) => void;
  refreshingDetail?: boolean;
  visit?: ReturnType<typeof useWbsVisit>;
  /** afterWbsEdit: 편집 창을 닫으며 시작하는 조회. 실패해 이 탭이 사라지면 상위 페이지가 초점을 옮긴다. */
  onReloadProject: (options?: { afterWbsEdit?: boolean }) => Promise<void>;
  /** 편집 뒤 WBS 접근이 거절돼 이 탭의 내용과 함께 초점이 사라졌다. 남아 있는 요소로 옮긴다. */
  onFocusLost?: () => void;
}

function parseIsoDay(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, (m || 1) - 1, d || 1) / 86_400_000);
}

function formatDayToMonthLabel(dayNum: number): string {
  const dt = new Date(dayNum * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function buildTreeRows(tasks: Task[], collapsedIds: Set<string>): VisibleWbsRow[] {
  const taskIdSet = new Set(tasks.map((t) => t.id));
  const childrenMap = new Map<string | null, Task[]>();
  for (const t of tasks) {
    const key = t.parentId && taskIdSet.has(t.parentId) ? t.parentId : null;
    const list = childrenMap.get(key) ?? [];
    list.push(t);
    childrenMap.set(key, list);
  }
  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.sortNo - b.sortNo || a.id.localeCompare(b.id));
  }

  const rows: VisibleWbsRow[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, depth: number) => {
    const list = childrenMap.get(parentId) ?? [];
    for (const t of list) {
      if (visited.has(t.id)) continue;
      visited.add(t.id);
      const kids = childrenMap.get(t.id) ?? [];
      const hasChildren = kids.length > 0;
      rows.push({ task: t, depth, hasChildren });
      if (hasChildren && !collapsedIds.has(t.id)) {
        walk(t.id, depth + 1);
      }
    }
  };

  walk(null, 0);
  return rows;
}

/** 상세와 목록의 버전이 거듭 달랐다. 섞인 내용으로는 비교하지 않고 사용자가 다시 확인하게 한다. */
const SNAPSHOT_MISMATCH = Symbol('snapshot-mismatch');

export const WbsTab: React.FC<WbsTabProps> = ({
  project,
  members,
  isPm,
  isMember,
  isReadOnly,
  highlightTaskId,
  overdueOnly = false,
  onRemoteVersionDetected,
  refreshingDetail = false,
  visit: projectVisit,
  onReloadProject,
  onFocusLost,
}) => {
  const { currentUser, sessionEpoch, getRequestContext } = useSession();
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params);
  const { selectable, memberLabel, rechooseMessage, keepsInactive, recheckAfter } = useMemberChoices();

  const [error, setError] = useState<ApiError | string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [showOverdueOnly, setShowOverdueOnly] = useState<boolean>(overdueOnly);

  // Task Modal (create / edit)
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const taskFormRef = useRef<HTMLFormElement>(null);
  const editSequence = useRef(0);
  const [hasFollowUp, setHasFollowUp] = useState(false);
  const [taskError, setTaskError] = useState<ApiError | string | null>(null);
  const [taskBaseVersion, setTaskBaseVersion] = useState<number>(project.projectVersion);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const [title, setTitle] = useState('');
  const [parentId, setParentId] = useState<string>('');
  const [sortNo, setSortNo] = useState<string>('10');
  const [assigneeId, setAssigneeId] = useState<string>('');
  const [startDate, setStartDate] = useState(project.startDate);
  const [endDate, setEndDate] = useState(project.endDate);
  const [weight, setWeight] = useState<string>('1');
  const [progress, setProgress] = useState<string>('0');
  // 거절된 저장. 최신 내용과 비교해 풀기 전에는 같은 버전으로 다시 보내지 않는다.
  const [conflict, setConflict] = useState<TaskConflict | null>(null);
  const [missingChoices, setMissingChoices] = useState<TaskField[]>([]);
  const [rebasedVersion, setRebasedVersion] = useState<number | null>(null);
  // 비교하며 읽은 WBS. 탭의 목록은 창을 닫을 때 맞추므로 그동안 창의 선택지에만 쓴다.
  const [latestWbs, setLatestWbs] = useState<Wbs | null>(null);
  const checkSeq = useRef(0);
  const checkAbort = useRef<(() => void) | null>(null);
  const focusSave = useRef(false);
  const editingTaskRef = useRef(editingTask);
  editingTaskRef.current = editingTask;

  const [deleting, setDeleting] = useState<{ task: Task; version: number; fromDialog: boolean } | null>(null);
  // 편집 창에서 시작한 삭제의 작업. 결과를 그 작업의 창에만 알린다.
  const dialogDelete = useRef<string | null>(null);

  // Dependency Modal
  const [depModalOpen, setDepModalOpen] = useState(false);
  const [depBaseVersion, setDepBaseVersion] = useState<number>(project.projectVersion);
  const [predId, setPredId] = useState('');
  const [succId, setSuccId] = useState('');
  const [depStale, setDepStale] = useState<ApiError | null>(null);
  const [depChecking, setDepChecking] = useState(false);
  const [depNotice, setDepNotice] = useState('');
  // 의존선 창의 다시 확인이 남긴 실패. 같은 자리에 온 다른 오류와 구분한다.
  const depCheckError = useRef<ApiError | string | null>(null);
  const depPredRef = useRef<HTMLSelectElement>(null);
  const depFormRef = useRef<HTMLFormElement>(null);
  // 확인하는 동안에도 선택을 바꿀 수 있으므로 응답이 왔을 때의 선택을 본다.
  const depChoice = useRef({ predId, succId });
  depChoice.current = { predId, succId };

  // 마지막 거절 때 화면에 있던 상세와 목록. 둘 다 새로 읽어 서로 맞을 때까지 이 화면에서 새 편집을 시작하지 않는다.
  const [refused, setRefused] = useState<{ project: Project; wbs: Wbs | null; version: number } | null>(null);

  // 다른 창이 열려 있는 사이에 온 작업 저장이나 의존선 추가·삭제의 실패. 그 창의 저장이 목록을 다시 읽어도 남기고, 이용자가 닫거나 다음 창을 열면 지운다.
  const [lateFailures, setLateFailures] = useState<Array<LateFailure & { key: number; error: ApiError | string }>>([]);
  const lateFailureKey = useRef(0);
  const windowOpen = taskModalOpen || depModalOpen || deleting !== null;
  const windowOpenRef = useRef(windowOpen);
  windowOpenRef.current = windowOpen;
  useEffect(() => {
    if (windowOpen) setLateFailures([]);
  }, [windowOpen]);
  const reportBehindWindow = (change: LateFailure, failure: unknown) => {
    lateFailureKey.current += 1;
    const entry = { ...change, key: lateFailureKey.current, error: toBannerError(failure) };
    setLateFailures((prev) => [...prev, entry]);
  };
  // 마지막 행 동작이 의존선 삭제이면 그 의존선. 작업 삭제이면 null이다.
  const removedDependency = useRef<LateFailure | null>(null);
  const dropLateFailure = (key: number) => setLateFailures((prev) => prev.filter((failure) => failure.key !== key));

  const stopChecking = () => {
    checkSeq.current += 1;
    checkAbort.current?.();
    checkAbort.current = null;
  };
  const resetConflict = () => {
    stopChecking();
    setConflict(null);
    setMissingChoices([]);
    setRebasedVersion(null);
    setLatestWbs(null);
    setDepStale(null);
    setDepChecking(false);
    setDepNotice('');
  };
  useEffect(() => stopChecking, []);

  useEffect(() => {
    setShowOverdueOnly(overdueOnly);
  }, [overdueOnly]);

  // Close all open modals immediately on user switch
  useEffect(() => {
    setTaskModalOpen(false);
    setHasFollowUp(false);
    setDepModalOpen(false);
    setEditingTask(null);
    setTaskError(null);
    setError(null);
    setDeleting(null);
    setRefused(null);
    resetConflict();
  }, [sessionEpoch]);

  // 상세·멤버·게이트 조회가 실패하면 상위 페이지가 WBS 전체를 제거한다.
  // 쓰기마다 WBS는 즉시 읽되, 현재 창을 닫을 때까지 상세 동기화만 합쳐 둔다.
  const scope = useProjectWriteSyncScope();
  const localVisit = useWbsVisit(sessionEpoch);
  const visit = projectVisit ?? localVisit;
  const [waiting, setWaiting] = useState<WaitingAction | null>(null);

  const [accessError, setAccessError] = useState<ApiError | null>(null);
  const {
    data: wbs,
    loading,
    error: wbsError,
    reload: loadWbs,
  } = useProjectQuery<Wbs>({
    projectId: project.id,
    targetId: 'wbs',
    reloadKey: project.projectVersion,
    load: (ctx) => {
      setError(null);
      return plmApi.getWbs(project.id, ctx);
    },
    onLoaded: (res) => {
      if (visit.reloadWbs !== loadWbs) return;
      setAccessError(null);
      if (res.projectVersion > project.projectVersion) onRemoteVersionDetected(res.projectVersion);
    },
    onFailed: (failure) => {
      // 아직 읽은 목록이 없으면 그 실패는 목록 자리에 계속 보인다.
      if (shown.current.wbs) setError(failure);
      if (isReadDenied(failure)) loseAccess(failure);
    },
  });
  // 응답을 기다리는 사이 화면이 새로 읽혔을 수 있으므로 표시할 때의 상세와 목록을 기록한다.
  const shown = useRef({ project, wbs });
  shown.current = { project, wbs };
  const markRefused = (version = 0) =>
    setRefused((prev) => ({ ...shown.current, version: Math.max(prev?.version ?? 0, version) }));
  const awaitingFresh = refused !== null && (
    loading || refreshingDetail || wbsError !== null || !wbs || wbs === refused.wbs || project === refused.project ||
    wbs.projectVersion !== project.projectVersion || project.projectVersion < refused.version);
  // 버전 충돌을 비교하지 않고 닫은 때의 목록. 새 목록을 읽는 동안 도구 모음에서 이 버전으로 추가하지 않는다.
  const dismissedWbs = useRef<Wbs | null>(null);
  // 비교 조회가 실패한 채 닫았거나, 의존선 추가·목록의 삭제나 창을 닫은 뒤의 작업 저장·삭제가 버전 충돌로 거절된 때의 목록. 그때는 읽지 않고, 이 목록에서 다음에 누른 동작이 먼저 새로 읽는다.
  const unreadWbs = useRef<Wbs | null>(null);
  const mustReadFirst = () => wbs !== null && unreadWbs.current === wbs;
  /** 보낸 버전이 거절됐다. 응답을 기다리는 사이 더 새 목록을 받았으면 그 목록은 다시 읽지 않는다. */
  const markUnread = (failure: unknown, sentVersion: number) => {
    const list = shown.current.wbs;
    if (failure instanceof ApiError && failure.isStaleVersion && list && list.projectVersion <= sentVersion) unreadWbs.current = list;
  };
  // 연결 삭제의 마지막 누름이 새로 읽기만 했다.
  const dependencyPressRead = useRef(false);
  // 그 누름이 읽던 목록과 새로 받은 목록. 새로 받은 목록이 그대로 보이는 동안만 안내한다.
  const [dependencyRead, setDependencyRead] = useState<{ id: string; from: Wbs | null; result: Wbs | null } | null>(null);
  const rereadingDismissed = loading && wbs !== null && wbs === dismissedWbs.current;
  const actionsBlocked = refreshingDetail || awaitingFresh || rereadingDismissed;
  // 읽을 권한이 없어졌다. 편집 중인 내용도 남기지 않는다.
  const loseAccess = (failure: ApiError) => {
    // 창이 열려 있거나 방금 닫혔거나 사라진 행의 초점을 옮기던 중이면, 지금 본문에 있어도 이용자가 고른 위치가 아니다.
    visit.focusLost = taskModalOpen || depModalOpen || wasTaskOpen.current ||
      (visit.afterEdit !== null && (document.activeElement !== document.body || restoreFocus.current !== null));
    setAccessError(failure);
    setLateFailures([]);
    setDeleting(null);
    closeTaskModal();
    closeDepModal();
  };

  useLayoutEffect(() => {
    visit.reloadWbs = loadWbs;
    // 상세 대기 중에는 아직 입력을 받지 않았으므로 새 조회를 막지 않는다.
    visit.editing = (taskModalOpen && !waiting) || depModalOpen;
    if (!visit.editing) void visit.flush();
    return () => {
      visit.reloadWbs = null;
      visit.editing = false;
    };
  }, [visit, loadWbs, taskModalOpen, waiting, depModalOpen]);

  useEffect(() => () => {
    visit.focusLost = false;
    if (!visit.editing && (!scope || scope.isActive())) void visit.flush();
  }, [visit, scope]);

  const reloadAfterSave = async (afterWbsEdit: boolean) => {
    // 직접 다시 저장하면 이전 보류분도 이번 상세 조회로 합친다.
    visit.clear();
    if (afterWbsEdit) visit.afterEdit = 'detail';
    await (visit.reloadWbs ?? loadWbs)();
    if (scope && !scope.isActive()) return;
    if (visit.editing) visit.defer(() => onReloadProject({ afterWbsEdit: true }));
    else await onReloadProject({ afterWbsEdit });
  };
  // 권한이나 대상이 바뀌어 거절됐다. 비교하지 않고 닫아도 다시 읽은 뒤에만 편집하게 한다.
  const reloadOnClose = (next: ApiError | string | null) => {
    if (!isAccessRefusal(next)) return;
    markRefused();
    visit.defer(() => onReloadProject({ afterWbsEdit: true }));
  };
  const showTaskError = (next: ApiError | string | null) => {
    stopChecking();
    reloadOnClose(next);
    setTaskError(next);
    if (next) setRebasedVersion(null);
    setMissingChoices([]);
    setConflict(needsLatest(next) ? { phase: 'unchecked', choices: {} } : null);
  };
  // 작업 창과 의존선 창은 함께 열리지 않으므로 하나를 같이 쓴다.
  const form = useProjectSave({
    reload: () => reloadAfterSave(true),
    setError: (next) => {
      // 앞선 저장의 재조회와 현재 작업의 오류를 분리한다.
      // 새 폼을 열지 않고 닫은 뒤 도착한 실패는 기존대로 탭에서 알린다.
      if (taskFormRef.current) showTaskError(next);
      else {
        setError(next);
        setDepStale(depFormRef.current && needsLatest(next) ? next : null);
        if (depFormRef.current) reloadOnClose(next);
      }
    },
  });
  const rowAction = useProjectSave({
    setError: (next) => {
      const taskId = dialogDelete.current;
      if (taskId !== null && taskFormRef.current && editingTaskRef.current?.id === taskId) showTaskError(next);
      // 탭의 오류는 의존선 창에도 보이고, 열린 창을 저장하면 지워진다.
      else if (next && removedDependency.current && windowOpenRef.current) reportBehindWindow(removedDependency.current, next);
      else setError(next);
    },
    reload: () => reloadAfterSave(dialogDelete.current !== null),
  });

  const taskErrorNotice = useRef<HTMLDivElement>(null);
  const submittedInput = useRef<HTMLInputElement | null>(null);
  const tabRef = useRef<HTMLDivElement>(null);
  const returnAction = useRef<string | null>(null);
  const overdueFilter = useRef<HTMLInputElement>(null);
  const wasTaskOpen = useRef(false);
  const restoreFocus = useRef<'pending' | 'filter' | null>(null);
  const focusWatch = useVanishedFocus((element) => {
    // 행의 동작은 재조회 뒤 같은 동작으로 돌아가고, 오류 안내나 도구 모음의 버튼은 필터가 대신한다.
    returnAction.current = element.dataset.wbsAction ?? null;
    restoreFocus.current = 'pending';
  });
  const closeTaskModal = () => {
    setWaiting(null);
    setTaskModalOpen(false);
    setHasFollowUp(false);
    setTaskError(null);
    resetConflict();
    submittedInput.current = null;
  };
  /** 상세와 목록을 새로 읽는다. */
  const readAgain = async () => {
    // 목록은 상세의 버전이 바뀔 때 다시 읽는다. 이미 상세보다 오래됐으면 버전이 그대로일 수 있으므로 함께 읽는다.
    const listBehind = wbs !== null && wbs.projectVersion < project.projectVersion;
    await Promise.all([onReloadProject({ afterWbsEdit: true }), listBehind ? visit.reloadWbs?.() : undefined]);
  };
  /** 이용자가 직접 닫는다. 비교에 실패하지 않은 버전 충돌이면 상세와 목록을 새로 읽는다. */
  const dismissTaskModal = () => {
    if (conflict && taskError instanceof ApiError && taskError.isStaleVersion) {
      // 버전이 거듭 달라 실패했으면 failure가 없고, 비교하며 이미 재조회를 예약했다.
      if (conflict.phase === 'failed' && conflict.failure !== undefined) unreadWbs.current = wbs;
      if (conflict.phase === 'unchecked' || conflict.phase === 'checking' || conflict.phase === 'review') {
        dismissedWbs.current = wbs;
        visit.defer(readAgain);
      }
    }
    closeTaskModal();
  };
  const closeDepModal = () => {
    setDepModalOpen(false);
    resetConflict();
  };
  const keepEditing = () => {
    if (form.saving) submittedInput.current = null;
  };
  const recordTaskEdit = () => {
    // 숫자 입력 도중이나 원래 값으로 되돌린 경우도 제출 뒤의 편집이다.
    editSequence.current += 1;
    keepEditing();
  };
  const dismissTaskError = () => {
    const target = submittedInput.current ?? taskFormRef.current?.querySelector<HTMLElement>(
      '#task-progress-input:enabled, button[type="submit"]:enabled',
    );
    setTaskError(null);
    target?.focus();
  };
  // 오류 안내가 처음 그려질 때부터 초점과 스크롤 위치가 일치해야 한다.
  useLayoutEffect(() => {
    const notice = taskErrorNotice.current;
    if (!taskError || !notice) return;
    const active = document.activeElement;
    // 입력칸에서 Enter로 제출하면 저장 버튼과 달리 초점이 그대로 남는다.
    if (active === document.body || active === submittedInput.current) {
      notice.focus();
      notice.scrollIntoView?.({ block: 'start' });
    } else if (active && notice.closest('form')?.contains(active)) {
      // 좁은 화면에서 안내가 추가되면 사용자가 선택한 버튼이 아래로 밀릴 수 있다.
      active.scrollIntoView?.({ block: 'nearest' });
    }
  }, [taskError]);

  useEffect(() => {
    const closed = wasTaskOpen.current && !taskModalOpen;
    wasTaskOpen.current = taskModalOpen;
    if (accessError) {
      const lost = visit.focusLost;
      visit.focusLost = false;
      restoreFocus.current = null;
      if (lost && document.activeElement === document.body) onFocusLost?.();
      return;
    }
    if (taskModalOpen || depModalOpen) {
      restoreFocus.current = null;
      return;
    }
    if (!closed && !restoreFocus.current) return;
    const filter = overdueFilter.current;
    const active = document.activeElement;
    const waitingOnFilter = restoreFocus.current === 'filter' && active === filter;
    restoreFocus.current = null;
    const trigger = returnAction.current
      ? tabRef.current?.querySelector<HTMLButtonElement>(`[data-wbs-action="${returnAction.current}"]`)
      : null;
    // 공용 창이 원래 버튼으로 돌려놓은 경우에도 화면 가장자리에 여유를 둔다.
    if (active !== document.body && active !== trigger && !waitingOnFilter) return;
    if (loading || awaitingFresh) {
      // 행이나 수정 버튼이 없는 동안에는 필터에서 Tab으로 계속 이동할 수 있다.
      restoreFocus.current = 'filter';
      filter?.focus();
      return;
    }
    if (trigger && !trigger.disabled && active !== trigger) trigger.focus();
    if (trigger && document.activeElement === trigger) {
      // 글꼴 로딩 후 상단이 한 줄 늘어나도 연필이 가려지지 않게 복귀할 때만 조정한다.
      const { top, bottom, height } = trigger.getBoundingClientRect();
      if (top < height || bottom + height > window.innerHeight) {
        trigger.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      }
    } else if (document.activeElement === document.body) filter?.focus();
  });

  const seenVersion = useRef(project.projectVersion);
  useEffect(() => {
    // 새 버전을 받은 렌더에서는 그에 따른 WBS 재조회가 아직 loading에 나타나지 않는다.
    const reloading = seenVersion.current !== project.projectVersion;
    seenVersion.current = project.projectVersion;
    if (visit.afterEdit === 'wbs' && !reloading && !loading && !refreshingDetail) visit.afterEdit = null;
  });

  const detailReadFor = useRef<Wbs | null>(null);
  useEffect(() => {
    if (!refused) return;
    if (!awaitingFresh) {
      setRefused(null);
      return;
    }
    // 창이 열려 있으면 닫을 때 읽는다. 실패한 조회는 이용자가 다시 시작한다.
    if (taskModalOpen || depModalOpen || loading || refreshingDetail || wbsError !== null || !wbs) return;
    // 상세가 더 새 버전이면 위의 조회가 스스로 다시 읽는다.
    if (project === refused.project || project.projectVersion > wbs.projectVersion) return;
    if (wbs === refused.wbs) void loadWbs();
    else if (wbs.projectVersion > project.projectVersion && detailReadFor.current !== wbs) {
      detailReadFor.current = wbs;
      void onReloadProject({ afterWbsEdit: true });
    }
  });

  const snapshotVersion = () => wbs?.projectVersion ?? project.projectVersion;
  const formWbs = latestWbs && latestWbs.projectVersion > (wbs?.projectVersion ?? -1) ? latestWbs : wbs;

  // WBS가 상세의 멤버 목록보다 최신일 수 있다. 이름만 보충하고 초안과 저장 버전은 그대로 둔다.
  const missingAssignee = taskModalOpen && !waiting
    ? [editingTask?.assigneeId, assigneeId].find(id => id && !members.some(m => m.userId === id))
    : null;
  const lookup = useScopedQuery({
    scopeId: project.id,
    targetId: JSON.stringify([editingTask?.id, taskBaseVersion, missingAssignee]),
    enabled: Boolean(missingAssignee),
    load: async ctx => {
      const list = await plmApi.listMembers(project.id, ctx);
      return list.items.find(m => m.userId === missingAssignee && m.displayName.trim()) ?? null;
    },
  });
  const taskMembers = lookup.data ? [...members, lookup.data] : members;
  const unknownName = lookup.status === 'loading' ? '담당자 이름 확인 중' : '담당자 이름 확인 불가';
  const memberName = (uid: string | null) => {
    if (!uid) return '미배정';
    return taskMembers.find(m => m.userId === uid)?.displayName || (uid === missingAssignee ? unknownName : '담당자 이름 확인 불가');
  };

  // Recompute business-timezone (Asia/Seoul) today on each render/filter/reload — never freeze UTC at mount
  const todayIso = getBusinessTodayIso();

  const visibleRows = useMemo(() => {
    if (!wbs) return [];
    if (!showOverdueOnly) {
      return buildTreeRows(wbs.tasks, collapsedIds);
    }
    // When overdue filter is active, search across the ENTIRE tree ignoring collapse state,
    // and include matching overdue leaves along with their ancestor path.
    const fullRows = buildTreeRows(wbs.tasks, new Set());
    const byId = new Map<string, Task>();
    for (const t of wbs.tasks) byId.set(t.id, t);

    const includedIds = new Set<string>();
    for (const r of fullRows) {
      if (r.task.isLeaf && r.task.progress < 100 && r.task.endDate < todayIso) {
        let cur: Task | undefined = r.task;
        while (cur) {
          includedIds.add(cur.id);
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
      }
    }
    return fullRows.filter((r) => includedIds.has(r.task.id));
  }, [wbs, collapsedIds, showOverdueOnly, todayIso]);

  const taskById = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of wbs?.tasks ?? []) map.set(t.id, t);
    return map;
  }, [wbs]);

  const leafTasks = useMemo(() => (formWbs?.tasks ?? []).filter((t) => t.isLeaf), [formWbs]);

  // Gantt geometry calculation
  const gantt = useMemo(() => {
    const dates = [project.startDate, project.endDate];
    for (const t of wbs?.tasks ?? []) {
      dates.push(t.startDate, t.endDate);
    }
    const dayNums = dates.map(parseIsoDay);
    const minDay = Math.min(...dayNums);
    const maxDay = Math.max(...dayNums, minDay + 14);
    const totalDays = Math.max(14, maxDay - minDay + 1);
    const pxPerDay = Math.max(4, Math.min(12, Math.ceil(900 / totalDays)));
    const totalWidth = Math.max(680, totalDays * pxPerDay);

    // Build month ticks
    const ticks: Array<{ label: string; leftPx: number }> = [];
    let cursor = minDay;
    let lastLabel = '';
    while (cursor <= maxDay) {
      const lbl = formatDayToMonthLabel(cursor);
      if (lbl !== lastLabel) {
        ticks.push({ label: lbl, leftPx: (cursor - minDay) * pxPerDay });
        lastLabel = lbl;
      }
      cursor += 1;
    }

    const rowIndexMap = new Map<string, number>();
    visibleRows.forEach((r, idx) => rowIndexMap.set(r.task.id, idx));

    const barRect = (t: Task) => {
      const startOffset = parseIsoDay(t.startDate) - minDay;
      const spanDays = Math.max(1, parseIsoDay(t.endDate) - parseIsoDay(t.startDate) + 1);
      return {
        left: startOffset * pxPerDay,
        width: Math.max(8, spanDays * pxPerDay),
      };
    };

    return { minDay, maxDay, totalDays, pxPerDay, totalWidth, ticks, rowIndexMap, barRect };
  }, [project.startDate, project.endDate, wbs, visibleRows]);

  const toggleCollapse = (taskId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const openCreateTask = (defaultParentId: string | null = null) => {
    setEditingTask(null);
    returnAction.current = defaultParentId ? `child-${defaultParentId}` : null;
    setTaskBaseVersion(snapshotVersion());
    setTitle('');
    setParentId(defaultParentId ?? '');
    setSortNo(String(((wbs?.tasks.length ?? 0) + 1) * 10));
    setAssigneeId('');
    setStartDate(project.startDate);
    setEndDate(project.endDate);
    setWeight('1');
    setProgress('0');
    resetConflict();
    form.startForm();
    setTaskModalOpen(true);
  };

  const openEditTask = (task: Task) => {
    returnAction.current = `edit-${task.id}`;
    if (refreshingDetail) {
      setWaiting({ kind: 'edit', taskId: task.id });
      setTaskModalOpen(true);
      return;
    }
    setEditingTask(task);
    setTaskBaseVersion(snapshotVersion());
    setTitle(task.title);
    setParentId(task.parentId ?? '');
    setSortNo(String(task.sortNo));
    setAssigneeId(task.assigneeId ?? '');
    setStartDate(task.startDate);
    setEndDate(task.endDate);
    setWeight(String(task.weight));
    setProgress(String(task.progress));
    resetConflict();
    form.startForm();
    setTaskModalOpen(true);
  };

  const openDependency = () => {
    setDepBaseVersion(snapshotVersion());
    resetConflict();
    form.startForm();
    setDepModalOpen(true);
  };

  /** 비교하지 못한 목록이면 새로 읽기 시작하고, 누른 동작은 읽은 뒤에 잇는다. */
  const readFirst = (kind: WaitingAction['kind'], taskId: string | null = null): boolean => {
    if (!mustReadFirst()) return false;
    returnAction.current = taskId && `${kind === 'create' ? 'child' : kind}-${taskId}`;
    setWaiting({ kind, taskId });
    setTaskModalOpen(true);
    void readAgain();
    return true;
  };
  const startEditTask = (task: Task) => {
    if (refreshingDetail || !readFirst('edit', task.id)) openEditTask(task);
  };
  const startCreateTask = (parent: string | null) => {
    if (!actionsBlocked && !readFirst('create', parent)) openCreateTask(parent);
  };
  const startDelete = (task: Task) => {
    if (!actionsBlocked && !readFirst('delete', task.id)) openDelete(task, false);
  };
  const startDependency = () => {
    if (!actionsBlocked && !readFirst('dependency')) openDependency();
  };

  const canMemberEditProgress = (task: Task): boolean =>
    !isReadOnly && isMember && !isPm && task.isLeaf && task.assigneeId === currentUser?.id;
  const canEditTask = (task: Task) => (!isReadOnly && isPm) || canMemberEditProgress(task);
  const canOpenEdit = (task: Task) => !awaitingFresh && canEditTask(task);
  const showEditColumn = visibleRows.some(({ task }) => canOpenEdit(task));

  useLayoutEffect(() => {
    if (depModalOpen && (!isPm || isReadOnly)) closeDepModal();
    if (deleting && (!isPm || isReadOnly || (wbs && wbs.projectVersion >= deleting.version &&
      !wbs.tasks.some((row) => row.id === deleting.task.id)))) setDeleting(null);
    if (!taskModalOpen) return;
    if (!waiting) {
      // 충돌을 푸는 동안에는 뒤에서 받은 목록이 입력을 지우지 않는다. 삭제나 권한 변경은 비교 결과로 알린다.
      if (conflict) return;
      // 쓰기 실패만으로 초안을 버리지 않는다. 새로 받은 권한이나 행이 편집을 거부하면 닫는다.
      const current = editingTask && wbs && wbs.projectVersion >= taskBaseVersion
        ? wbs.tasks.find(row => row.id === editingTask.id)
        : editingTask;
      if (editingTask ? !current || !canEditTask(current) : !isPm || isReadOnly) closeTaskModal();
      return;
    }
    if (refreshingDetail || loading) return;
    // 상세 버전이 바뀐 렌더에서는 WBS 재조회 효과가 아직 시작되지 않았을 수 있다.
    if (!wbsError && wbs && wbs.projectVersion < project.projectVersion) return;
    const { kind, taskId } = waiting;
    const task = wbs?.tasks.find(row => row.id === taskId);
    const allowed = !wbsError && (taskId === null || task) &&
      (kind === 'edit' ? task && canEditTask(task) : isPm && !isReadOnly && !actionsBlocked);
    closeTaskModal();
    if (!allowed) return;
    if (kind === 'create') openCreateTask(taskId);
    else if (kind === 'dependency') openDependency();
    else if (task && kind === 'edit') openEditTask(task);
    else if (task) openDelete(task, false);
  });

  useLayoutEffect(() => {
    if (!dependencyRead) return;
    const { from, result } = dependencyRead;
    const reading = loading || refreshingDetail;
    // 다른 동작이나 조회가 시작되거나 실패하면 지우고 되살리지 않는다.
    if (taskModalOpen || depModalOpen || deleting || rowAction.saving || (result && (reading || error || wbs !== result))) {
      setDependencyRead(null);
      return;
    }
    if (result || reading) return;
    if (wbsError || !wbs) setDependencyRead(null);
    // 상세 버전이 바뀐 렌더에서는 WBS 재조회 효과가 아직 시작되지 않았을 수 있다.
    else if (wbs.projectVersion >= project.projectVersion) setDependencyRead(wbs === from ? null : { ...dependencyRead, result: wbs });
  });

  const sendTask = (ctx: RequestContext) => {
    if (!editingTask) {
      return plmApi.createTask(
        project.id,
        {
          title: title.trim(),
          parentId: parentId || null,
          sortNo: Number(sortNo),
          assigneeId: assigneeId || null,
          startDate,
          endDate,
          weight: Number(weight),
          progress: Number(progress),
        },
        taskBaseVersion,
        ctx,
      );
    }
    if (!isPm && isMember) {
      return plmApi.updateTask(project.id, editingTask.id, { progress: Number(progress) }, taskBaseVersion, ctx);
    }
    const patch: Record<string, unknown> = {
      title: title.trim(),
      parentId: parentId || null,
      sortNo: Number(sortNo),
      ...(keepsInactive(assigneeId, editingTask.assigneeId) ? {} : { assigneeId: assigneeId || null }),
      weight: Number(weight),
    };
    if (editingTask.isLeaf) {
      patch.startDate = startDate;
      patch.endDate = endDate;
      patch.progress = Number(progress);
    }
    return plmApi.updateTask(project.id, editingTask.id, patch, taskBaseVersion, ctx);
  };

  const deletingThis = rowAction.saving && editingTask !== null && dialogDelete.current === editingTask.id;
  const handleSaveTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (form.saving || conflict || deletingThis) return;
    setRebasedVersion(null);
    const active = document.activeElement;
    submittedInput.current = active instanceof HTMLInputElement && active.form === e.currentTarget ? active : null;
    const submittedForm = e.currentTarget;
    const submittedSequence = editSequence.current;
    const change: LateFailure = { message: 'wbs.late.failed', params: { title: editingTask?.title ?? title.trim() } };
    void form.save(sendTask, {
      onSaved: ({ result, projectVersion }, isSameForm) => {
        if (!isSameForm) return;
        if (taskFormRef.current !== submittedForm) return;
        if (editSequence.current !== submittedSequence) {
          // 생성도 다음부터는 방금 저장한 작업만 수정한다. 재조회 버전으로 초안을 덮지 않는다.
          setEditingTask(result);
          setTaskBaseVersion(projectVersion);
          setHasFollowUp(true);
          return;
        }
        closeTaskModal();
      },
      onFailed: (failure) => {
        recheckAfter(failure);
        // 작업 창이 열려 있으면 그 창이 충돌을 알리고 푼다. 닫은 뒤에 온 거절만 목록에 남긴다.
        if (taskFormRef.current) return;
        markUnread(failure, taskBaseVersion);
        if (windowOpenRef.current) {
          // 삭제 확인이나 조회를 기다리는 창이 가렸다. 탭의 오류는 그 창이 이어 가며 지운다.
          setError(null);
          reportBehindWindow(change, failure);
        }
      },
      onLateFailure: (failure) => {
        if (!taskFormRef.current) markUnread(failure, taskBaseVersion);
        reportBehindWindow(change, failure);
      },
    });
  };

  const draft: TaskForm = { title, parentId, assigneeId, startDate, endDate, sortNo, weight, progress };
  const editsAsPm = isPm || !isMember;
  const editFields: readonly TaskField[] = editsAsPm ? TASK_FIELDS : ['progress'];
  const reviews = conflict?.latest && editingTask ? reviewFields(editingTask, draft, conflict.latest, editFields) : [];

  /** 비교하며 읽다가 거절됐다. 창과 목록을 지우고 상세를 다시 읽는다. */
  const leaveUnreadable = (failure: ApiError) => {
    setError(failure);
    visit.defer(() => onReloadProject({ afterWbsEdit: true }));
    loseAccess(failure);
  };

  /**
   * 상세의 권한과 상태, WBS를 함께 읽는다. 그사이 닫히거나 다른 확인이 시작됐으면 null이다.
   * 두 응답 사이에 다른 저장이 끼어들면 버전이 다르다. 한 번만 더 읽고, 그래도 다르면 SNAPSHOT_MISMATCH를 던진다.
   */
  const readLatest = async (): Promise<{ project: Project; wbs: Wbs } | null> => {
    stopChecking();
    const seq = checkSeq.current;
    const base = getRequestContext();
    const { controller, cleanup } = createLinkedAbortController(base.signal);
    checkAbort.current = () => controller.abort();
    const ctx = { demoUser: base.demoUser, signal: controller.signal };
    // 하나가 일시 실패해도 다른 하나의 거절을 놓치지 않는다. 거절은 나머지를 기다리지 않고 바로 알린다.
    const settled = <T,>(read: Promise<T>) => read.then(
      (value) => ({ value }),
      (failure: unknown) => {
        if (isReadDenied(failure)) throw failure;
        return { failure };
      },
    );
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const [projectRead, wbsRead] = await Promise.all([
          settled(plmApi.getProject(project.id, ctx)),
          settled(plmApi.getWbs(project.id, ctx)),
        ]);
        if (checkSeq.current !== seq) return null;
        if ('failure' in projectRead) throw projectRead.failure;
        if ('failure' in wbsRead) throw wbsRead.failure;
        const latestProject = projectRead.value;
        const nextWbs = wbsRead.value;
        // 상세와 목록은 이 창을 닫거나 저장한 뒤 한 번에 맞춘다.
        if (Math.max(latestProject.projectVersion, nextWbs.projectVersion) > project.projectVersion) {
          visit.defer(() => onReloadProject({ afterWbsEdit: true }));
        }
        if (latestProject.projectVersion === nextWbs.projectVersion) return { project: latestProject, wbs: nextWbs };
      }
      throw SNAPSHOT_MISMATCH;
    } catch (err) {
      if (checkSeq.current !== seq || isAbortError(err)) return null;
      if (isReadDenied(err)) {
        leaveUnreadable(err);
        return null;
      }
      throw err;
    } finally {
      cleanup();
    }
  };

  const checkLatest = async () => {
    if (!conflict || conflict.phase === 'checking') return;
    setMissingChoices([]);
    setConflict({ ...conflict, phase: 'checking', latest: undefined, failure: undefined });
    try {
      const latest = await readLatest();
      if (!latest) return;
      const reason = blockedReason(latest, { taskId: editingTask?.id ?? null, asPm: editsAsPm, userId: currentUser?.id });
      if (reason) {
        markRefused(Math.max(latest.project.projectVersion, latest.wbs.projectVersion));
        visit.defer(() => onReloadProject({ afterWbsEdit: true }));
      }
      const task = editingTask ? latest.wbs.tasks.find((row) => row.id === editingTask.id) ?? null : null;
      // 화면을 연 뒤 추가된 멤버일 수 있다. 고르기 전에 이름을 찾고, 찾지 못해도 비교는 보인다.
      let latestMembers: Member[] | undefined;
      const assignee = !reason && editsAsPm ? task?.assigneeId : null;
      if (assignee && !taskMembers.some((m) => m.userId === assignee)) {
        const seq = checkSeq.current;
        try {
          latestMembers = (await plmApi.listMembers(project.id, getRequestContext())).items;
        } catch (err) {
          // 멤버와 WBS는 읽을 수 있는 사람이 같다. 그 밖의 실패는 비교 화면이 이름을 확인하지 못했다고 알린다.
          if (checkSeq.current === seq && isReadDenied(err)) {
            leaveUnreadable(err);
            return;
          }
        }
        if (checkSeq.current !== seq) return;
      }
      // 다시 확인하면 서버 값이 달라졌을 수 있으므로 앞서 고른 값도 새로 고르게 한다.
      setConflict(reason
        ? { phase: 'blocked', reason, choices: {} }
        : { phase: 'review', latest: { wbs: latest.wbs, task, members: latestMembers }, choices: {} });
    } catch (err) {
      setConflict((prev) => prev && { ...prev, phase: 'failed', failure: err === SNAPSHOT_MISMATCH ? undefined : toBannerError(err) });
    }
  };

  const continueFrom = (useServer: boolean) => {
    const latest = conflict?.latest;
    if (!latest) return;
    if (!useServer) {
      const missing = unresolvedFields(reviews, conflict.choices);
      setMissingChoices(missing);
      if (missing.length > 0) {
        taskFormRef.current?.querySelector<HTMLElement>(`[data-testid="task-conflict-${missing[0]}-mine"]`)?.focus();
        return;
      }
    }
    if (latest.task) {
      const next = useServer ? formOf(latest.task) : resolveForm(latest.task, draft, reviews, conflict.choices);
      setTitle(next.title);
      setParentId(next.parentId);
      setAssigneeId(next.assigneeId);
      setStartDate(next.startDate);
      setEndDate(next.endDate);
      setSortNo(next.sortNo);
      setWeight(next.weight);
      setProgress(next.progress);
      setEditingTask(latest.task);
    } else if (isGoneParent(parentId, latest.wbs)) setParentId('');
    if (useServer) setHasFollowUp(false);
    editSequence.current += 1;
    setTaskBaseVersion(latest.wbs.projectVersion);
    setLatestWbs(latest.wbs);
    setRebasedVersion(latest.wbs.projectVersion);
    setMissingChoices([]);
    setTaskError(null);
    setConflict(null);
    focusSave.current = true;
  };
  // 충돌 안내와 함께 누른 버튼이 사라진다. 저장은 이용자가 직접 누른다.
  useLayoutEffect(() => {
    if (!focusSave.current || conflict) return;
    focusSave.current = false;
    const save = taskFormRef.current?.querySelector<HTMLElement>('button[type="submit"]:enabled');
    save?.focus();
    save?.scrollIntoView?.({ block: 'nearest' });
  }, [conflict]);

  const assigneeName = (userId: string) =>
    [...taskMembers, ...(conflict?.latest?.members ?? [])].find((m) => m.userId === userId && m.displayName.trim())?.displayName;
  const fieldValueText = (field: TaskField, value: string): string => {
    if (field === 'parentId') {
      if (!value) return t('wbs.value.root');
      return conflict?.latest?.wbs.tasks.find((row) => row.id === value)?.title ?? taskById.get(value)?.title ?? t('wbs.value.unknownTask');
    }
    if (field === 'assigneeId') {
      if (!value) return t('wbs.value.unassigned');
      return assigneeName(value) ?? t('wbs.value.unknownMember');
    }
    return value || t('wbs.value.empty');
  };

  const openDelete = (task: Task, fromDialog: boolean) => {
    if (rowAction.saving || refreshingDetail || !isPm || isReadOnly) return;
    if (fromDialog ? form.saving || conflict : awaitingFresh) return;
    setDeleting({ task, version: fromDialog ? taskBaseVersion : snapshotVersion(), fromDialog });
  };
  const closeDelete = () => {
    if (deleting && !deleting.fromDialog) {
      // 확인하는 사이 목록을 다시 읽었으면 원래 버튼이 새로 그려졌을 수 있다.
      returnAction.current = `delete-${deleting.task.id}`;
      restoreFocus.current = 'pending';
    }
    setDeleting(null);
  };
  const confirmDelete = () => {
    if (!deleting || rowAction.saving) return;
    const { task, version, fromDialog } = deleting;
    closeDelete();
    dialogDelete.current = fromDialog ? task.id : null;
    removedDependency.current = null;
    void rowAction.save((ctx) => plmApi.deleteTask(project.id, task.id, version, ctx), {
      onSaved: () => {
        if (fromDialog && editingTaskRef.current?.id === task.id) closeTaskModal();
      },
      onFailed: (failure) => {
        if (!fromDialog || !taskFormRef.current) markUnread(failure, version);
      },
    });
  };
  const hasUnsavedEdits = Boolean(editingTask) &&
    TASK_FIELDS.some((field) => editingTask && !sameFieldValue(field, draft[field], formOf(editingTask)[field]));

  const recheckDependency = async () => {
    if (!depStale || depChecking) return;
    setDepChecking(true);
    setDepNotice('');
    try {
      const latest = await readLatest();
      if (!latest) return;
      const reason = blockedReason(latest, { taskId: null, asPm: true, userId: currentUser?.id });
      if (reason) {
        markRefused(Math.max(latest.project.projectVersion, latest.wbs.projectVersion));
        visit.defer(() => onReloadProject({ afterWbsEdit: true }));
        setDepNotice(t(`wbs.conflict.${reason}`));
        // 확인이 끝났으므로 앞선 확인의 실패만 처음의 거절로 되돌린다.
        const failed = depCheckError.current;
        depCheckError.current = null;
        if (failed !== null) setError((prev) => (prev === failed ? depStale : prev));
        return;
      }
      const isChoice = (id: string) => !id || latest.wbs.tasks.some((row) => row.id === id && row.isLeaf);
      const chosen = depChoice.current;
      const cleared = !isChoice(chosen.predId) || !isChoice(chosen.succId);
      if (!isChoice(chosen.predId)) setPredId('');
      if (!isChoice(chosen.succId)) setSuccId('');
      setLatestWbs(latest.wbs);
      setDepBaseVersion(latest.wbs.projectVersion);
      setDepStale(null);
      setError(null);
      setDepNotice(t('wbs.dependency.recheck', { version: latest.wbs.projectVersion }) + (cleared ? ` ${t('wbs.dependency.cleared')}` : ''));
      // 누른 버튼은 사라진다. 그사이 선택을 고치던 이용자의 초점은 옮기지 않는다.
      const active = document.activeElement;
      if (!(active instanceof HTMLSelectElement && depFormRef.current?.contains(active))) depPredRef.current?.focus();
    } catch (err) {
      setDepNotice('');
      depCheckError.current = err === SNAPSHOT_MISMATCH ? t('wbs.conflict.checkFailed') : toBannerError(err);
      setError(depCheckError.current);
    } finally {
      setDepChecking(false);
    }
  };

  const dependencyNames = (predecessorId: string, successorId: string) => {
    const nameOf = (id: string) => (formWbs?.tasks.find((row) => row.id === id) ?? taskById.get(id))?.title ?? t('wbs.value.unknownTask');
    return { from: nameOf(predecessorId), to: nameOf(successorId) };
  };

  const handleCreateDependency = (e: React.FormEvent) => {
    e.preventDefault();
    if (form.saving || depStale) return;
    setDepNotice('');
    if (!predId || !succId) {
      setError('선행 작업과 후행 작업을 모두 선택하세요.');
      return;
    }
    const change: LateFailure = { message: 'wbs.late.linkFailed', params: dependencyNames(predId, succId) };
    void form.save(
      (ctx) => plmApi.createDependency(project.id, { predecessorId: predId, successorId: succId }, depBaseVersion, ctx),
      {
        onSaved: (_, isSameForm) => {
          if (!isSameForm) return;
          closeDepModal();
          setPredId('');
          setSuccId('');
        },
        onFailed: (failure) => {
          markUnread(failure, depBaseVersion);
          if (!depFormRef.current && windowOpenRef.current) {
            setError(null);
            reportBehindWindow(change, failure);
          }
        },
        onLateFailure: (failure) => {
          if (!taskFormRef.current) markUnread(failure, depBaseVersion);
          reportBehindWindow(change, failure);
        },
      },
    );
  };

  const handleDeleteDependency = (dep: Dependency) => {
    if (rowAction.saving) return;
    dialogDelete.current = null;
    removedDependency.current = { message: 'wbs.late.unlinkFailed', params: dependencyNames(dep.predecessorId, dep.successorId) };
    const version = snapshotVersion();
    return rowAction.save((ctx) => plmApi.deleteDependency(project.id, dep.id, version, ctx), {
      onFailed: (failure) => markUnread(failure, version),
    });
  };
  /** 확인 창이 없으므로 비교하지 못한 목록에서는 새로 읽기만 하고, 새 목록에서 다시 눌러야 지운다. */
  const pressDeleteDependency = (dep: Dependency, clickCount: number) => {
    // 두 번 클릭의 나머지는 새 목록을 보고 누른 것이 아니다. 누르고 있는 Enter는 버튼의 keydown에서 막는다.
    if (actionsBlocked || (dependencyPressRead.current && clickCount > 1)) return;
    dependencyPressRead.current = mustReadFirst();
    if (!dependencyPressRead.current) {
      void handleDeleteDependency(dep);
      return;
    }
    setDependencyRead({ id: dep.id, from: wbs, result: null });
    void readAgain();
  };

  const showsDependencies = visibleRows.length > 0;
  const dependencyReadText = (() => {
    if (!dependencyRead?.result || dependencyRead.result !== wbs || loading || refreshingDetail || error) return '';
    const text = DEPENDENCY_READ_TEXT[locale];
    if (!wbs.dependencies.some((dep) => dep.id === dependencyRead.id)) return `${text.kept} ${text.gone}`;
    return isPm && !isReadOnly && !actionsBlocked && showsDependencies ? `${text.kept} ${text.again}` : text.kept;
  })();

  const rechooseAssignee = rechooseMessage([assigneeId], editingTask?.assigneeId);
  const followUpNotice = hasFollowUp
    ? '앞서 제출한 내용만 저장했습니다. 이후 변경은 저장되지 않았습니다.'
    : '';
  const rebasedNotice = rebasedVersion === null ? '' : t('wbs.conflict.rebased', { version: rebasedVersion });
  const conflictStatus = !conflict ? '' :
    conflict.phase === 'checking' ? t('wbs.conflict.checking') :
    conflict.phase === 'failed' ? t('wbs.conflict.checkFailed') :
    conflict.phase === 'blocked' && conflict.reason ? t(`wbs.conflict.${conflict.reason}`) :
    conflict.phase === 'review' && conflict.latest
      ? t('wbs.conflict.review', { from: taskBaseVersion, to: conflict.latest.wbs.projectVersion }) : '';
  const clearOverdueFilter = () => {
    setShowOverdueOnly(false);
    overdueFilter.current?.focus();
  };
  const filteredOut = showOverdueOnly && Boolean(wbs && wbs.tasks.length > 0) && visibleRows.length === 0;
  if (accessError) return <ErrorBanner error={accessError} />;
  const isMemberOnlyEdit = Boolean(editingTask && !isPm && isMember);

  return (
    <div ref={tabRef} className="space-y-4" data-testid="wbs-tab" {...focusWatch}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-carbon-surface-1 border border-carbon-hairline px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <span className="text-xs text-carbon-ink-muted block">프로젝트 가중 진척률</span>
            <span className="text-lg font-semibold font-mono-num text-carbon-ink" data-testid="wbs-project-progress">
              {formatPercent(wbs?.progress ?? project.progress)}
            </span>
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs text-carbon-ink bg-carbon-canvas border border-carbon-hairline px-2.5 py-1.5 cursor-pointer">
            <input
              ref={overdueFilter}
              type="checkbox"
              checked={showOverdueOnly}
              onBlur={() => { restoreFocus.current = null; }}
              onChange={(e) => {
                restoreFocus.current = null;
                setShowOverdueOnly(e.target.checked);
              }}
            />
            지연 작업만 보기
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="tertiary" size="sm" onClick={() => void loadWbs()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            새로고침
          </Button>
          {isPm && !isReadOnly && (
            <>
              <Button
                variant="secondary"
                size="sm"
                aria-disabled={actionsBlocked}
                className={BLOCKED_STYLE}
                data-testid="open-add-dependency-btn"
                onClick={startDependency}
              >
                <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                FS 의존선 추가
              </Button>
              <Button
                variant="primary"
                size="sm"
                aria-disabled={actionsBlocked}
                className={awaitingFresh ? BLOCKED_STYLE : undefined}
                data-testid="open-add-task-btn"
                onClick={() => startCreateTask(null)}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                작업 추가
              </Button>
            </>
          )}
        </div>
      </div>

      <ErrorBanner
        error={error}
        onDismiss={() => setError(null)}
        onReload={() => {
          setError(null);
          void loadWbs();
          void onReloadProject();
        }}
      />

      {/* 의존선의 실패는 열린 창이 모두 닫힌 뒤에 보인다. */}
      {lateFailures.filter((failure) => !windowOpen || failure.message === 'wbs.late.failed').map((failure) => (
        <div key={failure.key} data-testid="wbs-late-failure" className="space-y-1">
          <p lang={locale} className="text-sm font-semibold text-carbon-ink break-words">{t(failure.message, failure.params)}</p>
          <ErrorBanner
            error={failure.error}
            onDismiss={() => dropLateFailure(failure.key)}
            onReload={() => {
              dropLateFailure(failure.key);
              void loadWbs();
              void onReloadProject();
            }}
          />
        </div>
      ))}

      {awaitingFresh && wbsError !== null && !loading && (
        <div
          lang={locale}
          data-testid="wbs-reload-required"
          className="flex flex-wrap items-center justify-between gap-2 border border-carbon-hairline border-l-4 border-l-carbon-accent bg-carbon-surface-1 px-4 py-2 text-xs text-carbon-ink"
        >
          <span role="status" className="min-w-0">{t('wbs.reload.required')}</span>
          <Button variant="tertiary" size="sm" className="!whitespace-normal" data-testid="wbs-reload-retry" onClick={() => void loadWbs()}>
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            {t('wbs.reload.action')}
          </Button>
        </div>
      )}

      {/* 낭독 영역은 글보다 먼저 두고, 보이는 안내는 누른 버튼 곁에 둔다. 의존선 목록이 없을 때만 여기에 보인다. */}
      {dependencyRead && (
        <p
          role="status"
          lang={locale}
          data-testid="wbs-dependency-read-status"
          className={dependencyReadText && !showsDependencies ? DEPENDENCY_READ_STYLE : 'sr-only'}
        >
          {dependencyReadText}
        </p>
      )}

      {/* 첫 조회가 실패하면 보일 행이 없으므로 닫지 못하게 둔다. 다시 읽는 동안에도 같은 자리에 그려 단추와 초점을 지킨다. */}
      <ErrorBanner
        error={wbs || wbsError === null ? null : toBannerError(wbsError)}
        onRetry={loadWbs}
        retryLabel={t('wbs.reload.action')}
        retryLang={locale}
      />

      {loading ? (
        <LoadingState label="WBS 트리 및 간트 타임라인을 불러오는 중입니다..." />
      ) : filteredOut ? (
        <div lang={locale} data-testid="wbs-filter-empty">
          <EmptyState
            title={t('wbs.filter.emptyTitle')}
            description={t('wbs.filter.emptyHint', { count: wbs?.tasks.length ?? 0 })}
            action={
              <Button variant="tertiary" size="sm" data-testid="wbs-filter-reset" onClick={clearOverdueFilter}>
                {t('wbs.filter.reset')}
              </Button>
            }
          />
        </div>
      ) : !wbs ? (
        <div lang={locale} data-testid="wbs-load-failed">
          <EmptyState title={t('wbs.load.failedTitle')} description={t('wbs.load.failedHint')} />
        </div>
      ) : visibleRows.length === 0 ? (
        <EmptyState
          title="등록된 WBS 작업이 없습니다."
          description={isPm && !isReadOnly ? '상단의 작업 추가 버튼으로 WBS를 편성하세요.' : '표시할 작업이 없습니다.'}
        />
      ) : (
        <>
          {showOverdueOnly && (
            <div
              lang={locale}
              data-testid="wbs-filter-note"
              className="flex flex-wrap items-center justify-between gap-2 border border-carbon-hairline bg-carbon-surface-1 px-4 py-2 text-xs text-carbon-ink"
            >
              <span className="min-w-0">{t('wbs.filter.forcedOpen')}</span>
              <Button variant="tertiary" size="sm" data-testid="wbs-filter-reset" onClick={clearOverdueFilter}>
                {t('wbs.filter.reset')}
              </Button>
            </div>
          )}
          {/* Synchronized Split WBS Tree + Read-Only Gantt Timeline */}
          <div className="border border-carbon-hairline bg-carbon-canvas flex w-full overflow-hidden" data-testid="wbs-gantt-split">
            {/* Left WBS Tree Pane */}
            <div
              className={`${showEditColumn ? 'w-[min(75%,280px)]' : 'w-[180px]'} sm:w-[320px] lg:w-[490px] xl:w-[540px] shrink-0 border-r border-carbon-hairline-strong bg-carbon-canvas overflow-hidden`}
              data-testid="wbs-tree-pane"
            >
              {/* Fixed 44px Header */}
              <div
                className="flex items-center bg-carbon-surface-1 border-b border-carbon-hairline text-xs font-semibold text-carbon-ink-muted px-2"
                style={{ height: `${ROW_HEIGHT}px` }}
              >
                <div className="flex-1 min-w-0 truncate">작업명</div>
                <div className="hidden lg:block w-20 text-center shrink-0">담당자</div>
                <div className="hidden xl:block w-14 text-right shrink-0">가중치</div>
                <div className="w-16 text-right shrink-0 pr-1">진척률</div>
                {showEditColumn && <div className="sm:hidden w-[44px] text-center shrink-0">수정</div>}
                <div className="hidden sm:block w-20 text-right shrink-0">작업</div>
              </div>

              {/* Tree Rows (Strictly 44px each) */}
              <div>
                {visibleRows.map(({ task, depth, hasChildren }) => {
                  const isCollapsed = collapsedIds.has(task.id);
                  const isHighlighted = highlightTaskId === task.id;
                  return (
                    <div
                      key={task.id}
                      data-testid={`wbs-tree-row-${task.id}`}
                      data-row-task-id={task.id}
                      style={{ height: `${ROW_HEIGHT}px` }}
                      className={`flex items-center border-b border-carbon-hairline px-2 text-xs ${
                        isHighlighted
                          ? 'bg-carbon-selected'
                          : !task.isLeaf
                            ? 'bg-carbon-surface-1 font-semibold'
                            : 'bg-carbon-canvas hover:bg-carbon-hover'
                      }`}
                    >
                      <div
                        className="flex-1 min-w-0 flex items-center gap-1 overflow-hidden pl-[min(28px,var(--indent))] sm:pl-[var(--indent)]"
                        style={{ '--indent': `${depth * 14}px` } as React.CSSProperties}
                      >
                        {/* 지연 필터는 접힘과 무관하게 모두 펼친다. 눌러도 바뀌지 않는 접기 버튼은 그리지 않는다. */}
                        {hasChildren && !showOverdueOnly ? (
                          <button
                            type="button"
                            aria-label={isCollapsed ? `${task.title} 펼치기` : `${task.title} 접기`}
                            data-wbs-action={`toggle-${task.id}`}
                            data-testid={`wbs-toggle-${task.id}`}
                            onClick={() => toggleCollapse(task.id)}
                            className="p-0.5 text-carbon-ink hover:bg-carbon-surface-2 shrink-0"
                          >
                            {isCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </button>
                        ) : (
                          <span className="w-4 shrink-0 inline-block" aria-hidden="true" />
                        )}
                        <span className="truncate text-carbon-ink" title={task.title}>
                          {task.title}
                        </span>
                      </div>

                      <div className="hidden lg:block w-20 text-center truncate text-carbon-ink-muted px-1 shrink-0">
                        {memberName(task.assigneeId)}
                      </div>

                      <div className="hidden xl:block w-14 text-right font-mono-num text-carbon-ink-muted shrink-0">
                        {Number(task.weight).toFixed(2)}
                      </div>

                      <div
                        className="w-16 text-right font-mono-num text-carbon-ink pr-1 shrink-0"
                        data-testid={`wbs-progress-${task.id}`}
                      >
                        {formatPercent(task.progress)}
                      </div>

                      <div className={`${showEditColumn ? 'flex' : 'hidden'} sm:flex w-[44px] sm:w-20 items-center justify-end gap-0.5 shrink-0`}>
                        {canOpenEdit(task) && (
                          <button
                            type="button"
                            aria-label={`${task.title} 수정`}
                            data-wbs-action={`edit-${task.id}`}
                            data-testid={`wbs-edit-${task.id}`}
                            onClick={() => startEditTask(task)}
                            className="flex items-center justify-center w-[44px] h-[43px] sm:w-auto sm:h-auto p-1 text-carbon-accent hover:bg-carbon-surface-2 max-sm:focus-visible:outline-offset-[-3px]"
                          >
                            <Edit2 className="w-5 h-5 sm:w-3.5 sm:h-3.5" />
                          </button>
                        )}
                        {isPm && !isReadOnly && (
                          <>
                            <button
                              type="button"
                              aria-label={`${task.title} 하위 작업 추가`}
                              data-wbs-action={`child-${task.id}`}
                              data-testid={`wbs-add-child-${task.id}`}
                              aria-disabled={actionsBlocked}
                              onClick={() => startCreateTask(task.id)}
                              className="hidden sm:block p-1 text-carbon-ink hover:bg-carbon-surface-2"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`${task.title} 삭제`}
                              data-wbs-action={`delete-${task.id}`}
                              data-testid={`wbs-delete-${task.id}`}
                              aria-disabled={actionsBlocked || rowAction.saving}
                              disabled={rowAction.saving}
                              onClick={() => startDelete(task)}
                              className="hidden sm:block p-1 text-carbon-error hover:bg-carbon-surface-2 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Right Read-Only Gantt Timeline (Horizontal Scroll ONLY here!) */}
            <div
              className="flex-1 min-w-0 overflow-x-auto bg-carbon-canvas"
              data-testid="gantt-scroll-container"
              aria-label="읽기 전용 간트 타임라인"
            >
              <div style={{ width: `${gantt.totalWidth}px` }} className="relative">
                {/* Fixed 44px Timeline Header */}
                <div
                  className="relative bg-carbon-surface-1 border-b border-carbon-hairline"
                  style={{ height: `${ROW_HEIGHT}px` }}
                >
                  {gantt.ticks.map((tick) => (
                    <div
                      key={`${tick.label}-${tick.leftPx}`}
                      style={{ left: `${tick.leftPx}px` }}
                      className="absolute top-0 bottom-0 border-l border-carbon-hairline px-1.5 flex items-center text-[11px] font-mono-num text-carbon-ink-muted whitespace-nowrap"
                    >
                      {tick.label}
                    </div>
                  ))}
                </div>

                {/* Gantt Rows (Strictly 44px each, 1:1 with visibleRows) */}
                <div className="relative">
                  {/* Vertical month gridlines */}
                  {gantt.ticks.map((tick) => (
                    <div
                      key={`grid-${tick.label}-${tick.leftPx}`}
                      style={{ left: `${tick.leftPx}px`, height: `${visibleRows.length * ROW_HEIGHT}px` }}
                      className="absolute top-0 border-l border-carbon-hairline-faint pointer-events-none"
                    />
                  ))}

                  {visibleRows.map(({ task }) => {
                    const rect = gantt.barRect(task);
                    const pct = Math.min(100, Math.max(0, task.progress));
                    return (
                      <div
                        key={task.id}
                        data-testid={`gantt-row-${task.id}`}
                        data-row-task-id={task.id}
                        style={{ height: `${ROW_HEIGHT}px` }}
                        className="relative border-b border-carbon-hairline flex items-center"
                      >
                        <div
                          data-testid={`gantt-bar-${task.id}`}
                          title={`${task.title}: ${task.startDate} ~ ${task.endDate} (${formatPercent(task.progress)})`}
                          style={{ left: `${rect.left}px`, width: `${rect.width}px` }}
                          className={`absolute h-5 overflow-hidden ${
                            task.isLeaf
                              ? 'bg-carbon-gantt-track border border-carbon-accent'
                              : 'bg-carbon-gantt-summary border border-carbon-hairline-strong'
                          }`}
                        >
                          <div
                            style={{ width: `${pct}%` }}
                            className={`h-full ${task.isLeaf ? 'bg-carbon-accent' : 'bg-carbon-gantt-summary-fill'}`}
                          />
                        </div>
                        <span
                          style={{ left: `${rect.left + rect.width + 6}px` }}
                          className="absolute text-[11px] font-mono-num text-carbon-ink-muted whitespace-nowrap pointer-events-none"
                        >
                          {formatPercent(task.progress)}
                        </span>
                      </div>
                    );
                  })}

                  {/* FS Dependency Connectors SVG Overlay */}
                  {wbs.dependencies.length > 0 && (
                    <svg
                      width={gantt.totalWidth}
                      height={visibleRows.length * ROW_HEIGHT}
                      className="absolute inset-0 pointer-events-none"
                      aria-hidden="true"
                    >
                      <defs>
                        <marker
                          id="fs-arrow"
                          markerWidth="6"
                          markerHeight="6"
                          refX="5"
                          refY="3"
                          orient="auto"
                        >
                          <path d="M0,0 L6,3 L0,6 Z" className="fill-carbon-gantt-link" />
                        </marker>
                      </defs>
                      {wbs.dependencies.map((dep) => {
                        const predIdx = gantt.rowIndexMap.get(dep.predecessorId);
                        const succIdx = gantt.rowIndexMap.get(dep.successorId);
                        const predTask = taskById.get(dep.predecessorId);
                        const succTask = taskById.get(dep.successorId);
                        if (predIdx === undefined || succIdx === undefined || !predTask || !succTask) return null;
                        const pRect = gantt.barRect(predTask);
                        const sRect = gantt.barRect(succTask);
                        const x1 = pRect.left + pRect.width;
                        const y1 = predIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                        const x2 = sRect.left;
                        const y2 = succIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                        const midX = x1 + 10;
                        const path = `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`;
                        return (
                          <path
                            key={dep.id}
                            d={path}
                            fill="none"
                            className="stroke-carbon-gantt-link"
                            strokeWidth="1.25"
                            markerEnd="url(#fs-arrow)"
                          />
                        );
                      })}
                    </svg>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* FS Dependencies Summary Table */}
          <section className="border border-carbon-hairline bg-carbon-canvas" aria-label="FS 선후행 의존선">
            <div className="px-4 py-2.5 bg-carbon-surface-1 border-b border-carbon-hairline flex items-center justify-between">
              <h3 className="text-xs font-semibold text-carbon-ink">FS 선후행 의존선 ({wbs.dependencies.length})</h3>
              <span className="text-xs text-carbon-ink-muted">선행 종료일 &lt; 후행 시작일 · 선행 100% 완료 후 후행 진척 입력</span>
            </div>
            {dependencyReadText && (
              <p lang={locale} data-testid="wbs-dependency-read-notice" className={`m-4 ${DEPENDENCY_READ_STYLE}`}>
                {dependencyReadText}
              </p>
            )}
            {wbs.dependencies.length === 0 ? (
              <p className="p-4 text-xs text-carbon-ink-muted">등록된 FS 의존선이 없습니다.</p>
            ) : (
              <ul className="divide-y divide-carbon-hairline text-xs">
                {wbs.dependencies.map((dep) => {
                  const pred = taskById.get(dep.predecessorId);
                  const succ = taskById.get(dep.successorId);
                  return (
                    <li
                      key={dep.id}
                      data-testid={`dep-row-${dep.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <StatusBadge tone="neutral" label="FS" />
                        <span className="font-medium text-carbon-ink">{pred?.title ?? dep.predecessorId}</span>
                        <span className="text-carbon-ink-muted">→</span>
                        <span className="font-medium text-carbon-ink">{succ?.title ?? dep.successorId}</span>
                      </div>
                      {isPm && !isReadOnly && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-disabled={actionsBlocked || rowAction.saving}
                          disabled={rowAction.saving}
                          data-wbs-action={`dep-${dep.id}`}
                          data-testid={`wbs-delete-dep-${dep.id}`}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && e.repeat && dependencyPressRead.current) e.preventDefault();
                          }}
                          onClick={(e) => pressDeleteDependency(dep, e.detail)}
                          className={`text-carbon-error ${BLOCKED_STYLE}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          연결 삭제
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}

      {/* Create / Edit Task Modal */}
      <Modal
        open={taskModalOpen}
        title={waiting ? WAITING_TITLE[waiting.kind] : editingTask ? `작업 수정 — ${editingTask.title}` : '새 WBS 작업 추가'}
        subtitle={waiting ? undefined : followUpNotice || (
          isMemberOnlyEdit
            ? '담당자(MEMBER)는 본인이 담당한 리프 작업의 진척률만 수정할 수 있습니다.'
            : editingTask && !editingTask.isLeaf
              ? '상위 그룹 작업의 일정과 진척률은 하위 작업에서 자동 계산되며 직접 수정할 수 없습니다.'
              : '작업 기간은 프로젝트 기간 안에 있어야 하며 가중치는 양수(0.01 이상)입니다.'
        )}
        onClose={dismissTaskModal}
        testId="task-modal"
        maxWidthClass="max-w-xl [&_h2]:line-clamp-2 [&_h2]:break-all"
      >
        {waiting ? <LoadingState label="작업 정보를 확인하고 있습니다..." /> : (
        <form
          ref={taskFormRef}
          onSubmit={handleSaveTask}
          onKeyDown={ignoreHeldEnter}
          onFocusCapture={keepEditing}
          onInputCapture={recordTaskEdit}
          onChangeCapture={recordTaskEdit}
          onPointerDownCapture={keepEditing}
          className="space-y-4"
        >
          {taskError ? (
            <div
              ref={taskErrorNotice}
              role="group"
              lang={conflict ? locale : undefined}
              aria-label={conflict ? t(taskError instanceof ApiError && taskError.status === 403 ? 'wbs.conflict.refusedLabel' : 'wbs.conflict.label') : '작업 저장 오류'}
              tabIndex={-1}
            >
              {conflict && taskError instanceof ApiError ? (
                <WbsConflictPanel
                  error={taskError}
                  conflict={conflict}
                  baseVersion={taskBaseVersion}
                  reviews={reviews}
                  creating={!editingTask}
                  parentGone={Boolean(conflict.latest && isGoneParent(parentId, conflict.latest.wbs))}
                  sameTitle={Boolean(title.trim() && conflict.latest?.wbs.tasks.some((row) => row.title.trim() === title.trim()))}
                  missing={missingChoices}
                  assigneeUnknown={reviews.some(({ field, server }) => field === 'assigneeId' && server !== '' && !assigneeName(server))}
                  valueText={fieldValueText}
                  onCheck={() => void checkLatest()}
                  onChoose={(field: TaskField, choice: FieldChoice) =>
                    setConflict((prev) => prev && { ...prev, choices: { ...prev.choices, [field]: choice } })}
                  onApply={() => continueFrom(false)}
                  onUseServer={() => continueFrom(true)}
                />
              ) : <ErrorBanner error={taskError} onDismiss={dismissTaskError} />}
            </div>
          ) : null}
          {rebasedNotice && (
            <p lang={locale} data-testid="task-rebased-notice" className="text-xs text-carbon-ink border border-carbon-hairline border-l-4 border-l-carbon-accent bg-carbon-surface-1 px-3 py-2">
              {rebasedNotice}
            </p>
          )}
          <ErrorBanner error={rechooseAssignee} />
          {editingTask && (
            <details className="text-sm">
              <summary className="cursor-pointer">작업명 전체 보기</summary>
              <p className="mt-1 break-all">{editingTask.title}</p>
            </details>
          )}
          {/* 좁은 화면의 목록에는 삭제 버튼이 없다. */}
          {editingTask && isPm && !isReadOnly && (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                size="sm"
                lang={locale}
                aria-disabled={form.saving || rowAction.saving || refreshingDetail || conflict !== null}
                data-testid="task-modal-delete-btn"
                onClick={() => openDelete(editingTask, true)}
                className={`min-h-[44px] sm:min-h-0 text-carbon-error ${BLOCKED_STYLE}`}
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                {t(deletingThis ? 'wbs.delete.pending' : 'wbs.delete.open')}
              </Button>
            </div>
          )}

          <div>
            <label htmlFor="task-title-input" className="block text-xs font-semibold text-carbon-ink mb-1">
              작업명 *
            </label>
            <input
              id="task-title-input"
              data-testid="task-title-input"
              type="text"
              required
              disabled={isMemberOnlyEdit}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="carbon-input"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="task-parent-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                상위 작업 (이동)
              </label>
              <select
                id="task-parent-select"
                data-testid="task-parent-select"
                disabled={isMemberOnlyEdit}
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                className="carbon-input"
              >
                <option value="">루트 (최상위)</option>
                {(formWbs?.tasks ?? [])
                  .filter((t) => t.id !== editingTask?.id)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label htmlFor="task-assignee-select" className="block text-xs font-semibold text-carbon-ink mb-1">
                담당자
              </label>
              <select
                id="task-assignee-select"
                data-testid="task-assignee-select"
                disabled={isMemberOnlyEdit}
                value={assigneeId}
                onChange={(e) => setAssigneeId(e.target.value)}
                className="carbon-input"
              >
                <option value="">미배정</option>
                {missingAssignee && !lookup.data && (
                  <option value={missingAssignee}>
                    {memberLabel({ userId: missingAssignee, displayName: unknownName })}
                  </option>
                )}
                {selectable(taskMembers, assigneeId, editingTask?.assigneeId).map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {memberLabel(m)} ({m.role})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="task-start-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                시작일 *
              </label>
              <input
                id="task-start-input"
                data-testid="task-start-input"
                type="date"
                required
                disabled={isMemberOnlyEdit || Boolean(editingTask && !editingTask.isLeaf)}
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="task-end-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                종료일 *
              </label>
              <input
                id="task-end-input"
                data-testid="task-end-input"
                type="date"
                required
                disabled={isMemberOnlyEdit || Boolean(editingTask && !editingTask.isLeaf)}
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="task-sortno-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                정렬 순서 *
              </label>
              <input
                id="task-sortno-input"
                data-testid="task-sortno-input"
                type="number"
                required
                min={0}
                disabled={isMemberOnlyEdit}
                value={sortNo}
                onChange={(e) => setSortNo(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="task-weight-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                가중치 *
              </label>
              <input
                id="task-weight-input"
                data-testid="task-weight-input"
                type="number"
                required
                step="0.01"
                min="0.01"
                disabled={isMemberOnlyEdit}
                value={weight}
                onChange={(e) => setWeight(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <label htmlFor="task-progress-input" className="block text-xs font-semibold text-carbon-ink mb-1">
                진척률 (%) *
              </label>
              <input
                id="task-progress-input"
                data-testid="task-progress-input"
                type="number"
                required
                step="0.01"
                min="0"
                max="100"
                disabled={Boolean(editingTask && !editingTask.isLeaf)}
                value={progress}
                onChange={(e) => setProgress(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={dismissTaskModal}>
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={form.saving || deletingThis || conflict !== null || rechooseAssignee !== null}
              data-testid="save-task-btn"
            >
              {form.saving ? '저장 중...' : editingTask ? '작업 저장' : '작업 생성'}
            </Button>
          </div>
          <span role="status" className="sr-only">
            {(conflictStatus || rebasedNotice) && <span lang={locale}>{conflictStatus || rebasedNotice} </span>}
            {followUpNotice}
          </span>
        </form>
        )}
      </Modal>

      {/* Add FS Dependency Modal */}
      <Modal
        open={depModalOpen}
        title="FS 선후행 의존선 추가"
        subtitle="서로 다른 리프 작업 간에만 연결할 수 있으며 선행 종료일 < 후행 시작일이어야 합니다."
        onClose={closeDepModal}
        testId="dependency-modal"
      >
        <form ref={depFormRef} onSubmit={handleCreateDependency} onKeyDown={ignoreHeldEnter} className="space-y-4">
          {depStale ? <ErrorBanner error={depStale} onReload={() => void recheckDependency()} /> : null}
          {/* 공용 안내의 다시 읽기 버튼은 버전 충돌에만 있다. */}
          {depStale && !depStale.isStaleVersion && (
            <Button
              size="sm"
              lang={locale}
              aria-disabled={depChecking}
              className={BLOCKED_STYLE}
              data-testid="dep-recheck-btn"
              onClick={() => void recheckDependency()}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {t(depChecking ? 'wbs.conflict.checking' : 'wbs.conflict.checkAgain')}
            </Button>
          )}
          {error !== depStale && <ErrorBanner error={error} onDismiss={() => setError(null)} />}
          {(depChecking || depNotice) && (
            <p lang={locale} data-testid="dep-recheck-notice" className="text-xs text-carbon-ink">
              {depChecking ? t('wbs.conflict.checking') : depNotice}
            </p>
          )}

          <div>
            <label htmlFor="dep-pred-select" className="block text-xs font-semibold text-carbon-ink mb-1">
              선행 작업 (Predecessor) *
            </label>
            <select
              ref={depPredRef}
              id="dep-pred-select"
              data-testid="dep-pred-select"
              required
              value={predId}
              onChange={(e) => setPredId(e.target.value)}
              className="carbon-input"
            >
              <option value="">리프 작업 선택...</option>
              {leafTasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} ({t.startDate} ~ {t.endDate})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="dep-succ-select" className="block text-xs font-semibold text-carbon-ink mb-1">
              후행 작업 (Successor) *
            </label>
            <select
              id="dep-succ-select"
              data-testid="dep-succ-select"
              required
              value={succId}
              onChange={(e) => setSuccId(e.target.value)}
              className="carbon-input"
            >
              <option value="">리프 작업 선택...</option>
              {leafTasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} ({t.startDate} ~ {t.endDate})
                </option>
              ))}
            </select>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={closeDepModal}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving || depStale !== null} data-testid="save-dep-btn">
              {form.saving ? '추가 중...' : 'FS 연결 추가'}
            </Button>
          </div>
          <span role="status" lang={locale} className="sr-only">{depChecking ? t('wbs.conflict.checking') : depNotice}</span>
        </form>
      </Modal>

      <WbsDeleteConfirm
        title={deleting?.task.title ?? null}
        inUse={Boolean(deleting && (!deleting.task.isLeaf || wbs?.dependencies.some((d) => d.predecessorId === deleting.task.id || d.successorId === deleting.task.id)))}
        unsaved={Boolean(deleting?.fromDialog && hasUnsavedEdits)}
        onCancel={closeDelete}
        onConfirm={confirmDelete}
      />
    </div>
  );
};
