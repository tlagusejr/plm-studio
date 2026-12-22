import React from 'react';
import { Navigate } from 'react-router-dom';

const SLOT_TO_PATH: Record<string, string> = {
  parts: '/pdm/parts',
  bom: '/pdm/bom',
  documents: '/pdm/documents',
  eco: '/pdm/eco',
};

/** 이전 슬롯 경로를 실제 PDM 화면으로 보낸다. 직접 쓰이지 않아도 호환을 위해 남긴다. */
export const PdmSlotPage: React.FC<{ slotKey: string }> = ({ slotKey }) => (
  <Navigate to={SLOT_TO_PATH[slotKey] ?? '/pdm/parts'} replace />
);
