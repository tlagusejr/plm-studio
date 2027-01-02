import React, { Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { LoadingState } from './components/CarbonUI';
import { PublicSettingsProvider } from './context/PublicSettingsContext';
import { SessionProvider, useSession } from './context/SessionContext';
import { UnsavedChangesProvider } from './context/UnsavedChangesContext';
import { AdminPage } from './features/admin/AdminPage';
import { LoginPage } from './features/auth/LoginPage';
import { PdmEcnPage } from './features/pdm/change/PdmEcnPage';
import { PdmEcoPage } from './features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from './features/pdm/change/PdmEcrPage';
import { PdmDocumentsPage } from './features/pdm/documents/PdmDocumentsPage';
import { ScopeOriginsProvider } from './features/pdm/common/scopeOrigin';
import { PdmPartsPage } from './features/pdm/parts/PdmPartsPage';
import { ApprovalsPage } from './features/pms/approvals/ApprovalsPage';
import { useApprovalSession } from './features/pms/approvals/useApprovalSession';
import { DashboardPage } from './features/pms/dashboard/DashboardPage';
import { ProjectDetailPage } from './features/pms/projects/ProjectDetailPage';
import { ProjectsPage } from './features/pms/projects/ProjectsPage';
import { TicketsPage } from './features/pms/tickets/TicketsPage';
import { ClientErrorBoundary, ClientErrorSession } from './observability/ClientErrorBoundary';
import { I18nProvider, useI18n } from './i18n/I18nContext';
import { AppShell } from './shell/AppShell';

// D의 bom-view는 통합 단계에서 합쳐진다. 동적 import로 두어 C 단독 테스트에서
// D 파일 부재로 다른 라우트 테스트가 깨지지 않게 하며, 실제 경로는 features/pdm/bom/PdmBomPage가 연결한다.
const PdmBomPage = React.lazy(() => import('./features/pdm/bom/PdmBomPage'));

const AppContent: React.FC = () => {
  const approvalSession = useApprovalSession();
  const { demoAvailable, authModeReady, meLoading, currentUser } = useSession();
  const { locale, t } = useI18n();

  if (!authModeReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-carbon-surface-1 p-4">
        <LoadingState label={t('app.loadingAuthMode')} />
      </div>
    );
  }

  if (!demoAvailable) {
    if (meLoading) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-carbon-surface-1 p-4">
          <LoadingState label={t('app.loadingSession')} />
        </div>
      );
    }
    if (!currentUser) {
      return <LoginPage />;
    }
  }

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
        <Route path="/projects/:id/:tab" element={<ProjectDetailPage />} />
        <Route path="/approvals" element={<ApprovalsPage session={approvalSession} />} />
        <Route path="/tickets" element={<TicketsPage />} />
        <Route path="/pdm" element={<Navigate to="/pdm/parts" replace />} />
        <Route path="/pdm/parts" element={<PdmPartsPage />} />
        <Route
          path="/pdm/bom"
          element={
            <Suspense fallback={<div lang={locale}><LoadingState label={t('app.loadingBom')} /></div>}>
              <PdmBomPage />
            </Suspense>
          }
        />
        <Route path="/pdm/documents" element={<PdmDocumentsPage />} />
        <Route path="/pdm/ecr" element={<PdmEcrPage />} />
        <Route path="/pdm/eco" element={<PdmEcoPage />} />
        <Route path="/pdm/ecn" element={<PdmEcnPage />} />
        <Route path="/admin" element={<Navigate to="/admin/users" replace />} />
        <Route path="/admin/users" element={<AdminPage tab="users" />} />
        <Route path="/admin/audit" element={<AdminPage tab="audit" />} />
        <Route path="/admin/monitoring" element={<AdminPage tab="monitoring" />} />
        <Route path="/admin/cache" element={<AdminPage tab="cache" />} />
        <Route path="/admin/codes" element={<AdminPage tab="codes" />} />
        <Route path="/admin/settings" element={<AdminPage tab="settings" />} />
        <Route path="/admin/permissions" element={<AdminPage tab="permissions" />} />
        <Route path="/admin/numbering" element={<AdminPage tab="numbering" />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </AppShell>
  );
};

/** UnsavedChangesProvider는 첫 렌더에 마운트되어 BrowserRouter보다 먼저 popstate 리스너를 등록해야 한다. */
const LocalizedRoutes: React.FC = () => {
  const { locale } = useI18n();
  return (
    <ClientErrorBoundary locale={locale}>
      <UnsavedChangesProvider>
        <PublicSettingsProvider>
          <ScopeOriginsProvider>
            <AppContent />
          </ScopeOriginsProvider>
        </PublicSettingsProvider>
      </UnsavedChangesProvider>
    </ClientErrorBoundary>
  );
};

export const AppRoutes: React.FC = () => (
  <I18nProvider>
    <LocalizedRoutes />
  </I18nProvider>
);

export const App: React.FC = () => (
  <SessionProvider>
    <ClientErrorSession />
    <AppRoutes />
  </SessionProvider>
);

export default App;
