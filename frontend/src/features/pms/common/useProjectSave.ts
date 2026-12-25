import { useRef, useState } from 'react';
import { isAbortError, type ApiError, type RequestContext } from '../../../api/client';
import { useSession } from '../../../context/SessionContext';
import { toBannerError } from './bannerError';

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
}

export interface ProjectSave {
  /** 지금 폼의 저장이 reload까지 끝나지 않았는지. */
  saving: boolean;
  /** 폼을 열 때 부른다. 그 뒤로 앞선 저장의 늦은 결과는 새 폼과 오류를 바꾸지 않는다. */
  startForm: () => void;
  save: <R>(send: (ctx: RequestContext) => Promise<R>, handlers?: SaveHandlers<R>) => Promise<void>;
}

/**
 * 프로젝트 화면의 저장. 폼이 없는 저장은 startForm을 부르지 않고 쓴다. 자동으로 다시 보내지 않는다.
 *
 * useScopedMutation은 화면이 사라지면 결과를 버려, 저장하는 사이 탭을 옮기면 프로젝트를 다시 읽지 못한다. 그래서 따로 둔다.
 */
export function useProjectSave({ setError, reload }: ProjectSaveOptions): ProjectSave {
  const { getRequestContext } = useSession();
  const [saving, setSaving] = useState(false);
  const formSeqRef = useRef(0);

  const startForm = () => {
    formSeqRef.current += 1;
    setError(null);
    setSaving(false);
  };

  const save: ProjectSave['save'] = async (send, { onSaved, onFailed } = {}) => {
    const formSeq = formSeqRef.current;
    const isSameForm = () => formSeqRef.current === formSeq;
    setError(null);
    setSaving(true);
    try {
      const result = await send(getRequestContext());
      onSaved?.(result, isSameForm());
      await reload?.();
    } catch (err) {
      if (isAbortError(err) || !isSameForm()) return;
      setError(toBannerError(err));
      onFailed?.(err);
    } finally {
      if (isSameForm()) setSaving(false);
    }
  };

  return { saving, startForm, save };
}
