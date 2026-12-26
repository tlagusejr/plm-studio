import { formatUtcDateTime } from '../../api/labels';
import { Button, EmptyState, LoadingState, StatusBadge } from '../../components/CarbonUI';
import type { ScopedQuery } from '../../hooks/useScopedQuery';
import { kinds, type ClientErrorList } from '../../observability/clientErrors';

const storageLabels = {
  MEMORY: '메모리만 · 재시작 시 삭제',
  FILE: '파일 보관',
  FAILED: '파일 오류 · 보관 경로 확인 필요',
};

interface Props {
  open: boolean;
  toggle: () => void;
  query: ScopedQuery<ClientErrorList>;
}

export function ClientErrorPanel({ open, toggle, query }: Props) {
  const { data, error, status } = query;
  return (
    <section className="space-y-3" aria-labelledby="client-errors-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" id="client-errors-title">최근 브라우저 오류</h3>
        <Button variant="tertiary" size="sm" aria-expanded={open} aria-controls="client-errors" onClick={toggle}>
          브라우저 오류 {open ? '닫기' : '보기'}
        </Button>
      </div>
      <div id="client-errors" hidden={!open} className="space-y-3">
        {error !== null ? (
          <div className="space-y-2">
            <p role="alert">브라우저 오류 내역을 불러오지 못했습니다.</p>
            <Button variant="tertiary" size="sm" onClick={() => void query.reload()}>브라우저 오류 다시 읽기</Button>
          </div>
        ) : status === 'loading' ? (
          <LoadingState label="브라우저 오류를 불러오는 중입니다..." />
        ) : data && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#525252]" role="status">
              <StatusBadge tone={data.storage === 'FAILED' ? 'error' : 'info'} label={storageLabels[data.storage]} />
              현재 서버 · 최근 {data.items.length}건 · 수신 시각 (UTC)
            </div>
            {data.items.length === 0 ? <EmptyState title="기록된 브라우저 오류가 없습니다." /> : (
              <ol className="border border-[#e0e0e0] divide-y divide-[#e0e0e0] bg-white max-h-[32rem] overflow-auto"
                  tabIndex={0} aria-label="최근 브라우저 오류 목록">
                {data.items.map(({ report, receiptTraceId, receivedAt }) => (
                  <li key={receiptTraceId} className="grid lg:grid-cols-2 gap-3 p-4 text-xs text-[#525252]">
                    <div className="space-y-1.5">
                      <p className="font-semibold text-sm text-[#161616]">{kinds[report.kind]} · {report.name}</p>
                      <p>{formatUtcDateTime(receivedAt)} · {report.screen} · 버전 {report.version}</p>
                      {report.bundle && <p>번들 {report.bundle}{report.line && ` · ${report.line}행`}{report.column && ` ${report.column}열`}</p>}
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 content-center">
                      <dt>원래 요청</dt><dd className="font-mono break-all">{report.originalTraceId ?? '—'}</dd>
                      <dt>접수</dt><dd className="font-mono break-all">{receiptTraceId}</dd>
                    </dl>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </section>
  );
}
