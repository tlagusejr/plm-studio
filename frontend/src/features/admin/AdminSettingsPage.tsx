import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { ApiError, toApiError } from '../../api/client';
import { settingsApi, type SettingKey, type SystemSetting } from '../../api/settings';
import { Button, ErrorBanner, LoadingState } from '../../components/CarbonUI';
import { usePublicSettings } from '../../context/PublicSettingsContext';
import { useUnsavedGuard } from '../../context/UnsavedChangesContext';
import { useScopedMutation, useScopedQuery, useVersionedDraft } from '../../hooks';
import { useForbidden } from './useForbidden';

const VISIBILITY_ID = 'settings-visibility';

/** 저장했을 때 실제로 일어나는 일. 값을 쓰는 화면이 생기면 그 항목의 문구도 함께 바꾼다. */
const EFFECTS: Record<SettingKey, string> = {
  UI_NOTICE_BANNER: '저장하면 내 화면 위쪽에 바로 나타나고, 다른 사용자에게는 화면을 새로 열 때 보입니다.',
  UI_DEFAULT_PAGE_SIZE: '제조 BOM 원본 비교와 관리자 변경 기록에서 한 번에 표시할 행 수입니다. 더 보기로 나머지 행을 볼 수 있습니다. 조회 상한과 내보내기 범위는 바뀌지 않습니다.',
  UPLOAD_POLICY_NOTICE: '문서 체크인 파일 선택란에 표시합니다. 20MB 용량 제한과 업로드 정책은 바뀌지 않습니다.',
  SESSION_IDLE_NOTICE: '실제 로그인 후 화면 상단에서 펼쳐 볼 수 있습니다. 데모에서는 숨깁니다. 세션 만료 시각과 자동 로그아웃 정책은 바뀌지 않습니다.',
};

/** 037처럼 다르게 적은 같은 수를 한 표기로 맞춘다. 비었거나 소수이거나 범위를 벗어난 값은 그대로 둔다. */
function canonicalSize(text: string): string {
  const size = Number(text);
  return Number.isInteger(size) && size >= 10 && size <= 100 ? String(size) : text;
}
const sameSize = (a: string, b: string) => canonicalSize(a) === canonicalSize(b);
const sameText = (a: string, b: string) => a === b;

/** 누른 단추가 사라지거나 비활성이 돼 초점을 잃었는지. 사용자가 다른 곳으로 옮긴 초점은 빼앗지 않는다. */
const focusLost = () => document.activeElement === document.body || !!document.activeElement?.matches(':disabled');

interface EditorProps {
  setting: SystemSetting;
  onForbidden: () => void;
  /** 전체 설정을 다시 읽는 중이다. */
  refreshing: boolean;
  reload: () => Promise<void>;
}

