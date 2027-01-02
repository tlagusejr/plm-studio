import React from 'react';
import { ErrorBanner } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { toDisplayError } from './pdmHelpers';

interface ReadNoteProps {
  query: Pick<ScopedQuery<unknown>, 'data' | 'error'>;
  /** 한 번도 읽지 못했을 때의 문구. 빈 목록 안내 대신 보인다. */
  failed?: string;
  /** 이전 내용이 남아 있을 때의 문구. null이면 적지 않는다. */
  stale?: string | null;
  /** 방금 저장한 변경을 아직 다시 읽지 못했다. useSavedUnread의 unread를 넘긴다. */
  saved?: boolean;
}

/** 읽기에 실패한 자리에 무엇을 믿을 수 있는지 알린다. 저장이 끝났으면 저장 실패로 읽히지 않게 그 사실부터 적는다. */
export const PdmReadNote: React.FC<ReadNoteProps> = ({
  query,
  failed,
  stale = '새로 불러오지 못했습니다. 아래 내용은 최신이 아닐 수 있습니다.',
  saved = false,
}) => {
  if (query.error === null) return null;
  if (saved) {
    return (
      <p role="alert" className="p-3 text-xs text-carbon-ink">
        변경은 저장됐지만 최신 내용을 불러오지 못했습니다.{query.data !== null && ' 아래 내용은 최신이 아닐 수 있습니다.'}
      </p>
    );
  }
  const text = query.data === null ? failed : stale;
  return text ? <p className="p-3 text-xs text-carbon-ink-muted">{text}</p> : null;
};

/** 읽기 오류와 다시 시도. 다시 읽는 동안 단추를 지키도록 읽는 중에도 같은 자리에 그려 둔다. */
export const PdmReadError: React.FC<
  ReadNoteProps & {
    query: Pick<ScopedQuery<unknown>, 'data' | 'error' | 'reload'>;
    retryLabel?: string;
    retryLang?: string;
  }
> = ({ retryLabel, retryLang, ...props }) => {
  const { error, reload } = props.query;
  return (
    <>
      <PdmReadNote {...props} />
      <ErrorBanner error={toDisplayError(error)} onReload={() => void reload()} onRetry={reload} retryLabel={retryLabel} retryLang={retryLang} />
    </>
  );
};
