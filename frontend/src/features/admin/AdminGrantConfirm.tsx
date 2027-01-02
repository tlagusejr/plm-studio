import React from 'react';

/** ADMIN 권한을 주기 전에 받는 확인. */
export const AdminGrantConfirm: React.FC<{ checked: boolean; onChange: (checked: boolean) => void }> = ({ checked, onChange }) => (
  <div className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-3 space-y-2 text-xs text-carbon-ink">
    <p>모든 프로젝트와 PDM 범위를 읽을 수 있게 됩니다. 쓰기는 멤버 역할을 따릅니다.</p>
    <label className="flex items-center gap-2 font-semibold">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid="admin-grant-confirm" />
      확인했습니다
    </label>
  </div>
);
