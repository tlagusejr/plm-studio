import React from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { SessionProvider } from './context/SessionContext';
import { ApprovalsPage } from './features/pms/approvals/ApprovalsPage';
import { DashboardPage } from './features/pms/dashboard/DashboardPage';
import { ProjectDetailPage } from './features/pms/projects/ProjectDetailPage';
import { ProjectsPage } from './features/pms/projects/ProjectsPage';
import { TicketsPage } from './features/pms/tickets/TicketsPage';
import { AppShell } from './shell/AppShell';
import { PdmSlotPage } from './slots/pdm/PdmSlotPage';

export const AppRoutes: React.FC = () => (
  <AppShell>
    <Routes>
      <Route path="/" element={<Navigate to="/dashboard" replace />} />
      <Route path="/dashboard" element={<DashboardPage />} />
      <Route path="/projects" element={<ProjectsPage />} />
      <Route path="/projects/:id" element={<ProjectDetailPage />} />
      <Route path="/projects/:id/:tab" element={<ProjectDetailPage />} />
      <Route path="/approvals" element={<ApprovalsPage />} />
      <Route path="/tickets" element={<TicketsPage />} />
      <Route path="/pdm/parts" element={<PdmSlotPage slotKey="parts" />} />
      <Route path="/pdm/bom" element={<PdmSlotPage slotKey="bom" />} />
      <Route path="/pdm/documents" element={<PdmSlotPage slotKey="documents" />} />
      <Route path="/pdm/eco" element={<PdmSlotPage slotKey="eco" />} />
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  </AppShell>
);

export const App: React.FC = () => (
  <SessionProvider>
    <AppRoutes />
  </SessionProvider>
);

export default App;
