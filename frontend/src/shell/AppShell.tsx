import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Hash,
  History,
  Home,
  KeyRound,
  Layers,
  ListTree,
  LogOut,
  Menu,
  Settings,
  ShieldCheck,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { version } from '../../package.json';
import { ApiError } from '../api/client';
import type { GateStage } from '../api/types';
import { Button, ErrorBanner, StatusBadge } from '../components/CarbonUI';
import { LanguageToggle } from '../components/LanguageToggle';
import { NotificationBell } from '../components/NotificationBell';
import { NoticeBanner } from '../components/NoticeBanner';
import { ThemeToggle } from '../components/ThemeToggle';
import { usePublicSettings } from '../context/PublicSettingsContext';
import { useSession } from '../context/SessionContext';
import { useUnsavedChanges } from '../context/UnsavedChangesContext';
import { ChangePasswordModal } from '../features/auth/ChangePasswordModal';
import { authMessageLang, localizedAuthError, useI18n, type MessageKey } from '../i18n/I18nContext';

const PDM_NAV = [
  { to: '/pdm/parts', labelKey: 'nav.pdm.parts', icon: Box },
  { to: '/pdm/bom', labelKey: 'nav.pdm.bom', icon: Layers },
  { to: '/pdm/documents', labelKey: 'nav.pdm.documents', icon: FileText },
  { to: '/pdm/ecr', labelKey: 'nav.pdm.ecr', icon: ClipboardList },
  { to: '/pdm/eco', labelKey: 'nav.pdm.eco', icon: GitBranch },
  { to: '/pdm/ecn', labelKey: 'nav.pdm.ecn', icon: CheckSquare },
] as const;

const ADMIN_NAV = [
  { to: '/admin/users', labelKey: 'nav.admin.users', icon: Users },
  { to: '/admin/audit', labelKey: 'nav.admin.audit', icon: History },
  { to: '/admin/monitoring', labelKey: 'nav.admin.monitoring', icon: Activity },
  { to: '/admin/cache', labelKey: 'nav.admin.cache', icon: Database },
  { to: '/admin/codes', labelKey: 'nav.admin.codes', icon: ListTree },
  { to: '/admin/settings', labelKey: 'nav.admin.settings', icon: Settings },
  { to: '/admin/permissions', labelKey: 'nav.admin.permissions', icon: ShieldCheck },
  { to: '/admin/numbering', labelKey: 'nav.admin.numbering', icon: Hash },
] as const;

