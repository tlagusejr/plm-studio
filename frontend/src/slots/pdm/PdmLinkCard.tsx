import React from 'react';
import { Link2 } from 'lucide-react';
import type { ModuleLink } from '../../api/types';
import { StatusBadge } from '../../components/CarbonUI';

export const PdmLinkCard: React.FC<{ links: ModuleLink[]; loading?: boolean }> = ({ links, loading }) => {
  return (
    <section className="border border-[#e0e0e0] bg-white p-5 space-y-3" aria-label="PDM 모듈 연결">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e0e0e0] pb-3">
        <div className="flex items-center gap-2">
          <Link2 className="w-4 h-4 text-[#161616]" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-[#161616]">PDM 모듈 연결 (품목 · BOM · 문서 · ECO)</h3>
        </div>
        <StatusBadge tone="neutral" iconType="info" label="2차 PDM 확장 예정" />
      </div>

      {loading ? (
        <p className="text-xs text-[#525252]">연결 정보를 조회하는 중입니다...</p>
      ) : links.length === 0 ? (
        <div className="bg-[#f4f4f4] border border-[#e0e0e0] p-4 space-y-1.5">
          <p className="text-sm font-medium text-[#161616]">연결된 PDM 항목이 없습니다.</p>
          <p className="text-xs text-[#525252]">
            1차 PMS 범위에서는 품목(PART)·BOM·문서(DOC)·ECO 모듈이 미등록 상태입니다. 2차 PDM 모듈이 등록되면 게이트
            베이스라인 및 산출물과 자동 연계됩니다.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#f4f4f4] border-b border-[#e0e0e0] text-[#525252]">
                <th className="py-2 px-3 font-semibold">관계</th>
                <th className="py-2 px-3 font-semibold">원본</th>
                <th className="py-2 px-3 font-semibold">대상</th>
                <th className="py-2 px-3 font-semibold">고정 정책</th>
              </tr>
            </thead>
            <tbody>
              {links.map((link) => (
                <tr key={link.id} className="border-b border-[#e0e0e0]">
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
        </div>
      )}
    </section>
  );
};
