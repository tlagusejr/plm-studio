import { useRef, useState } from 'react';
import { isAbortError, type ApiError, type RequestContext } from '../../../api/client';
import { useSession } from '../../../context/SessionContext';
import { toBannerError } from './bannerError';
import { publishProjectWrite, useProjectWriteSyncScope } from './projectWriteSync';

export interface ProjectSaveOptions {
  setError: (error: ApiError | string | null) => void;
  /** 저장이 성공하면 부른다. 화면이 사라진 뒤에도 불러, 옮겨 간 탭이 새 버전을 받게 한다. */
  reload?: () => Promise<unknown>;
}

export interface SaveHandlers<R> {
  /** 저장된 직후, reload 전에 부른다. isSameForm이 false이면 그사이 다른 폼을 열었으므로 폼을 건드리지 않는다. */
  onSaved?: (result: R, isSameForm: boolean) => void;
  /** 보낸 폼이 그대로일 때의 실패. 오류는 이미 알렸다. */
  onFailed?: (error: unknown) => void;
  /** 그사이 다른 폼을 연 뒤에 온 실패. setError로 알리지 않으므로, 넘기지 않으면 버려진다. */
  onLateFailure?: (error: unknown) => void;
}

export interface ProjectSave {
  /** 지금 폼의 저장이 reload까지 끝나지 않았는지. */
  saving: boolean;
  /** 폼을 열 때 부른다. 그 뒤로 앞선 저장의 늦은 결과는 새 폼과 오류를 바꾸지 않는다. */
  startForm: () => void;
  save: <R>(send: (ctx: RequestContext) => Promise<R>, handlers?: SaveHandlers<R>) => Promise<void>;
}

function extractWriteMeta(result: unknown): { projectId?: string; projectVersion?: number } {
  if (!result || typeof result !== 'object') return {};
  const record = result as Record<string, unknown>;
  const projectId = typeof record.projectId === 'string' && record.projectId.length > 0 ? record.projectId : undefined;
  const projectVersion =
    typeof record.projectVersion === 'number' && Number.isFinite(record.projectVersion)
      ? record.projectVersion
      : undefined;
  return { projectId, projectVersion };
}

/**
 * 프로젝트 화면의 저장. 폼이 없는 저장은 startForm을 부르지 않고 쓴다. 자동으로 다시 보내지 않는다.
 *
 * useScopedMutation은 화면이 사라지면 결과를 버려, 저장하는 사이 탭을 옮기면 프로젝트를 다시 읽지 못한다. 그래서 따로 둔다.
 */
export function useProjectSave({ setError, reload }: ProjectSaveOptions): ProjectSave {
  const { sessionEpoch, getRequestContext, refreshProjects } = useSession();
  const syncScope = useProjectWriteSyncScope();
  const [saving, setSaving] = useState(false);
  const formSeqRef = useRef(0);
  const epochRef = useRef(sessionEpoch);
  const syncScopeRef = useRef(syncScope);
  epochRef.current = sessionEpoch;
  syncScopeRef.current = syncScope;

  const startForm = () => {
    formSeqRef.current += 1;
    setError(null);
    setSaving(false);
  };

  const save: ProjectSave['save'] = async (send, { onSaved, onFailed, onLateFailure } = {}) => {
    const formSeq = formSeqRef.current;
    const isSameForm = () => formSeqRef.current === formSeq;
    const startEpoch = epochRef.current;
    const startScope = syncScopeRef.current;
    setError(null);
    setSaving(true);
    try {
      const result = await send(getRequestContext());
      onSaved?.(result, isSameForm());
      const meta = extractWriteMeta(result);
      const targetProjectId = meta.projectId ?? startScope?.projectId;
      if (targetProjectId) {
        publishProjectWrite({
          sessionEpoch: startEpoch,
          projectId: targetProjectId,
          projectVersion: meta.projectVersion,
          sourceId: startScope?.sourceId ?? null,
        });
      }
      // 저장을 시작한 프로젝트 상세 화면이 이미 언마운트되었거나 다른 프로젝트·세션으로 떠난 경우
      // 죽은 화면의 상세 reload는 건너뛰고, 세션이 공유하는 상단 프로젝트 목록(refreshProjects)만 최신화한다.
      // 새로 복귀한 프로젝트 상세 화면은 위 동기화 버스를 통해 최신 버전을 재조회한다.
      if (!startScope || startScope.isActive()) {
        await reload?.();
      } else {
        await refreshProjects();
      }
    } catch (err) {
      if (isAbortError(err)) return;
      if (!isSameForm()) {
        onLateFailure?.(err);
        return;
      }
      setError(toBannerError(err));
      onFailed?.(err);
    } finally {
      if (isSameForm()) setSaving(false);
    }
  };

  return { saving, startForm, save };
}
