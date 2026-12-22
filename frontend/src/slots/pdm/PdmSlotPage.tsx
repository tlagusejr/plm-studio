import React from 'react';
import { Layers } from 'lucide-react';
import { StatusBadge } from '../../components/CarbonUI';

const PDM_SLOT_META: Record<string, { title: string; code: string; description: string }> = {
  parts: {
    title: '품목 (Part)',
    code: 'PDM-PART',
    description: '부품 마스터, 채번 체계, 리비전(A.1, B.1) 및 생명주기 관리는 2차 PDM 모듈 확장 시 제공됩니다.',
  },
  bom: {
    title: 'BOM (Bill of Materials)',
    code: 'PDM-BOM',
    description: '다단계 구조 BOM, 게이트 통과 시점 BOM 동결 및 베이스라인 스냅샷 연계는 2차 PDM 모듈 확장 시 제공됩니다.',
  },
  documents: {
    title: '문서 (Document)',
    code: 'PDM-DOC',
    description: '기술 도면·사양 문서 볼트 및 리비전 연계는 2차 PDM 모듈 확장 시 제공됩니다. 현재 프로젝트 산출물은 PMS 산출물 탭을 사용하세요.',
  },
  eco: {
    title: '설계 변경 (ECO)',
    code: 'PDM-ECO',
    description: '공통 결재 엔진과 연계된 다중 객체 일괄 릴리스(EcoApprovalHandler)는 2차 PDM 모듈 확장 시 제공됩니다.',
  },
};

export const PdmSlotPage: React.FC<{ slotKey: keyof typeof PDM_SLOT_META }> = ({ slotKey }) => {
  const meta = PDM_SLOT_META[slotKey] ?? PDM_SLOT_META.parts;

  return (
    <div className="space-y-6">
      <div className="border-b border-[#e0e0e0] pb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs text-[#525252] font-mono-num">{meta.code}</p>
          <h1 className="text-xl font-semibold text-[#161616] mt-0.5">{meta.title}</h1>
        </div>
        <StatusBadge tone="neutral" iconType="info" label="2차 PDM 확장 예정" />
      </div>

      <div className="border border-[#e0e0e0] bg-[#f4f4f4] p-6 space-y-3 max-w-2xl">
        <div className="flex items-center gap-2 text-[#161616]">
          <Layers className="w-5 h-5" aria-hidden="true" />
          <h2 className="text-base font-semibold">2차 확장 슬롯 (모듈 미등록)</h2>
        </div>
        <p className="text-sm text-[#161616] leading-relaxed">{meta.description}</p>
        <p className="text-xs text-[#525252]">
          PLM 통합 쉘은 1차 PMS(프로젝트 · 게이트 · WBS · 산출물 · 결재 · 이슈/리스크)와 동일한 코어 결재·리비전·베이스라인
          계약 위에 PDM 모듈을 무중단 확장할 수 있도록 설계되어 있습니다.
        </p>
      </div>
    </div>
  );
};
