import React, { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  Box,
  CheckSquare,
  ClipboardList,
  Database,
  FileText,
  FolderKanban,
  GitBranch,
  History,
  Home,
  Layers,
  Menu,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { STAGE_LABELS } from '../api/labels';
import { StatusBadge } from '../components/CarbonUI';
import { useSession } from '../context/SessionContext';
import { useUnsavedChanges } from '../context/UnsavedChangesContext';

const PDM_NAV = [
  { to: '/pdm/parts', label: '품목', icon: Box },
  { to: '/pdm/bom', label: 'BOM', icon: Layers },
  { to: '/pdm/documents', label: '문서', icon: FileText },
  { to: '/pdm/ecr', label: 'ECR', icon: ClipboardList },
  { to: '/pdm/eco', label: 'ECO', icon: GitBranch },
  { to: '/pdm/ecn', label: 'ECN', icon: CheckSquare },
];

const ADMIN_NAV = [
  { to: '/admin/users', label: '사용자', icon: Users },
  { to: '/admin/audit', label: '변경 기록', icon: History },
  { to: '/admin/monitoring', label: '운영·모니터링', icon: Activity },
  { to: '/admin/cache', label: '캐시 관리', icon: Database },
];

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    demoUsers,
    demoAvailable,
    demoLoading,
    currentLogin,
    currentUser,
    projects,
    switchUser,
  } = useSession();
  const { confirmLeave } = useUnsavedChanges();

  const location = useLocation();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Close mobile drawer on route change or user switch
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname, currentLogin]);

  const activeProjectId = useMemo(() => {
    const match = location.pathname.match(/^\/projects\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }, [location.pathname]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const handleProjectSelect = (nextProjectId: string) => {
    if (!nextProjectId) {
      navigate('/projects');
      return;
    }
    const currentParams = new URLSearchParams(location.search);
    const tab = currentParams.get('tab');
    navigate(tab ? `/projects/${nextProjectId}?tab=${encodeURIComponent(tab)}` : `/projects/${nextProjectId}`);
  };

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center justify-between gap-2 px-4 py-2.5 text-sm border-l-[3px] transition-colors ${
      isActive
        ? 'bg-[#e0e0e0] text-[#161616] font-semibold border-l-[#0f62fe]'
        : 'text-[#525252] border-l-transparent hover:bg-[#e8e8e8] hover:text-[#161616]'
    }`;

  const sidebarContent = (
    <nav aria-label="주 메뉴" className="flex flex-col h-full bg-[#f4f4f4] border-r border-[#e0e0e0]">
      <div className="px-4 py-3 border-b border-[#e0e0e0] lg:hidden flex items-center justify-between bg-white">
        <span className="font-semibold text-sm text-[#161616]">PLM Studio 탐색</span>
        <button
          type="button"
          aria-label="메뉴 닫기"
          onClick={() => setMobileMenuOpen(false)}
          className="p-1.5 text-[#161616] hover:bg-[#f4f4f4]"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto py-3 space-y-5">
        <div>
          <p className="px-4 pb-1.5 text-xs font-semibold text-[#525252]">PLM 홈</p>
          <NavLink to="/dashboard" className={navLinkClass}>
            <span className="flex items-center gap-2.5">
              <Home className="w-4 h-4 shrink-0" aria-hidden="true" />
              대시보드
            </span>
          </NavLink>
        </div>

        <div>
          <p className="px-4 pb-1.5 text-xs font-semibold text-[#525252]">PMS (프로젝트 관리)</p>
          <div className="space-y-0.5">
            <NavLink to="/projects" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <FolderKanban className="w-4 h-4 shrink-0" aria-hidden="true" />
                프로젝트
              </span>
            </NavLink>
            <NavLink to="/approvals" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <CheckSquare className="w-4 h-4 shrink-0" aria-hidden="true" />
                결재함
              </span>
            </NavLink>
            <NavLink to="/tickets" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                이슈 / 리스크
              </span>
            </NavLink>
          </div>
        </div>

        <div className="border-t border-[#e0e0e0] pt-4">
          <div className="px-4 pb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-[#525252]">PDM</p>
            <span className="text-[11px] bg-white border border-[#c6c6c6] text-[#525252] px-1.5 py-0.5">
              제품 데이터
            </span>
          </div>
          <div className="space-y-0.5">
            {PDM_NAV.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink key={item.to} to={item.to} className={navLinkClass}>
                  <span className="flex items-center gap-2.5">
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    {item.label}
                  </span>
                </NavLink>
              );
            })}
          </div>
        </div>

        {currentUser?.systemRole === 'ADMIN' && (
          <div className="border-t border-[#e0e0e0] pt-4" data-testid="admin-nav">
            <p className="px-4 pb-2 text-xs font-semibold text-[#525252]">관리자</p>
            <div className="space-y-0.5">
              {ADMIN_NAV.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink key={item.to} to={item.to} className={navLinkClass}>
                    <span className="flex items-center gap-2.5">
                      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      {item.label}
                    </span>
                  </NavLink>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-[#e0e0e0] bg-[#161616] text-white px-4 py-3 text-xs">
        <p className="font-semibold">PLM Studio v1.2</p>
        <p className="text-[#c6c6c6] mt-0.5">IBM Carbon Design System</p>
      </div>
    </nav>
  );

  return (
    <div className="min-h-screen flex flex-col bg-white text-[#161616]">
      {/* Top Navigation Bar (48px Carbon Header) */}
      <header className="sticky top-0 z-30 h-12 bg-white border-b border-[#e0e0e0] flex items-center justify-between px-3 lg:px-4 gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            aria-label="메뉴 열기"
            aria-expanded={mobileMenuOpen}
            data-testid="mobile-menu-button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="lg:hidden p-2 -ml-1 text-[#161616] hover:bg-[#f4f4f4]"
          >
            <Menu className="w-5 h-5" />
          </button>

          <Link
            to="/dashboard"
            className="flex items-center gap-2 text-[#161616] hover:text-[#0f62fe] shrink-0 pr-2 border-r border-[#e0e0e0]"
          >
            <span className="w-2.5 h-2.5 bg-[#0f62fe] inline-block" aria-hidden="true" />
            <span className="font-semibold text-sm tracking-tight">PLM Studio</span>
          </Link>

          {/* Project Selector */}
          <div className="hidden sm:flex items-center gap-2 min-w-0">
            <label htmlFor="global-project-select" className="sr-only">
              현재 프로젝트 선택
            </label>
            <select
              id="global-project-select"
              data-testid="global-project-select"
              value={activeProjectId}
              onChange={(e) => handleProjectSelect(e.target.value)}
              className="h-8 bg-[#f4f4f4] border border-[#e0e0e0] px-2.5 text-xs text-[#161616] max-w-[220px] truncate"
            >
              <option value="">전체 프로젝트...</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} — {p.name}
                </option>
              ))}
            </select>

            {activeProject && (
              <div className="hidden md:flex items-center gap-1.5" data-testid="top-stage-badge">
                {activeProject.currentStage ? (
                  <StatusBadge tone="info" label={STAGE_LABELS[activeProject.currentStage]} />
                ) : (
                  <StatusBadge
                    tone={activeProject.status === 'COMPLETED' ? 'success' : 'error'}
                    label={activeProject.status === 'COMPLETED' ? '출시 완료' : '취소됨'}
                  />
                )}
              </div>
            )}
          </div>
        </div>

        {/* Demo User Switcher */}
        <div className="flex items-center gap-2 shrink-0">
          {demoAvailable ? (
            <div className="flex items-center gap-1.5">
              <UserCheck className="w-4 h-4 text-[#0f62fe] hidden sm:block" aria-hidden="true" />
              <label htmlFor="demo-user-select" className="sr-only">
                데모 사용자 전환
              </label>
              <select
                id="demo-user-select"
                aria-label="데모 사용자 전환"
                data-testid="demo-user-select"
                value={currentLogin}
                disabled={demoLoading}
                onChange={(e) => {
                  const login = e.target.value;
                  confirmLeave(() => switchUser(login));
                }}
                className="h-8 bg-[#f4f4f4] border border-[#161616] px-2 text-xs text-[#161616] max-w-[180px] sm:max-w-[230px]"
              >
                {demoUsers.length > 0 ? (
                  <>
                    {!demoUsers.some((u) => u.login.toLowerCase() === currentLogin.toLowerCase()) && (
                      <option value={currentLogin}>{currentLogin} (비활성)</option>
                    )}
                    {demoUsers.map((u) => (
                      <option key={u.id} value={u.login}>
                        {u.displayName} ({u.login})
                      </option>
                    ))}
                  </>
                ) : (
                  <option value={currentLogin}>
                    {currentUser ? `${currentUser.displayName} (${currentUser.login})` : currentLogin}
                  </option>
                )}
              </select>
            </div>
          ) : (
            <span
              data-testid="demo-disabled-notice"
              className="text-xs text-[#525252] bg-[#f4f4f4] border border-[#e0e0e0] px-2.5 py-1"
            >
              데모 전환 비활성
            </span>
          )}
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* Desktop Sidebar */}
        <aside className="hidden lg:block w-60 shrink-0">{sidebarContent}</aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div
            className="fixed inset-0 z-40 lg:hidden flex"
            role="dialog"
            aria-modal="true"
            aria-label="모바일 탐색 메뉴"
            data-testid="mobile-nav-drawer"
          >
            <div className="w-72 max-w-[85vw] h-full bg-[#f4f4f4]">{sidebarContent}</div>
            <div
              className="flex-1 bg-black/40"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
          </div>
        )}

        {/* Main Content */}
        <main className="flex-1 min-w-0 bg-white p-4 sm:p-6 overflow-x-hidden">
          <div className="max-w-[1440px] mx-auto">{children}</div>
        </main>
      </div>
    </div>
  );
};