function SettingEditor({ setting, onForbidden, refreshing, reload }: EditorProps) {
  const { key, description, valueType } = setting;
  const numeric = valueType === 'INTEGER';
  const banner = key === 'UI_NOTICE_BANNER';
  const limit = banner ? 300 : 1000;
  const { refresh } = usePublicSettings();
  const [message, setMessage] = useState('');
  /** 마지막 저장에 If-Match로 보낸 버전. 409 뒤에는 이보다 새로운 버전을 읽어야 다시 저장할 수 있다. */
  const [sentVersion, setSentVersion] = useState(-1);
  const [reread, setReread] = useState(false);
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const conflictRef = useRef<HTMLDivElement>(null);
  const target = { scopeId: null, targetId: key };
  const draft = useVersionedDraft({ ...target, snapshot: { value: String(setting.value), version: setting.version }, isEqual: numeric ? sameSize : sameText });
  const mutation = useScopedMutation({
    ...target,
    send: async (value: string, version, ctx) => {
      const saved = await settingsApi.update(key, numeric ? Number(value) : value, version, ctx);
      // 편집기 이탈과 달리 사용자 전환·로그아웃은 세션의 요청 신호를 취소한다.
      if (!ctx.signal?.aborted) refresh();
      return saved;
    },
  });
  useForbidden(onForbidden, mutation.error);
  useUnsavedGuard(draft.dirty, draft.discard);
  const conflicted = mutation.error instanceof ApiError && mutation.error.isStaleVersion;
  // 초안이 편집 시작 값과 같으면 훅은 remote 없이 최신본을 바로 받는다. 그래서 remote가 아니라 버전으로 판단한다.
  const stale = conflicted && Math.max(draft.baseVersion ?? -1, draft.remote?.version ?? -1) <= sentVersion;
  const choosing = draft.remote !== null && !mutation.pending;

  const phase = !conflicted ? 'none' : stale ? 'locked' : choosing ? 'choosing' : 'recovered';
  const { clearError } = mutation;
  useEffect(() => {
    if (phase === 'none') return;
    if (phase === 'recovered') {
      clearError();
      setMessage('최신 값을 불러왔습니다. 바꾸려면 다시 입력한 뒤 저장하세요.');
    }
    if (focusLost()) (phase === 'choosing' ? conflictRef : fieldRef).current?.focus();
  }, [phase, clearError]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const submitted = draft.submission();
    if (!submitted || !draft.dirty || draft.remote || stale || mutation.pending) return;
    // 저장 버튼이 비활성화되기 전에 옮긴다. 응답을 기다리는 동안 다른 곳으로 이동한 초점은 그대로 둔다.
    if (event.currentTarget.contains(document.activeElement)) fieldRef.current?.focus();
    setMessage('');
    setReread(false);
    setSentVersion(submitted.baseVersion);
    const outcome = await mutation.run(submitted.value, submitted.baseVersion);
    if (outcome.kind !== 'applied') return;
    const { value, version } = outcome.result;
    draft.markSaved(submitted, { value: String(value), version });
    setMessage('저장했습니다.');
  }

  function edit(value: string) {
    setMessage('');
    if (!stale) mutation.clearError();
    draft.edit(() => value);
  }

  async function rereadLatest() {
    refresh();
    await reload();
    setReread(true);
  }

  function keepMine() {
    const same = draft.remote !== null && (numeric ? sameSize : sameText)(draft.value ?? '', draft.remote.value);
    draft.rebase();
    mutation.clearError();
    setMessage(same ? '입력한 값이 최신 값과 같아 저장할 변경이 없습니다.' : '내 변경을 유지했습니다. 저장을 눌러야 반영됩니다.');
    fieldRef.current?.focus();
  }

  function takeLatest() {
    draft.discard();
    mutation.clearError();
    setMessage('');
    fieldRef.current?.focus();
  }

  const inputProps = {
    ref: fieldRef,
    id: key,
    'aria-describedby': `${VISIBILITY_ID} ${key}-effect ${key}-hint`,
    value: draft.value ?? '',
    readOnly: mutation.pending,
    className: 'block min-w-0 border-b border-carbon-hairline-control bg-carbon-surface-1 px-3 py-2 text-sm focus:outline-2 focus:outline-carbon-focus',
  };

  return (
    <form onSubmit={save} className="grid items-start gap-3 py-5 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <div>
        <label htmlFor={key} className="block text-sm font-semibold text-carbon-ink">{description}</label>
        <p className="mt-1 font-mono text-xs text-carbon-ink-muted">{key}</p>
      </div>
      <div className="min-w-0 space-y-3">
        <p id={`${key}-effect`} className="text-sm leading-5 text-carbon-ink">{EFFECTS[key]}</p>
        {numeric ? (
          <input {...inputProps} type="number" min={10} max={100} step={1} required onChange={(e) => edit(e.target.value)} onBlur={() => draft.edit(canonicalSize)} />
        ) : (
          <textarea {...inputProps} className={`${inputProps.className} w-full resize-y`} rows={2} maxLength={limit} onChange={(e) => edit(e.target.value)} />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id={`${key}-hint`} className="text-xs leading-5 text-carbon-ink-muted">
            {numeric ? '10~100 사이의 정수' : (
              <>
                {banner && '빈 값으로 저장하면 공지가 사라집니다. '}
                <span className="whitespace-nowrap">{draft.value?.length ?? 0} / {limit}자</span>
              </>
            )}
          </p>
          <div className="ml-auto flex items-center gap-3">
            {message && <span role="status" className="text-xs text-carbon-success">{message}</span>}
            <Button type="submit" size="sm" aria-label={`${description} 저장`} disabled={!draft.dirty || mutation.pending || stale || !!draft.remote}>
              {mutation.pending ? '저장 중…' : '저장'}
            </Button>
          </div>
        </div>
        {choosing && draft.remote ? (
          <div ref={conflictRef} role="alert" tabIndex={-1} className="space-y-2 border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm focus:outline-2 focus:outline-carbon-focus">
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">서버에 저장된 값은 “{draft.remote.value || '빈 값'}”입니다.</p>
            <p>내가 입력한 값은 위 입력칸에 그대로 있습니다. 내 변경을 유지해도 저장을 누르기 전에는 반영되지 않습니다.</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="tertiary" onClick={keepMine}>내 변경 유지</Button>
              <Button size="sm" variant="tertiary" onClick={takeLatest}>내 변경 버리고 최신 값 사용</Button>
            </div>
          </div>
        ) : mutation.error !== null && phase !== 'recovered' && (
          <>
            <ErrorBanner error={toApiError(mutation.error)} onReload={() => void rereadLatest()} />
            {stale && reread && !refreshing && (
              <p role="status" className="text-sm text-carbon-ink">아직 최신 값을 확인하지 못했습니다. 입력한 값은 그대로 있으니 최신 데이터를 다시 불러오세요.</p>
            )}
          </>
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
      <div role="note" className="flex items-start gap-3 border-l-4 border-carbon-warning bg-carbon-surface-1 p-4 text-sm text-carbon-ink">
        <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
        <p id={VISIBILITY_ID} className="min-w-0 leading-5">
          <strong>여기에 저장한 값은 로그인한 모든 사용자가 볼 수 있습니다.</strong>{' '}
          비밀번호나 토큰 같은 비밀값, 개인정보, 내부용 문구를 입력하지 마세요.{' '}
          저장하면 내 화면에는 바로 반영됩니다. 다른 사용자는 앱을 다시 열거나 새로고침하면 확인할 수 있습니다.
        </p>
      </div>
      {query.error !== null && (
        <div className="space-y-2">
          <ErrorBanner error={toApiError(query.error)} />
          <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>설정 다시 읽기</Button>
        </div>
      )}
      {query.status === 'loading' && <LoadingState label="시스템 설정을 불러오는 중입니다..." />}
      <div className="divide-y divide-carbon-hairline border-y border-carbon-hairline">
        {query.data?.items.map((setting) => (
          <SettingEditor key={setting.key} setting={setting} onForbidden={onForbidden} refreshing={query.status === 'refreshing'} reload={query.reload} />
        ))}
      </div>
    </section>
  );
};
