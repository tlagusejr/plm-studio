import React, { useRef } from 'react';
import { Link2 } from 'lucide-react';
import type { ModuleLink } from '../../api/types';
import { StatusBadge, TableScroll } from '../../components/CarbonUI';
import { LoadFailed } from '../../features/pms/common/readNotices';

export const PdmLinkCard: React.FC<{
  links: ModuleLink[];
  loading: boolean;
  /** 읽지 못해 보여 줄 것이 없다. */
  failed: boolean;
  error: unknown;
  onRetry: () => Promise<unknown>;
}> = ({ links, loading, failed, error, onRetry }) => {
  const sectionRef = useRef<HTMLElement>(null);
  return (
    <section ref={sectionRef} tabIndex={-1} className="border border-carbon-hairline bg-carbon-canvas p-5 space-y-3" aria-label="PDM 모듈 연결">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-carbon-hairline pb-3">
        <div className="flex items-center gap-2">
          <Link2 className="w-4 h-4 text-carbon-ink" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-carbon-ink">PDM 모듈 연결 (품목 · BOM · 문서 · ECO)</h3>
        </div>
        <StatusBadge tone="info" label="PDM 연동" />
      </div>

      <LoadFailed title="PDM 연결을 불러오지 못했습니다." show={failed} error={error} onRetry={onRetry} onDone={() => sectionRef.current?.focus()} />
      {loading ? (
        <p className="text-xs text-carbon-ink-muted">연결 정보를 조회하는 중입니다...</p>
      ) : failed ? null : links.length === 0 ? (
        <div className="bg-carbon-surface-1 border border-carbon-hairline p-4 space-y-1.5">
          <p className="text-sm font-medium text-carbon-ink">연결된 PDM 항목이 없습니다.</p>
          <p className="text-xs text-carbon-ink-muted">
            게이트 통과의 기준이 될 품목·BOM 개정은 게이트 보드 탭의 PDM 대상에서 지정합니다.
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
