import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { isAbortError, plmApi, toApiError, type ApiError } from '../../../api/client';
import { formatPercent, PROJECT_STATUS_LABELS, ROLE_LABELS, STAGE_SHORT } from '../../../api/labels';
import type { Project, ProjectMemberInput, ProjectRole, ProjectStatus } from '../../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, StatusBadge, TableScroll } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';
import { useProjectSave } from '../common/useProjectSave';

/**
 * 사용자나 세션이 바뀌면 같은 렌더에서 새로 시작한다. 이전 사용자의 행·역할·검색어·생성 폼·오류가 한 프레임도 남지 않고,
 * 늦은 응답은 사라진 화면에만 도착한다. 데모 사용자 보정은 세대 없이 로그인만 바꾸므로 둘 다 넣는다.
 */
export const ProjectsPage: React.FC = () => {
  const { sessionEpoch, currentLogin } = useSession();
  return <ProjectsView key={`${sessionEpoch}:${currentLogin}`} />;
};

const ProjectsView: React.FC = () => {
  const locale = useCurrentLocale();
  const { currentUser, demoUsers, getRequestContext, refreshProjects } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const [query, setQuery] = useState('');
  const statusFilter = (searchParams.get('status') as ProjectStatus | 'ALL' | null) ?? 'ALL';

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('2027-01-04');
  const [endDate, setEndDate] = useState('2027-09-30');
  const [members, setMembers] = useState<ProjectMemberInput[]>([]);
  const [newMemberUserId, setNewMemberUserId] = useState('');
  const [newMemberRole, setNewMemberRole] = useState<ProjectRole>('MEMBER');
  const [formError, setFormError] = useState<ApiError | string | null>(null);

  const mountedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const resultsRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Restarted when the create form opens or closes and on leaving the page: a late response must not navigate then
  const form = useProjectSave({ setError: setFormError });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      form.startForm();
    };
  }, []);
  const setCreateForm = (open: boolean) => {
    form.startForm();
    setCreateOpen(open);
  };

  const loadProjects = useCallback(async () => {
    // 떠난 화면의 늦은 저장이 지금 사용자의 이름으로 다시 조회하지 않는다.
    if (!mountedRef.current) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => mountedRef.current && loadSeqRef.current === seq;
    setLoading(true);
    setError(null);
    try {
      const res = await plmApi.listProjects(getRequestContext());
      if (!isCurrent()) return;
      setProjects(res.items);
    } catch (err) {
      if (isAbortError(err) || !isCurrent()) return;
      // 다시 읽지 못한 행은 권한이나 상태가 달라졌을 수 있다. 남겨 두지 않는다.
      setProjects([]);
      setError(toApiError(err));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [getRequestContext]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter !== 'ALL' && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q);
    });
  }, [projects, query, statusFilter]);

  const availableUsersForMember = useMemo(() => {
    const picked = new Set(members.map((m) => m.userId));
    return demoUsers.filter((u) => u.id !== currentUser?.id && !picked.has(u.id));
  }, [demoUsers, currentUser, members]);

  const handleAddMemberRow = () => {
    if (!newMemberUserId) return;
    setMembers((prev) => [...prev, { userId: newMemberUserId, role: newMemberRole }]);
    setNewMemberUserId('');
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || !name.trim()) {
      setFormError('프로젝트 코드와 이름을 입력하세요.');
      return;
    }
    if (form.saving) return;
    void form.save(
      async (ctx) => {
        const created = await plmApi.createProject(
          {
            code: code.trim(),
            name: name.trim(),
            startDate,
            endDate,
            members,
          },
          ctx,
        );
        // 옮겨 가기 전에 상단의 프로젝트 목록부터 맞춘다.
        // 그사이 사용자가 바뀌었으면 새 사용자의 목록은 그 세션이 직접 읽는다.
        if (!ctx.signal?.aborted) await refreshProjects();
        return created;
      },
      {
        onSaved: (created, isSameForm) => {
          if (!isSameForm) {
            void loadProjects();
            return;
          }
          setCreateOpen(false);
          setCode('');
          setName('');
          setMembers([]);
          navigate(`/projects/${created.id}`);
        },
      },
    );
  };

  return (
    <div className="space-y-6" data-testid="projects-page">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-carbon-hairline pb-4">
        <div>
          <p className="text-xs text-carbon-ink-muted">PMS</p>
          <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">프로젝트</h1>
        </div>
        <Button
          variant="primary"
          size="md"
          data-testid="open-create-project-btn"
          disabled={error !== null}
          aria-describedby={error ? 'projects-failed-hint' : undefined}
          onClick={() => setCreateForm(true)}
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          새 프로젝트 생성
        </Button>
      </div>

      <ErrorBanner error={error} />

      {/* Search & Status Filter */}
      <div className="flex flex-wrap items-center gap-3 bg-carbon-surface-1 border border-carbon-hairline p-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-carbon-ink-muted absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <label htmlFor="project-search" className="sr-only">
            프로젝트 검색
          </label>
          <input
            ref={searchRef}
            id="project-search"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="코드 또는 프로젝트명 검색..."
            className="w-full bg-carbon-canvas border border-carbon-hairline pl-9 pr-3 py-2 text-sm text-carbon-ink"
          />
        </div>

        <div className="flex items-center gap-1" role="group" aria-label="상태 필터">
          {(['ALL', 'ACTIVE', 'COMPLETED', 'CANCELLED'] as const).map((st) => {
            const active = statusFilter === st;
            const label = st === 'ALL' ? '전체' : PROJECT_STATUS_LABELS[st];
            return (
              <button
                key={st}
                type="button"
                onClick={() => {
                  if (st === 'ALL') {
                    searchParams.delete('status');
                    setSearchParams(searchParams);
                  } else {
                    setSearchParams({ status: st });
                  }
                }}
                className={`px-3 py-2 text-xs border ${
                  active
                    ? 'bg-carbon-secondary text-carbon-on-fill border-carbon-secondary'
                    : 'bg-carbon-canvas text-carbon-ink border-carbon-hairline hover:bg-carbon-hover-strong'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div ref={resultsRef} tabIndex={-1} className="focus:outline-none">
      {loading ? (
        <LoadingState label="프로젝트 목록을 불러오는 중입니다..." />
      ) : error ? (
        <div lang={locale} data-testid="projects-load-failed" className="border border-carbon-hairline bg-carbon-surface-1 px-6 py-8 text-center space-y-2">
          <p className="text-sm font-semibold text-carbon-ink">{translate(locale, 'projects.failedTitle')}</p>
          <p id="projects-failed-hint" className="text-xs text-carbon-ink-muted">{translate(locale, 'projects.failedHint')}</p>
          <div className="pt-2">
            <Button
              variant="primary"
              size="sm"
              data-testid="projects-retry-btn"
              onClick={() => {
                // 누른 버튼은 불러오는 동안 사라진다.
                resultsRef.current?.focus();
                void loadProjects();
              }}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {translate(locale, 'projects.retry')}
            </Button>
          </div>
        </div>
      ) : projects.length === 0 ? (
        <div lang={locale} data-testid="projects-none">
          <EmptyState title={translate(locale, 'projects.noneTitle')} description={translate(locale, 'projects.noneHint')} />
        </div>
      ) : filteredProjects.length === 0 ? (
        <div lang={locale} data-testid="projects-no-match">
          <EmptyState
            title={translate(locale, 'projects.noMatchTitle')}
            description={translate(locale, 'projects.noMatchHint', { count: projects.length })}
            action={
              <Button
                variant="tertiary"
                size="sm"
                data-testid="projects-reset-filters"
                onClick={() => {
                  setQuery('');
                  const next = new URLSearchParams(searchParams);
                  next.delete('status');
                  setSearchParams(next);
                  searchRef.current?.focus();
                }}
              >
                {translate(locale, 'projects.resetFilters')}
              </Button>
            }
          />
        </div>
      ) : (
        <TableScroll label="프로젝트 표" className="border border-carbon-hairline bg-carbon-canvas">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                <th className="py-2.5 px-4 font-semibold">코드</th>
                <th className="py-2.5 px-4 font-semibold">프로젝트명</th>
                <th className="py-2.5 px-4 font-semibold">상태</th>
                <th className="py-2.5 px-4 font-semibold">현재 단계</th>
                <th className="py-2.5 px-4 font-semibold">진척률</th>
                <th className="py-2.5 px-4 font-semibold">기간</th>
                <th className="py-2.5 px-4 font-semibold">내 역할</th>
                <th className="py-2.5 px-4 font-semibold">버전</th>
              </tr>
            </thead>
            <tbody>
              {filteredProjects.map((p) => (
                <tr key={p.id} className="border-b border-carbon-hairline hover:bg-carbon-hover">
                  <td className="py-3 px-4 font-mono-num font-medium whitespace-nowrap">
                    <Link to={`/projects/${p.id}`} className="text-carbon-accent hover:underline">
                      {p.code}
                    </Link>
                  </td>
                  <td className="cell-name py-3 px-4 font-medium">
                    <Link to={`/projects/${p.id}`} className="text-carbon-ink hover:text-carbon-accent">
                      {p.name}
                    </Link>
                  </td>
                  <td className="py-3 px-4">
                    <StatusBadge
                      tone={p.status === 'ACTIVE' ? 'info' : p.status === 'COMPLETED' ? 'success' : 'error'}
                      label={PROJECT_STATUS_LABELS[p.status]}
                    />
                  </td>
                  <td className="py-3 px-4">
                    {p.currentStage ? (
                      <StatusBadge tone="neutral" label={`${STAGE_SHORT[p.currentStage]} (${p.currentStage})`} />
                    ) : (
                      <span className="text-xs text-carbon-ink-muted">—</span>
                    )}
                  </td>
                  <td className="py-3 px-4 font-mono-num">{formatPercent(p.progress)}</td>
                  <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted whitespace-nowrap">
                    {p.startDate} ~ {p.endDate}
                  </td>
                  <td className="py-3 px-4">
                    <StatusBadge
                      tone={p.myRole === 'PM' ? 'info' : 'neutral'}
                      label={p.myRole ? ROLE_LABELS[p.myRole] : 'ADMIN'}
                    />
                  </td>
                  <td className="py-3 px-4 font-mono-num text-xs text-carbon-ink-muted">v{p.projectVersion}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      </div>

      {/* Create Project Modal */}
      <Modal
        open={createOpen}
        title="새 프로젝트 생성"
        subtitle="생성자가 자동으로 소유 PM이 되며 PLAN·DESIGN·VERIFY·LAUNCH 게이트가 함께 초기화됩니다."
        onClose={() => setCreateForm(false)}
        testId="create-project-modal"
      >
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          <ErrorBanner error={formError} onDismiss={() => setFormError(null)} />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="create-project-code" className="block text-xs font-semibold text-carbon-ink mb-1">
                프로젝트 코드 * (영숫자·하이픈 2~32자)
              </label>
              <input
                id="create-project-code"
                data-testid="create-project-code"
                type="text"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="예: NPD-101"
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="create-project-name" className="block text-xs font-semibold text-carbon-ink mb-1">
                프로젝트명 *
              </label>
              <input
                id="create-project-name"
                data-testid="create-project-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="예: 차세대 전동 감속기"
                className="carbon-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="create-project-start" className="block text-xs font-semibold text-carbon-ink mb-1">
                시작일 *
              </label>
              <input
                id="create-project-start"
                data-testid="create-project-start"
                type="date"
                required
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
            <div>
              <label htmlFor="create-project-end" className="block text-xs font-semibold text-carbon-ink mb-1">
                종료일 *
              </label>
              <input
                id="create-project-end"
                data-testid="create-project-end"
                type="date"
                required
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="carbon-input font-mono-num"
              />
            </div>
          </div>

          <div className="border-t border-carbon-hairline pt-4 space-y-2.5">
            <p className="text-xs font-semibold text-carbon-ink">초기 멤버 지정 (선택)</p>
            <div className="flex flex-wrap gap-2">
              <select
                aria-label="추가할 사용자"
                data-testid="create-member-user"
                value={newMemberUserId}
                onChange={(e) => setNewMemberUserId(e.target.value)}
                className="carbon-input flex-1 min-w-[160px]"
              >
                <option value="">사용자 선택...</option>
                {availableUsersForMember.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName} ({u.login})
                  </option>
                ))}
              </select>
              <select
                aria-label="역할 선택"
                data-testid="create-member-role"
                value={newMemberRole}
                onChange={(e) => setNewMemberRole(e.target.value as ProjectRole)}
                className="carbon-input w-32"
              >
                <option value="MEMBER">담당자 (MEMBER)</option>
                <option value="APPROVER">결재자 (APPROVER)</option>
                <option value="VIEWER">조회자 (VIEWER)</option>
                <option value="PM">PM</option>
              </select>
              <Button
                variant="secondary"
                size="sm"
                data-testid="add-member-row-btn"
                disabled={!newMemberUserId}
                onClick={handleAddMemberRow}
              >
                추가
              </Button>
            </div>

            {members.length > 0 && (
              <ul className="border border-carbon-hairline divide-y divide-carbon-hairline text-xs">
                {members.map((m) => {
                  const user = demoUsers.find((u) => u.id === m.userId);
                  return (
                    <li key={m.userId} className="flex items-center justify-between px-3 py-2 bg-carbon-surface-1">
                      <span>
                        {user ? `${user.displayName} (${user.login})` : m.userId} —{' '}
                        <strong>{ROLE_LABELS[m.role]}</strong>
                      </span>
                      <button
                        type="button"
                        aria-label="멤버 제거"
                        onClick={() => setMembers((prev) => prev.filter((item) => item.userId !== m.userId))}
                        className="text-carbon-error hover:underline inline-flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> 제거
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
            <Button variant="tertiary" onClick={() => setCreateForm(false)}>
              취소
            </Button>
            <Button type="submit" variant="primary" disabled={form.saving} data-testid="submit-create-project-btn">
              {form.saving ? '생성 중...' : '프로젝트 생성'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