const STAGE_MESSAGE_KEYS: Record<GateStage, MessageKey> = {
  PLAN: 'header.stage.PLAN',
  DESIGN: 'header.stage.DESIGN',
  VERIFY: 'header.stage.VERIFY',
  LAUNCH: 'header.stage.LAUNCH',
};

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    demoUsers,
    demoAvailable,
    demoLoading,
    currentLogin,
    currentUser,
    mustChangePassword,
    projects,
    switchUser,
    logout,
  } = useSession();
  const { sessionNotice } = usePublicSettings();
  const { confirmLeave } = useUnsavedChanges();
  const { t } = useI18n();

  const location = useLocation();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [passwordChanged, setPasswordChanged] = useState(false);
  const [logoutError, setLogoutError] = useState<ApiError | MessageKey | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const homeLinkRef = useRef<HTMLAnchorElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);

  // Close mobile drawer on route change or user switch
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname, currentLogin]);

  // 모바일 메뉴가 열린 동안 초점을 메뉴 안에 두고, 닫히면 메뉴 열기 버튼으로 돌려준다. 뒤 화면은 아래에서 inert로 막는다.
  useEffect(() => {
    const drawer = drawerRef.current;
    if (!mobileMenuOpen || !drawer) return undefined;
    const close = () => setMobileMenuOpen(false);
    const items = () => Array.from(drawer.querySelectorAll<HTMLElement>('a[href], button'));
    items()[0]?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      // 메뉴 위에 뜬 모달(이동 확인 창)이 있으면 그 모달이 키를 처리한다.
      if (e.defaultPrevented || drawer.closest('[inert]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== 'Tab') return;
      const all = items();
      const [from, to] = e.shiftKey ? [all[0], all[all.length - 1]] : [all[all.length - 1], all[0]];
      if (document.activeElement === from || !drawer.contains(document.activeElement)) {
        e.preventDefault();
        to?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    // 넓은 화면(Tailwind lg)에서는 메뉴가 CSS로 숨으므로, 뒤 화면만 막힌 채 남지 않게 닫는다.
    const desktop = window.matchMedia?.('(min-width: 1024px)');
    desktop?.addEventListener('change', close);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      desktop?.removeEventListener('change', close);
      // 옮겨 간 화면이나 다른 창이 이미 초점을 가져갔으면 빼앗지 않는다.
      if (document.activeElement && document.activeElement !== document.body) return;
      menuButtonRef.current?.focus();
      // 넓은 화면에서는 메뉴 열기 버튼이 숨어 초점을 받지 못한다.
      if (document.activeElement !== menuButtonRef.current) homeLinkRef.current?.focus();
    };
  }, [mobileMenuOpen]);

  // 메뉴나 알림 목록이 열린 동안 뒤 화면을 막는다.
  const covered = mobileMenuOpen || notificationsOpen;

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
        ? 'bg-carbon-surface-2 text-carbon-ink font-semibold border-l-carbon-accent'
        : 'text-carbon-ink-muted border-l-transparent hover:bg-carbon-hover-strong hover:text-carbon-ink'
    }`;

  const renderSidebar = (inDrawer: boolean) => (
    <nav aria-label={t('nav.mainMenu')} data-focus-stand-in="shell-home-link" className="flex flex-col h-full bg-carbon-surface-1 border-r border-carbon-hairline">
      <div className="px-4 py-3 border-b border-carbon-hairline lg:hidden flex items-center justify-between bg-carbon-canvas">
        <span className="font-semibold text-sm text-carbon-ink">{t('nav.mobileTitle')}</span>
        <button
          type="button"
          aria-label={t('nav.closeMenu')}
          onClick={() => setMobileMenuOpen(false)}
          className="p-1.5 text-carbon-ink hover:bg-carbon-hover"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* 좁은 머리글에서는 계정 이름을 가리므로 메뉴 안에 둔다. */}
      {inDrawer && (
        <div className="px-4 py-2 border-b border-carbon-hairline flex items-center justify-between gap-2 text-sm text-carbon-ink">
          <span aria-hidden="true">{t('theme.dark')}</span>
          <ThemeToggle />
        </div>
      )}

      <div className="flex-1 overflow-y-auto py-3 space-y-5">
        <div>
          <p className="px-4 pb-1.5 text-xs font-semibold text-carbon-ink-muted">{t('nav.section.home')}</p>
          <NavLink to="/dashboard" className={navLinkClass}>
            <span className="flex items-center gap-2.5">
              <Home className="w-4 h-4 shrink-0" aria-hidden="true" />
              {t('nav.dashboard')}
            </span>
          </NavLink>
        </div>

        <div>
          <p className="px-4 pb-1.5 text-xs font-semibold text-carbon-ink-muted">{t('nav.section.pms')}</p>
          <div className="space-y-0.5">
            <NavLink to="/projects" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <FolderKanban className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t('nav.projects')}
              </span>
            </NavLink>
            <NavLink to="/approvals" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <CheckSquare className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t('nav.approvals')}
              </span>
            </NavLink>
            <NavLink to="/tickets" className={navLinkClass}>
              <span className="flex items-center gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t('nav.tickets')}
              </span>
            </NavLink>
          </div>
        </div>

        <div className="border-t border-carbon-hairline pt-4">
          <div className="px-4 pb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-carbon-ink-muted">{t('nav.section.pdm')}</p>
            <span className="text-[11px] bg-carbon-canvas border border-carbon-hairline-medium text-carbon-ink-muted px-1.5 py-0.5">
              {t('nav.section.pdmBadge')}
            </span>
          </div>
          <div className="space-y-0.5">
            {PDM_NAV.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink key={item.to} to={item.to} className={navLinkClass}>
                  <span className="flex items-center gap-2.5">
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    {t(item.labelKey)}
                  </span>
                </NavLink>
              );
            })}
          </div>
        </div>

        {currentUser?.systemRole === 'ADMIN' && (
          <div className="border-t border-carbon-hairline pt-4" data-testid="admin-nav">
            <p className="px-4 pb-2 text-xs font-semibold text-carbon-ink-muted">{t('nav.section.admin')}</p>
            <div className="space-y-0.5">
              {ADMIN_NAV.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink key={item.to} to={item.to} className={navLinkClass}>
                    <span className="flex items-center gap-2.5">
                      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      {t(item.labelKey)}
                    </span>
                  </NavLink>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-carbon-hairline bg-carbon-inverse text-carbon-on-fill px-4 py-3 text-xs">
        <p className="font-semibold">PLM Studio v{version}</p>
        <p className="text-carbon-inverse-muted mt-0.5">IBM Carbon Design System</p>
      </div>
    </nav>
  );

  return (
    <div className="min-h-screen flex flex-col bg-carbon-canvas text-carbon-ink">
      {/* Top Navigation Bar (48px Carbon Header) */}
      <header inert={covered} className="sticky top-0 z-30 h-12 bg-carbon-canvas border-b border-carbon-hairline flex items-center justify-between px-2.5 sm:px-3 lg:px-4 gap-1.5 sm:gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 max-sm:shrink-0">
          <button
            ref={menuButtonRef}
            type="button"
            aria-label={t('nav.openMenu')}
            aria-expanded={mobileMenuOpen}
            data-testid="mobile-menu-button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="lg:hidden p-1.5 sm:p-2 -ml-1 text-carbon-ink hover:bg-carbon-hover shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>

          <Link
            ref={homeLinkRef}
            id="shell-home-link"
            to="/dashboard"
            className="flex items-center gap-1.5 sm:gap-2 text-carbon-ink hover:text-carbon-accent shrink-0 pr-1.5 sm:pr-2 border-r border-carbon-hairline"
          >
            <span className="w-2.5 h-2.5 bg-carbon-accent inline-block" aria-hidden="true" />
            <span className="font-semibold text-sm tracking-tight whitespace-nowrap">PLM Studio</span>
          </Link>

          {/* Project Selector */}
          <div className="hidden sm:flex items-center gap-2 min-w-0">
            <label htmlFor="global-project-select" className="sr-only">
              {t('header.selectProjectLabel')}
            </label>
            <select
              id="global-project-select"
              data-testid="global-project-select"
              data-focus-stand-in="shell-home-link"
              value={activeProjectId}
              onChange={(e) => handleProjectSelect(e.target.value)}
              className="h-8 bg-carbon-surface-1 border border-carbon-hairline px-2.5 text-xs text-carbon-ink max-w-[220px] truncate"
            >
              <option value="">{t('header.allProjects')}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} — {p.name}
                </option>
              ))}
            </select>

            {activeProject && (
              <div className="hidden md:flex items-center gap-1.5" data-testid="top-stage-badge">
                {activeProject.currentStage ? (
                  <StatusBadge tone="info" label={t(STAGE_MESSAGE_KEYS[activeProject.currentStage])} />
                ) : (
                  <StatusBadge
                    tone={activeProject.status === 'COMPLETED' ? 'success' : 'error'}
                    label={
                      activeProject.status === 'COMPLETED'
                        ? t('header.projectStatus.COMPLETED')
                        : t('header.projectStatus.CANCELLED')
                    }
                  />
                )}
              </div>
            )}
          </div>
        </div>

        {/* Language Toggle + Theme Toggle + Demo User Switcher or Real Auth Account Controls */}
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 shrink">
          <NotificationBell open={notificationsOpen} onOpenChange={setNotificationsOpen} />
          <LanguageToggle />
          <div className="hidden lg:flex">
            <ThemeToggle />
          </div>
          {demoAvailable ? (
            <div className="flex items-center gap-1.5 min-w-0">
              <UserCheck className="w-4 h-4 text-carbon-accent hidden sm:block shrink-0" aria-hidden="true" />
              <label htmlFor="demo-user-select" className="sr-only">
                {t('header.demoUserSwitch')}
              </label>
              <select
                id="demo-user-select"
                aria-label={t('header.demoUserSwitch')}
                data-testid="demo-user-select"
                value={currentLogin}
                disabled={demoLoading}
                onChange={(e) => {
                  const login = e.target.value;
                  confirmLeave(() => switchUser(login));
                }}
                className="h-8 bg-carbon-surface-1 border border-carbon-hairline-strong px-1.5 sm:px-2 text-xs text-carbon-ink min-w-0 max-w-[155px] sm:max-w-[230px]"
              >
                {demoUsers.length > 0 ? (
                  <>
                    {!demoUsers.some((u) => u.login.toLowerCase() === currentLogin.toLowerCase()) && (
                      <option value={currentLogin}>
                        {t('header.demoUserInactive', { login: currentLogin })}
                      </option>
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
          ) : currentUser ? (
            <div className="flex items-center gap-1 sm:gap-2 min-w-0" data-testid="auth-user-controls">
              <span
                data-testid="auth-user-name"
                title={`${currentUser.displayName} (${currentUser.login})`}
                className="text-xs font-medium text-carbon-ink bg-carbon-surface-1 border border-carbon-hairline px-1.5 sm:px-2 py-1 max-w-[68px] sm:max-w-[200px] truncate"
              >
                <span className="sm:hidden">{currentUser.displayName}</span>
                <span className="hidden sm:inline">
                  {currentUser.displayName} ({currentUser.login})
                </span>
              </span>
              <Button
                variant="tertiary"
                size="sm"
                aria-label={t('header.changePassword')}
                data-testid="open-change-password-btn"
                onClick={() => setPasswordModalOpen(true)}
                className="h-8 px-1.5 sm:px-3 shrink-0"
              >
                <KeyRound className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{t('header.changePassword')}</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('header.logout')}
                data-testid="logout-btn"
                disabled={loggingOut}
                onClick={() =>
                  confirmLeave(() => {
                    setLogoutError(null);
                    setLoggingOut(true);
                    void logout()
                      .catch((err) => {
                        setLogoutError(err instanceof ApiError ? err : 'header.logoutFailed');
                      })
                      .finally(() => {
                        setLoggingOut(false);
                      });
                  })
                }
                className="h-8 px-1.5 sm:px-3 shrink-0"
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{loggingOut ? t('header.loggingOut') : t('header.logout')}</span>
              </Button>
            </div>
          ) : (
            <span
              data-testid="demo-disabled-notice"
              className="text-xs text-carbon-ink-muted bg-carbon-surface-1 border border-carbon-hairline px-2 sm:px-2.5 py-1 truncate"
            >
              {t('header.demoDisabled')}
            </span>
          )}
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* Desktop Sidebar */}
        <aside inert={covered} className="hidden lg:block w-60 shrink-0">{renderSidebar(false)}</aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div
            ref={drawerRef}
            className="fixed inset-0 z-40 lg:hidden flex"
            role="dialog"
            aria-modal="true"
            aria-label={t('nav.mobileDrawer')}
            data-testid="mobile-nav-drawer"
          >
            <div className="w-72 max-w-[85vw] h-full bg-carbon-surface-1">{renderSidebar(true)}</div>
            <div
              className="flex-1 bg-carbon-scrim"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
          </div>
        )}

        {/* Main Content */}
        <main inert={covered} className="flex-1 min-w-0 bg-carbon-canvas p-4 sm:p-6 overflow-x-hidden">
          <div className="max-w-[1440px] mx-auto space-y-4">
            {!demoAvailable && currentUser && mustChangePassword && (
              <div
                role="status"
                data-testid="must-change-password-banner"
                className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 px-4 py-3 text-xs text-carbon-ink flex flex-wrap items-center justify-between gap-2"
              >
                <span>{t('header.mustChangePassword')}</span>
                <Button variant="primary" size="sm" onClick={() => setPasswordModalOpen(true)}>
                  {t('header.changeNow')}
                </Button>
              </div>
            )}
            {logoutError && (
              <div data-testid="logout-error-banner">
                <ErrorBanner
                  messageLang={authMessageLang}
                  error={localizedAuthError(logoutError, t)}
                  onDismiss={() => setLogoutError(null)}
                  dismissLabel={t('common.dismissError')}
                />
              </div>
            )}
            {passwordChanged && (
              <div
                role="status"
                data-testid="password-changed-notice"
                className="border border-carbon-success border-l-4 bg-carbon-canvas px-4 py-3 text-xs text-carbon-ink flex items-center justify-between gap-2"
              >
                <span>{t('header.passwordChangedNotice')}</span>
                <button
                  type="button"
                  aria-label={t('header.dismissNotice')}
                  onClick={() => setPasswordChanged(false)}
                  className="text-carbon-ink-muted hover:text-carbon-ink p-1"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <NoticeBanner />
            {!demoAvailable && currentUser && sessionNotice && (
              <details className="border border-carbon-hairline bg-carbon-surface-1 text-sm text-carbon-ink">
                <summary className="cursor-pointer px-4 py-3 font-semibold focus-visible:outline-2 focus-visible:outline-carbon-focus">
                  {t('notice.session')}
                </summary>
                <p lang="" className="whitespace-pre-wrap px-4 pb-3 leading-6 [overflow-wrap:anywhere]">{sessionNotice}</p>
              </details>
            )}
            {/* 화면 본문은 아직 한국어다. 본문 안에서 번역한 부분은 스스로 lang을 덮어쓴다. */}
            <div lang="ko" className="space-y-4">{children}</div>
          </div>
        </main>
      </div>

      {!demoAvailable && currentUser && (
        <ChangePasswordModal
          open={passwordModalOpen}
          onClose={() => setPasswordModalOpen(false)}
          onChanged={() => setPasswordChanged(true)}
        />
      )}
    </div>
  );
};
