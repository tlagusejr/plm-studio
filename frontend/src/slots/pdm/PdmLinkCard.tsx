import React from 'react';
import { Link2 } from 'lucide-react';
import type { ModuleLink } from '../../api/types';
import { StatusBadge, TableScroll } from '../../components/CarbonUI';

export const PdmLinkCard: React.FC<{ links: ModuleLink[]; loading?: boolean }> = ({ links, loading }) => {
  return (
    <section className="border border-carbon-hairline bg-carbon-canvas p-5 space-y-3" aria-label="PDM 모듈 연결">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-hairline pb-3">
        <div className="flex items-center gap-2">
          <Link2 className="w-4 h-4 text-carbon-ink" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-carbon-ink">PDM 모듈 연결 (품목 · BOM · 문서 · ECO)</h3>
        </div>
        <StatusBadge tone="info" label="PDM 연동" />
      </div>

      {loading ? (
        <p className="text-xs text-carbon-ink-muted">연결 정보를 조회하는 중입니다...</p>
      ) : links.length === 0 ? (
        <div className="bg-carbon-surface-1 border border-carbon-hairline p-4 space-y-1.5">
          <p className="text-sm font-medium text-carbon-ink">연결된 PDM 항목이 없습니다.</p>
          <p className="text-xs text-carbon-ink-muted">
            연결된 PDM 항목이 없습니다. 좌측 PDM 메뉴의 품목·BOM·문서·ECO에서 범위 데이터를 만들고 연결할 수 있습니다.
          </p>
        </div>
      ) : (
        <TableScroll label="PDM 연결 표">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-carbon-ink-muted">
                <th className="py-2 px-3 font-semibold">관계</th>
                <th className="py-2 px-3 font-semibold">원본</th>
                <th className="py-2 px-3 font-semibold">대상</th>
                <th className="py-2 px-3 font-semibold">고정 정책</th>
              </tr>
            </thead>
            <tbody>
              {links.map((link) => (
                <tr key={link.id} className="border-b border-carbon-hairline">
                  <td className="py-2 px-3 font-mono-num">{link.relation}</td>
                  <td className="py-2 px-3 font-mono-num">
                    {link.source.module}/{link.source.entityType}/{link.source.entityId.slice(0, 8)}
                  </td>
                  <td className="py-2 px-3 font-mono-num">
                    {link.target.module}/{link.target.entityType}/{link.target.entityId.slice(0, 8)}
                  </td>
                  <td className="py-2 px-3">
                    <StatusBadge tone="neutral" label={link.pinPolicy} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </section>
  );
};
