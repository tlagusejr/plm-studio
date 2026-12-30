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
import { plmApi, type ApiError, type RequestContext } from '../../../api/client';
import { getBusinessTodayIso } from '../../../api/dateUtils';
import { formatPercent } from '../../../api/labels';
import type { Dependency, Member, Project, Task, Wbs } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge } from '../../../components/CarbonUI';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { useHorizontalScroll } from '../common/useHorizontalScroll';
import { useSession } from '../../../context/SessionContext';
import { useMemberChoices, useScopedQuery } from '../../../hooks';
import { useProjectWriteSyncScope } from '../common/projectWriteSync';
import { useProjectQuery } from '../common/useProjectQuery';
import { useProjectSave } from '../common/useProjectSave';
import { useVanishedFocus, useWbsVisit } from './useWbsVisit';

const ROW_HEIGHT = 44;
// 조회 중에는 disabled 대신 aria-disabled로 막아 초점을 지킨다. 모양은 공용 버튼의 disabled와 같다.
const BLOCKED_STYLE =
  'aria-disabled:bg-[#e0e0e0] aria-disabled:text-[#525252] aria-disabled:border-[#c6c6c6] aria-disabled:cursor-not-allowed';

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
  const { currentUser, sessionEpoch } = useSession();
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

  // Dependency Modal
  const [depModalOpen, setDepModalOpen] = useState(false);
  const [depBaseVersion, setDepBaseVersion] = useState<number>(project.projectVersion);
  const [predId, setPredId] = useState('');
  const [succId, setSuccId] = useState('');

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
  }, [sessionEpoch]);

  // 상세·멤버·게이트 조회가 실패하면 상위 페이지가 WBS 전체를 제거한다.
  // 쓰기마다 WBS는 즉시 읽되, 현재 창을 닫을 때까지 상세 동기화만 합쳐 둔다.
  const scope = useProjectWriteSyncScope();
  const localVisit = useWbsVisit(sessionEpoch);
  const visit = projectVisit ?? localVisit;
  const [waitingTaskId, setWaitingTaskId] = useState<string | null>(null);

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
      setError(failure);
      if (typeof failure !== 'string' && [401, 403, 404].includes(failure.status)) {
        // 창이 열려 있거나 방금 닫혔거나 사라진 행의 초점을 옮기던 중이면, 지금 본문에 있어도 이용자가 고른 위치가 아니다.
        visit.focusLost = taskModalOpen || depModalOpen || wasTaskOpen.current ||
          (visit.afterEdit !== null && (document.activeElement !== document.body || restoreFocus.current !== null));
        setAccessError(failure);
        closeTaskModal();
        setDepModalOpen(false);
      }
    },
  });

  useLayoutEffect(() => {
    visit.reloadWbs = loadWbs;
    // 상세 대기 중에는 아직 입력을 받지 않았으므로 새 조회를 막지 않는다.
    visit.editing = (taskModalOpen && !waitingTaskId) || depModalOpen;
    if (!visit.editing) void visit.flush();
    return () => {
      visit.reloadWbs = null;
      visit.editing = false;
    };
  }, [visit, loadWbs, taskModalOpen, waitingTaskId, depModalOpen]);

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
  // 작업 창과 의존선 창은 함께 열리지 않으므로 하나를 같이 쓴다.
  const form = useProjectSave({
    reload: () => reloadAfterSave(true),
    setError: (next) => {
      // 앞선 저장의 재조회와 현재 작업의 오류를 분리한다.
      // 새 폼을 열지 않고 닫은 뒤 도착한 실패는 기존대로 탭에서 알린다.
      if (taskFormRef.current) setTaskError(next);
      else setError(next);
    },
  });
  const rowAction = useProjectSave({ setError, reload: () => reloadAfterSave(false) });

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
    setWaitingTaskId(null);
    setTaskModalOpen(false);
    setHasFollowUp(false);
    setTaskError(null);
    submittedInput.current = null;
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
    if (loading) {
      // 행이 없는 동안에는 필터에서 Tab으로 계속 이동할 수 있다.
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

  const snapshotVersion = () => wbs?.projectVersion ?? project.projectVersion;

  // WBS가 상세의 멤버 목록보다 최신일 수 있다. 이름만 보충하고 초안과 저장 버전은 그대로 둔다.
  const missingAssignee = taskModalOpen && !waitingTaskId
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

  const leafTasks = useMemo(() => (wbs?.tasks ?? []).filter((t) => t.isLeaf), [wbs]);

  const locale = useCurrentLocale();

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
  const timeline = useHorizontalScroll('gantt', gantt);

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
    form.startForm();
    setTaskModalOpen(true);
  };

  const openEditTask = (task: Task) => {
    returnAction.current = `edit-${task.id}`;
    if (refreshingDetail) {
      setWaitingTaskId(task.id);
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
    form.startForm();
    setTaskModalOpen(true);
  };

  const canMemberEditProgress = (task: Task): boolean =>
    !isReadOnly && isMember && !isPm && task.isLeaf && task.assigneeId === currentUser?.id;
  const canEditTask = (task: Task) => (!isReadOnly && isPm) || canMemberEditProgress(task);
  const showEditColumn = visibleRows.some(({ task }) => canEditTask(task));

  useLayoutEffect(() => {
    if (depModalOpen && (!isPm || isReadOnly)) setDepModalOpen(false);
    if (!taskModalOpen) return;
    if (!waitingTaskId) {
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
    const task = !wbsError && wbs?.tasks.find(row => row.id === waitingTaskId);
    setWaitingTaskId(null);
    if (task && canEditTask(task)) openEditTask(task);
    else closeTaskModal();
  });

  const sendTask = (ctx: RequestContext) => {
    if (!editingTask) {
      return plmApi.createTask(
        project.id,
        {
          title: title.trim(),
          parentId: parentId || null,
          sortNo: Number(sortNo) || 0,
          assigneeId: assigneeId || null,
          startDate,
          endDate,
          weight: Number(weight) || 1,
          progress: Number(progress) || 0,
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
      sortNo: Number(sortNo) || 0,
      ...(keepsInactive(assigneeId, editingTask.assigneeId) ? {} : { assigneeId: assigneeId || null }),
      weight: Number(weight) || 1,
    };
    if (editingTask.isLeaf) {
      patch.startDate = startDate;
      patch.endDate = endDate;
      patch.progress = Number(progress);
    }
    return plmApi.updateTask(project.id, editingTask.id, patch, taskBaseVersion, ctx);
  };

  const handleSaveTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (form.saving) return;
    const active = document.activeElement;
    submittedInput.current = active instanceof HTMLInputElement && active.form === e.currentTarget ? active : null;
    const submittedForm = e.currentTarget;
    const submittedSequence = editSequence.current;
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
      onFailed: recheckAfter,
    });
  };

  const handleDeleteTask = (task: Task) => {
    if (rowAction.saving) return;
    return rowAction.save((ctx) => plmApi.deleteTask(project.id, task.id, snapshotVersion(), ctx));
  };

  const handleCreateDependency = (e: React.FormEvent) => {
    e.preventDefault();
    if (!predId || !succId) {
      setError('선행 작업과 후행 작업을 모두 선택하세요.');
      return;
    }
    void form.save(
      (ctx) => plmApi.createDependency(project.id, { predecessorId: predId, successorId: succId }, depBaseVersion, ctx),
      {
        onSaved: (_, isSameForm) => {
          if (!isSameForm) return;
          setDepModalOpen(false);
          setPredId('');
          setSuccId('');
        },
      },
    );
  };

  const handleDeleteDependency = (dep: Dependency) => {
    if (rowAction.saving) return;
    return rowAction.save((ctx) => plmApi.deleteDependency(project.id, dep.id, snapshotVersion(), ctx));
  };

  const rechooseAssignee = rechooseMessage([assigneeId], editingTask?.assigneeId);
  const followUpNotice = hasFollowUp
    ? '앞서 제출한 내용만 저장했습니다. 이후 변경은 저장되지 않았습니다.'
    : '';
  if (accessError) return <ErrorBanner error={accessError} />;
  const isMemberOnlyEdit = Boolean(editingTask && !isPm && isMember);

  return (
    <div ref={tabRef} className="space-y-4" data-testid="wbs-tab" {...focusWatch}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#f4f4f4] border border-[#e0e0e0] px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <span className="text-xs text-[#525252] block">프로젝트 가중 진척률</span>
            <span className="text-lg font-semibold font-mono-num text-[#161616]" data-testid="wbs-project-progress">
              {formatPercent(wbs?.progress ?? project.progress)}
            </span>
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs text-[#161616] bg-white border border-[#e0e0e0] px-2.5 py-1.5 cursor-pointer">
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
                aria-disabled={refreshingDetail}
                className={BLOCKED_STYLE}
                data-testid="open-add-dependency-btn"
                onClick={() => {
                  if (refreshingDetail) return;
                  setDepBaseVersion(snapshotVersion());
                  form.startForm();
                  setDepModalOpen(true);
                }}
              >
                <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                FS 의존선 추가
              </Button>
              <Button
                variant="primary"
                size="sm"
                aria-disabled={refreshingDetail}
                data-testid="open-add-task-btn"
                onClick={() => !refreshingDetail && openCreateTask(null)}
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

      {loading ? (
        <LoadingState label="WBS 트리 및 간트 타임라인을 불러오는 중입니다..." />
      ) : !wbs || visibleRows.length === 0 ? (
        <EmptyState
          title="등록된 WBS 작업이 없습니다."
          description={isPm && !isReadOnly ? '상단의 작업 추가 버튼으로 WBS를 편성하세요.' : '표시할 작업이 없습니다.'}
        />
      ) : (
        <>
          {timeline.hint && (
            <p id="gantt-scroll-hint" lang={locale} data-testid="gantt-scroll-hint" className="text-right text-xs text-[#525252]">
              {timeline.hint}
            </p>
          )}
          {/* Synchronized Split WBS Tree + Read-Only Gantt Timeline */}
          <div className="border border-[#e0e0e0] bg-white flex w-full overflow-hidden" data-testid="wbs-gantt-split">
            {/* Left WBS Tree Pane */}
            <div
              className={`${showEditColumn ? 'w-[min(75%,280px)]' : 'w-[180px]'} sm:w-[320px] lg:w-[490px] xl:w-[540px] shrink-0 border-r border-[#161616] bg-white overflow-hidden`}
              data-testid="wbs-tree-pane"
            >
              {/* Fixed 44px Header */}
              <div
                className="flex items-center bg-[#f4f4f4] border-b border-[#e0e0e0] text-xs font-semibold text-[#525252] px-2"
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
                      className={`flex items-center border-b border-[#e0e0e0] px-2 text-xs ${
                        isHighlighted
                          ? 'bg-[#edf5ff]'
                          : !task.isLeaf
                            ? 'bg-[#f4f4f4] font-semibold'
                            : 'bg-white hover:bg-[#f4f4f4]'
                      }`}
                    >
                      <div
                        className="flex-1 min-w-0 flex items-center gap-1 overflow-hidden pl-[min(28px,var(--indent))] sm:pl-[var(--indent)]"
                        style={{ '--indent': `${depth * 14}px` } as React.CSSProperties}
                      >
                        {hasChildren ? (
                          <button
                            type="button"
                            aria-label={isCollapsed ? `${task.title} 펼치기` : `${task.title} 접기`}
                            data-wbs-action={`toggle-${task.id}`}
                            data-testid={`wbs-toggle-${task.id}`}
                            onClick={() => toggleCollapse(task.id)}
                            className="p-0.5 text-[#161616] hover:bg-[#e0e0e0] shrink-0"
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
                        <span className="truncate text-[#161616]" title={task.title}>
                          {task.title}
                        </span>
                      </div>

                      <div className="hidden lg:block w-20 text-center truncate text-[#525252] px-1 shrink-0">
                        {memberName(task.assigneeId)}
                      </div>

                      <div className="hidden xl:block w-14 text-right font-mono-num text-[#525252] shrink-0">
                        {Number(task.weight).toFixed(2)}
                      </div>

                      <div
                        className="w-16 text-right font-mono-num text-[#161616] pr-1 shrink-0"
                        data-testid={`wbs-progress-${task.id}`}
                      >
                        {formatPercent(task.progress)}
                      </div>

                      <div className={`${showEditColumn ? 'flex' : 'hidden'} sm:flex w-[44px] sm:w-20 items-center justify-end gap-0.5 shrink-0`}>
                        {canEditTask(task) && (
                          <button
                            type="button"
                            aria-label={`${task.title} 수정`}
                            data-wbs-action={`edit-${task.id}`}
                            data-testid={`wbs-edit-${task.id}`}
                            onClick={() => openEditTask(task)}
                            className="flex items-center justify-center w-[44px] h-[43px] sm:w-auto sm:h-auto p-1 text-[#0f62fe] hover:bg-[#e0e0e0] max-sm:focus-visible:outline-offset-[-3px]"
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
                              aria-disabled={refreshingDetail}
                              onClick={() => !refreshingDetail && openCreateTask(task.id)}
                              className="hidden sm:block p-1 text-[#161616] hover:bg-[#e0e0e0]"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`${task.title} 삭제`}
                              data-wbs-action={`delete-${task.id}`}
                              data-testid={`wbs-delete-${task.id}`}
                              aria-disabled={refreshingDetail || rowAction.saving}
                              disabled={rowAction.saving}
                              onClick={() => !refreshingDetail && void handleDeleteTask(task)}
                              className="hidden sm:block p-1 text-[#da1e28] hover:bg-[#e0e0e0] disabled:opacity-50 disabled:cursor-not-allowed"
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
              ref={timeline.ref}
              lang={locale}
              role="region"
              tabIndex={timeline.hint ? 0 : undefined}
              onKeyDown={timeline.hint ? timeline.onKeyDown : undefined}
              onScroll={timeline.onScroll}
              aria-describedby={timeline.hint ? 'gantt-scroll-hint' : undefined}
              className="flex-1 min-w-0 overflow-x-auto overscroll-x-contain bg-white focus-visible:outline-offset-[-3px]"
              data-testid="gantt-scroll-container"
              aria-label={translate(locale, 'projectScroll.timeline')}
            >
              <div style={{ width: `${gantt.totalWidth}px` }} className="relative">
                {/* Fixed 44px Timeline Header */}
                <div
                  className="relative bg-[#f4f4f4] border-b border-[#e0e0e0]"
                  style={{ height: `${ROW_HEIGHT}px` }}
                >
                  {gantt.ticks.map((tick) => (
                    <div
                      data-gantt-label=""
                      key={`${tick.label}-${tick.leftPx}`}
                      style={{ left: `${tick.leftPx}px` }}
                      className="absolute top-0 bottom-0 border-l border-[#e0e0e0] px-1.5 flex items-center text-[11px] font-mono-num text-[#525252] whitespace-nowrap"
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
                      className="absolute top-0 border-l border-[#f4f4f4] pointer-events-none"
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
                        className="relative border-b border-[#e0e0e0] flex items-center"
                      >
                        <div
                          data-testid={`gantt-bar-${task.id}`}
                          title={`${task.title}: ${task.startDate} ~ ${task.endDate} (${formatPercent(task.progress)})`}
                          style={{ left: `${rect.left}px`, width: `${rect.width}px` }}
                          className={`absolute h-5 overflow-hidden ${
                            task.isLeaf
                              ? 'bg-[#e0e0e0] border border-[#0f62fe]'
                              : 'bg-[#d0e2ff] border border-[#161616]'
                          }`}
                        >
                          <div
                            style={{ width: `${pct}%` }}
                            className={`h-full ${task.isLeaf ? 'bg-[#0f62fe]' : 'bg-[#161616]'}`}
                          />
                        </div>
                        <span
                          data-gantt-label=""
                          style={{ left: `${rect.left + rect.width + 6}px` }}
                          className="absolute text-[11px] font-mono-num text-[#525252] whitespace-nowrap pointer-events-none"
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
                          <path d="M0,0 L6,3 L0,6 Z" fill="#161616" />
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
                            stroke="#161616"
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
          <section className="border border-[#e0e0e0] bg-white" aria-label="FS 선후행 의존선">
            <div className="px-4 py-2.5 bg-[#f4f4f4] border-b border-[#e0e0e0] flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#161616]">FS 선후행 의존선 ({wbs.dependencies.length})</h3>
              <span className="text-xs text-[#525252]">선행 종료일 &lt; 후행 시작일 · 선행 100% 완료 후 후행 진척 입력</span>
            </div>
            {wbs.dependencies.length === 0 ? (
              <p className="p-4 text-xs text-[#525252]">등록된 FS 의존선이 없습니다.</p>
            ) : (
              <ul className="divide-y divide-[#e0e0e0] text-xs">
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
                        <span className="font-medium text-[#161616]">{pred?.title ?? dep.predecessorId}</span>
                        <span className="text-[#525252]">→</span>
                        <span className="font-medium text-[#161616]">{succ?.title ?? dep.successorId}</span>
                      </div>
                      {isPm && !isReadOnly && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-disabled={refreshingDetail || rowAction.saving}
                          disabled={rowAction.saving}
                          data-wbs-action={`dep-${dep.id}`}
                          data-testid={`wbs-delete-dep-${dep.id}`}
                          onClick={() => !refreshingDetail && void handleDeleteDependency(dep)}
                          className={`text-[#da1e28] ${BLOCKED_STYLE}`}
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
        title={waitingTaskId ? '작업 수정' : editingTask ? `작업 수정 — ${editingTask.title}` : '새 WBS 작업 추가'}
        subtitle={waitingTaskId ? undefined : followUpNotice || (
          isMemberOnlyEdit
            ? '담당자(MEMBER)는 본인이 담당한 리프 작업의 진척률만 수정할 수 있습니다.'
            : editingTask && !editingTask.isLeaf
              ? '상위 그룹 작업의 일정과 진척률은 하위 작업에서 자동 계산되며 직접 수정할 수 없습니다.'
              : '작업 기간은 프로젝트 기간 안에 있어야 하며 가중치는 양수(0.01 이상)입니다.'
        )}
        onClose={closeTaskModal}
        testId="task-modal"
        maxWidthClass="max-w-xl [&_h2]:line-clamp-2 [&_h2]:break-all"
      >
        {waitingTaskId ? <LoadingState label="작업 정보를 확인하고 있습니다..." /> : (
        <form
          ref={taskFormRef}
          onSubmit={handleSaveTask}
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
              aria-label={typeof taskError === 'object' && taskError.status === 409 ? '작업 저장 충돌' : '작업 저장 오류'}
              tabIndex={-1}
            >
              <ErrorBanner error={taskError} onDismiss={dismissTaskError} />
            </div>
          ) : null}
          <ErrorBanner error={rechooseAssignee} />
          {editingTask && (
            <details className="text-sm">
              <summary className="cursor-pointer">작업명 전체 보기</summary>
              <p className="mt-1 break-all">{editingTask.title}</p>
            </details>
          )}

          <div>
            <label htmlFor="task-title-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="task-parent-select" className="block text-xs font-semibold text-[#161616] mb-1">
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
                {(wbs?.tasks ?? [])
                  .filter((t) => t.id !== editingTask?.id)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label htmlFor="task-assignee-select" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="task-start-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="task-end-input" className="block text-xs font-semibold text-[#161616] mb-1">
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
              <label htmlFor="task-sortno-input" className="block text-xs font-semibold text-[#161616] mb-1">
                정렬 순서
              </label>
              <input
                id="task-sortno-input"
                data-testid="task-sortno-input"
                type="number"
                min={0}
                disabled={isMemberOnlyEdit}
                value={sortNo}
                onChange={(e) => setSortNo(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="task-weight-input" className="block text-xs font-semibold text-[#161616] mb-1">
                가중치
              </label>
              <input
                id="task-weight-input"
                data-testid="task-weight-input"
                type="number"
                step="0.01"
                min="0.01"
                disabled={isMemberOnlyEdit}
                value={weight}
                onChange={(e) => setWeight(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <label htmlFor="task-progress-input" className="block text-xs font-semibold text-[#161616] mb-1">
                진척률 (%)
              </label>
              <input
                id="task-progress-input"
                data-testid="task-progress-input"
                type="number"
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

          <div className="flex justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
            <Button variant="tertiary" onClick={closeTaskModal}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving || rechooseAssignee !== null} data-testid="save-task-btn">
              {form.saving ? '저장 중...' : editingTask ? '작업 저장' : '작업 생성'}
            </Button>
          </div>
          <span role="status" className="sr-only">{followUpNotice}</span>
        </form>
        )}
      </Modal>

      {/* Add FS Dependency Modal */}
      <Modal
        open={depModalOpen}
        title="FS 선후행 의존선 추가"
        subtitle="서로 다른 리프 작업 간에만 연결할 수 있으며 선행 종료일 < 후행 시작일이어야 합니다."
        onClose={() => setDepModalOpen(false)}
        testId="dependency-modal"
      >
        <form onSubmit={handleCreateDependency} className="space-y-4">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />

          <div>
            <label htmlFor="dep-pred-select" className="block text-xs font-semibold text-[#161616] mb-1">
              선행 작업 (Predecessor) *
            </label>
            <select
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
            <label htmlFor="dep-succ-select" className="block text-xs font-semibold text-[#161616] mb-1">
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

          <div className="flex justify-end gap-2 pt-2 border-t border-[#e0e0e0]">
            <Button variant="tertiary" onClick={() => setDepModalOpen(false)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving} data-testid="save-dep-btn">
              {form.saving ? '추가 중...' : 'FS 연결 추가'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
