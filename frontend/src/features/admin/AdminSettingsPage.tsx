import React, { useContext, useState } from 'react';
import { ApiError, toApiError } from '../../api/client';
import { settingsApi, type SystemSetting } from '../../api/settings';
import { Button, ErrorBanner, LoadingState } from '../../components/CarbonUI';
import { NoticeRefreshContext } from '../../components/NoticeBanner';
import { useUnsavedGuard } from '../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../hooks';
import { useForbidden } from './useForbidden';

interface EditorProps {
  setting: SystemSetting;
  onForbidden: () => void;
  reload: () => Promise<void>;
}

function SettingEditor({ setting, onForbidden, reload }: EditorProps) {
  const { key, description, valueType } = setting;
  const numeric = valueType === 'INTEGER';
  const banner = key === 'UI_NOTICE_BANNER';
  const limit = banner ? 300 : 1000;
  const refreshNotice = useContext(NoticeRefreshContext);
  const [saved, setSaved] = useState(false);
  const target = { scopeId: null, targetId: key };
  const draft = useVersionedDraft({ ...target, snapshot: { value: String(setting.value), version: setting.version } });
  const mutation = useScopedMutation({
    ...target,
    send: (value: string, version, ctx) => settingsApi.update(key, numeric ? Number(value) : value, version, ctx),
  });
  useForbidden(onForbidden, mutation.error);
  useUnsavedGuard(draft.dirty, draft.discard);
  const stale = mutation.error instanceof ApiError && mutation.error.isStaleVersion;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const submitted = draft.submission();
    if (!submitted || !draft.dirty || draft.remote || stale) return;
    const outcome = await mutation.run(submitted.value, submitted.baseVersion);
    if (outcome.kind !== 'applied') return;
    const { value, version } = outcome.result;
    draft.markSaved(submitted, { value: String(value), version });
    setSaved(true);
    if (banner) refreshNotice();
  }

  function edit(value: string) {
    setSaved(false);
    if (!stale) mutation.clearError();
    draft.edit(() => value);
  }

  const inputProps = {
    id: key,
    'aria-describedby': `${key}-hint`,
    value: draft.value ?? '',
    disabled: mutation.pending,
    className: 'block min-w-0 border-b border-[#8d8d8d] bg-[#f4f4f4] px-3 py-2 text-sm focus:outline-2 focus:outline-[#0f62fe]',
  };

  return (
    <form onSubmit={save} className="grid items-start gap-3 py-5 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <div>
        <label htmlFor={key} className="block text-sm font-semibold text-[#161616]">{description}</label>
        <p className="mt-1 font-mono text-xs text-[#525252]">{key}</p>
      </div>
      <div className="min-w-0 space-y-3">
        {numeric ? (
          <input {...inputProps} type="number" min={10} max={100} step={1} required onChange={(e) => edit(e.target.value)} />
        ) : (
          <textarea {...inputProps} className={`${inputProps.className} w-full resize-y`} rows={2} maxLength={limit} onChange={(e) => edit(e.target.value)} />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id={`${key}-hint`} className="text-xs leading-5 text-[#525252]">
            {numeric ? '10~100 사이의 정수' : (
              <>
                {banner && '빈 값으로 저장하면 공지가 사라집니다. '}
                <span className="whitespace-nowrap">{draft.value?.length ?? 0} / {limit}자</span>
              </>
            )}
          </p>
          <div className="ml-auto flex items-center gap-3">
            {saved && <span role="status" className="text-xs text-[#198038]">저장했습니다.</span>}
            <Button type="submit" size="sm" aria-label={`${description} 저장`} disabled={!draft.dirty || mutation.pending || stale || !!draft.remote}>
              {mutation.pending ? '저장 중…' : '저장'}
            </Button>
          </div>
        </div>
        {draft.remote ? (
          <div role="alert" className="space-y-2 border-l-4 border-[#f1c21b] bg-[#f4f4f4] p-3 text-sm">
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">서버에 저장된 값은 “{draft.remote.value || '빈 값'}”입니다.</p>
            <Button size="sm" variant="tertiary" onClick={() => { draft.discard(); mutation.clearError(); }}>내 변경 버리고 최신 값 사용</Button>
          </div>
        ) : mutation.error !== null && (
          <ErrorBanner error={toApiError(mutation.error)} onReload={() => { void reload(); if (banner) refreshNotice(); }} />
        )}
      </div>
    </form>
  );
}

export const AdminSettingsPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const query = useScopedQuery({ scopeId: null, targetId: 'admin-settings', load: settingsApi.list });
  useForbidden(onForbidden, query.error);

  return (
    <section data-testid="admin-settings-page" className="max-w-5xl space-y-4">
      <h2 className="text-lg font-semibold">시스템 설정</h2>
      {query.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toApiError(query.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>설정 다시 읽기</Button>
        </div>
      )}
      {query.status === 'loading' && <LoadingState label="시스템 설정을 불러오는 중입니다..." />}
      <div className="divide-y divide-[#e0e0e0] border-y border-[#e0e0e0]">
        {query.data?.items.map((setting) => (
          <SettingEditor key={setting.key} setting={setting} onForbidden={onForbidden} reload={query.reload} />
        ))}
      </div>
    </section>
  );
};
