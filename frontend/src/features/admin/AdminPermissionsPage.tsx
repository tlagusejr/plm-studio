import React from 'react';
import { adminAuditApi, type PermissionDecision, type PermissionMatrix } from '../../api/adminAudit';
import { Button, ErrorBanner, LoadingState, StatusBadge, TableScroll, type BadgeTone } from '../../components/CarbonUI';
import { useScopedQuery } from '../../hooks';
import { toDisplayError } from '../pdm/common/pdmHelpers';
import { useForbidden } from './useForbidden';

const DECISIONS: Record<PermissionDecision, { tone: BadgeTone; label: string }> = {
  ALLOW: { tone: 'success', label: '허용' },
  CONDITIONAL: { tone: 'warning', label: '조건부' },
  DENY: { tone: 'neutral', label: '불가' },
};

/** 역할별 실효권한 표. 서버가 준 표를 그대로 보여 주며 화면에서 권한을 판단하거나 바꾸지 않는다. */
export const AdminPermissionsPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const query = useScopedQuery<PermissionMatrix>({ scopeId: null, targetId: 'admin-permissions', load: adminAuditApi.permissions });
  useForbidden(onForbidden, query.error);

  return (
    <div className="space-y-6" data-testid="admin-permissions-page">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-carbon-ink">권한 매트릭스</h2>
        <p className="text-xs text-carbon-ink-muted">
          서버가 역할마다 적용하는 권한입니다. 조회만 할 수 있습니다. 시스템 역할은 사용자 화면에서, 프로젝트·PDM 역할은 각 멤버 관리에서 바꿉니다.
        </p>
      </div>
      {query.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toDisplayError(query.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>
            권한 매트릭스 다시 읽기
          </Button>
        </div>
      )}
      {query.status === 'loading' && <LoadingState label="권한 매트릭스를 불러오는 중입니다..." />}
      {query.data?.tables.map((table) => (
        <section key={table.key} aria-labelledby={`permissions-${table.key}`} className="space-y-2">
          <h3 id={`permissions-${table.key}`} className="text-sm font-semibold text-carbon-ink">
            {table.title}
          </h3>
          <TableScroll label={`${table.title} 권한 표`} className="border border-carbon-hairline bg-carbon-canvas">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted">
                  <th scope="col" className="py-2.5 px-4 font-semibold min-w-[12rem]">행위</th>
                  {table.roles.map((role) => (
                    <th key={role} scope="col" className="py-2.5 px-4 font-semibold min-w-[9rem]">{role}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row) => (
                  <tr key={row.key} data-testid={`permission-row-${row.key}`} className="border-b border-carbon-hairline align-top">
                    <th scope="row" className="py-3 px-4 font-normal text-carbon-ink">{row.action}</th>
                    {row.cells.map((cell) => (
                      <td key={cell.role} className="py-3 px-4">
                        <StatusBadge {...DECISIONS[cell.decision]} />
                        {cell.condition && <p className="mt-1 text-xs text-carbon-ink-muted">{cell.condition}</p>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </section>
      ))}
    </div>
  );
};
