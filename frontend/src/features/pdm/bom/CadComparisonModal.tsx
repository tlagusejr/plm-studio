import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp, GitCompare, RefreshCw } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { pdmApi } from '../../../api/pdm';
import type {
  BomDetail,
  BomLineView,
  CadComparison,
  CadComparisonEbomLine,
  CadComparisonGroup,
  CadComparisonRow,
  CadComparisonStatus,
  PdmItemResponse,
} from '../../../api/types';
import { Button, EmptyState, LoadingState, Modal, StatusBadge, TableScroll, type BadgeTone } from '../../../components/CarbonUI';
import { useVisibleRows } from '../../../context/PublicSettingsContext';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery, type QueryStatus } from '../../../hooks';
import { authMessageLang, translate, useCurrentLocale, type Locale, type MessageKey } from '../../../i18n/I18nContext';
import { lifecycleTone } from '../common/PdmRevisionBadge';
import { formatFileSize, formatPdmRevisionLabel, isStaleVersion } from '../common/pdmHelpers';
import { isReadDenied } from './bomReadAccess';
import {
  CadPartsListError, findAmbiguousQuantity, mapCadPartsList, parseCadPartsList, type CadColumnMapping, type CadPeriodMeaning,
} from './cadPartsList';

const MAX_BYTES = 2 * 1024 * 1024;
const FILE_TYPES = ['.csv', '.tsv', '.txt'];
/** 미리보기 표의 크기. 고른 열은 이 범위 밖이어도 보여 준다. */
const PREVIEW_ROWS = 8;
const PREVIEW_COLUMNS = 10;
const MAX_VIOLATIONS = 20;
const PERIODS = ['DECIMAL', 'THOUSANDS'] as const;
const COLUMN_ROLES = ['partNumber', 'quantity', 'unit'] as const;

type ParsedList = ReturnType<typeof parseCadPartsList>;
type ListProblemCode = 'EMPTY' | 'MALFORMED' | 'LIMIT' | 'MAPPING' | 'PART_NUMBER' | 'QUANTITY' | 'PERIOD' | 'UNIT';
type ProblemCode = ListProblemCode | 'TYPE' | 'SIZE' | 'ENCODING' | 'READ';

interface Problem {
  code: ProblemCode;
  /** 원본 파일의 행 번호. */
  rowNumber?: number;
}

const toProblem = (error: unknown): Problem =>
  error instanceof CadPartsListError
    ? { code: error.code as ListProblemCode, rowNumber: error.rowNumber }
    : { code: 'MALFORMED' };

const STATUS_TONES: Record<CadComparisonStatus, BadgeTone> = {
  QUANTITY_DIFFERENCE: 'warning',
  UNIT_DIFFERENCE: 'warning',
  CAD_ONLY: 'info',
  EBOM_ONLY: 'info',
  DUPLICATE: 'error',
  MATCH: 'success',
};
const STATUSES = Object.keys(STATUS_TONES) as CadComparisonStatus[];

/** 다른 BOM·개정·버전의 응답, 계약에 없는 상태를 담은 응답. 일부만 보여 주지 않는다. */
class ComparisonMismatch extends Error {}

const isExpected = (
  response: PdmItemResponse<CadComparison> | undefined,
  bomId: string,
  revisionId: string,
  version: number,
) =>
  response?.item?.bomId === bomId &&
  response.scopeVersion === version &&
  response.item.bomRevisionId === revisionId &&
  Array.isArray(response.item.rows) &&
  response.item.rows.every(
    (group) => STATUSES.includes(group.status) && Array.isArray(group.cad) && Array.isArray(group.ebom),
  );

/** 다시 조회한 응답이 비교하던 바로 그 EBOM 개정인지 본다. */
const isSameRevision = (response: PdmItemResponse<BomDetail> | undefined, bomId: string, revisionId: string) =>
  Number.isInteger(response?.scopeVersion) &&
  response?.item?.id === bomId &&
  response.item.usage === 'EBOM' &&
  response.item.revision?.revisionId === revisionId &&
  Array.isArray(response.item.lines);

/** 한 행씩 마주 본 품번인데 한쪽에 단위가 없어 수량만 비교한 경우. */
const isUnitUnchecked = ({ status, cad, ebom }: CadComparisonGroup) =>
  (status === 'MATCH' || status === 'QUANTITY_DIFFERENCE') && [...cad, ...ebom].some((row) => !row.unit?.trim());

interface CadComparisonModalProps {
  scopeId: string;
  /** 비교할 저장된 EBOM 개정. 다른 개정으로 바뀌면 고른 파일을 버리고 새로 시작한다. */
  detail: BomDetail;
  /** 화면의 BOM 상세를 읽은 범위 버전. If-Match로 보낸다. */
  scopeVersion: number;
  bomStatus: QueryStatus;
  /** 뒤의 BOM 화면 조회가 실패했을 때만 부른다. 버전 충돌은 이 창이 같은 개정을 직접 다시 읽어 푼다. */
  onReload: () => void;
  onClose: () => void;
  onReadDenied?: () => void;
}

/**
 * CAD에서 내보낸 단일 레벨 목록을 저장된 EBOM 개정의 직속 행과 비교한다. 읽기만 하며 파일은 브라우저 밖으로 나가지 않는다.
 *
 * 파일이나 열 선택, BOM의 범위 버전이 바뀌면 이전 결과를 버리고, 사용자가 비교를 다시 눌러야 새로 요청한다.
 * 409 뒤에는 파일과 열 선택을 두고 같은 개정만 다시 조회한다. 최신 개정으로 바꾸거나 비교를 자동으로 다시 보내지 않는다.
 * 계정, 범위, BOM, 개정 중 하나라도 바뀌면 key가 달라져 모두 버린다.
 */
export const CadComparisonModal: React.FC<CadComparisonModalProps> = (props) => {
  const { currentLogin, sessionEpoch } = useSession();
  const { scopeId, detail } = props;
  return (
    <CadComparisonDialog
      key={JSON.stringify([currentLogin, sessionEpoch, scopeId, detail.id, detail.revision.revisionId])}
      {...props}
    />
  );
};

const CadComparisonDialog: React.FC<CadComparisonModalProps> = ({
  scopeId,
  detail: shownDetail,
  scopeVersion: shownVersion,
  bomStatus,
  onReload,
  onClose,
  onReadDenied,
}) => {
  const locale = useCurrentLocale();
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params);
  const bomId = shownDetail.id;
  const revisionId = shownDetail.revision.revisionId;

  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [reading, setReading] = useState(false);
  const [parsed, setParsed] = useState<ParsedList | null>(null);
  const [mapping, setMapping] = useState<CadColumnMapping | null>(null);
  /** 이 파일에서 마침표의 뜻. 천 단위일 수도 있는 수량이 있을 때만 묻고 저장하지 않는다. */
  const [period, setPeriod] = useState<CadPeriodMeaning | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [request, setRequest] = useState<{ version: number; rows: CadComparisonRow[] } | null>(null);
  /** 비교를 누를 때마다 오른다. 요청의 대상 키에 넣어 이전 파일·열의 늦은 응답을 버린다. */
  const [sequence, setSequence] = useState(0);
  /** 서버가 409로 거절한 버전. 파일이나 열을 바꿔도 더 새 버전을 읽기 전에는 남는다. */
  const [rejectedVersion, setRejectedVersion] = useState<number | null>(null);
  const [refreshWanted, setRefreshWanted] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const outcomeRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<FileReader | null>(null);

  const cancelRead = () => {
    const reader = readerRef.current;
    readerRef.current = null;
    reader?.abort();
  };
  useEffect(() => cancelRead, []);

  // 개정 ID를 언제나 지정하므로 그 사이 새 개정이 생겨도 최신본이 대신 오지 않는다.
  const refreshQuery = useScopedQuery<PdmItemResponse<BomDetail>>({
    scopeId,
    targetId: JSON.stringify(['cad-comparison-target', bomId, revisionId]),
    enabled: refreshWanted,
    load: async (ctx) => {
      const response = await pdmApi.getBom(scopeId, bomId, revisionId, ctx);
      if (!isSameRevision(response, bomId, revisionId)) throw new ComparisonMismatch();
      return response;
    },
  });
  const refreshing = refreshQuery.status === 'loading' || refreshQuery.status === 'refreshing';
  const refreshed = refreshQuery.data && refreshQuery.data.scopeVersion > shownVersion ? refreshQuery.data : null;
  const detail = refreshed?.item ?? shownDetail;
  const scopeVersion = refreshed?.scopeVersion ?? shownVersion;
  const { revision } = detail;
  const refresh = () => {
    if (refreshing) return;
    if (refreshWanted) void refreshQuery.reload();
    else setRefreshWanted(true);
  };

  const active = request?.version === scopeVersion ? request : null;
  const comparedVersion = request?.version ?? rejectedVersion;
  const outdated = comparedVersion !== null && comparedVersion < scopeVersion;
  const query = useScopedQuery<PdmItemResponse<CadComparison>>({
    scopeId,
    targetId: JSON.stringify(['cad-comparison', bomId, revisionId, scopeVersion, sequence]),
    enabled: !!active,
    load: async (ctx) => {
      const response = await pdmApi
        .compareCadParts(scopeId, bomId, { bomRevisionId: revisionId, rows: active!.rows }, scopeVersion, ctx)
        .catch((error: unknown) => {
          if (isStaleVersion(error) && !ctx.signal?.aborted) setRejectedVersion(scopeVersion);
          throw error;
        });
      if (!isExpected(response, bomId, revisionId, scopeVersion)) throw new ComparisonMismatch();
      return response;
    },
  });
  const comparing = query.status === 'loading' || query.status === 'refreshing';
  const result = query.status === 'ready' ? query.data : null;
  const stale = !comparing && rejectedVersion !== null && rejectedVersion >= scopeVersion;

  const denied = accessLost || [query.error, refreshQuery.error].some(isReadDenied);
  React.useLayoutEffect(() => {
    if (!denied) return;
    // 권한을 잃으면 안내만 남기고 고른 파일과 결과를 모두 지운다.
    cancelRead();
    setAccessLost(true);
    setFile(null);
    setReading(false);
    setParsed(null);
    setMapping(null);
    setPeriod(null);
    setProblem(null);
    setRequest(null);
    setRefreshWanted(false);
    onReadDenied?.();
  }, [denied, onReadDenied]);

  // 누른 버튼이 사라지거나 잠기면 초점을 결과로 옮긴다. 다른 곳을 쓰고 있으면 옮기지 않는다.
  // 비교 버튼은 끝나는 렌더에서 바로 다시 켜지므로, 잠긴 동안인 비교 중에도 확인한다.
  const outcomeKey = problem ? 'problem' : outdated ? 'outdated' : comparing ? 'comparing' : stale || query.error ? 'error' : result ? 'result' : null;
  useEffect(() => {
    const focused = document.activeElement;
    if (outcomeKey && (!focused || focused === document.body || focused.matches(':disabled'))) outcomeRef.current?.focus();
  }, [outcomeKey]);

  const choose = (next: File) => {
    cancelRead();
    setFile({ name: next.name, size: next.size });
    setReading(false);
    setParsed(null);
    setMapping(null);
    setPeriod(null);
    setRequest(null);
    setProblem(null);
    const name = next.name.toLowerCase();
    if (!FILE_TYPES.some((type) => name.endsWith(type))) return setProblem({ code: 'TYPE' });
    if (next.size > MAX_BYTES) return setProblem({ code: 'SIZE' });

    const reader = new FileReader();
    readerRef.current = reader;
    setReading(true);
    const settle = (finish: () => void) => () => {
      // 새 파일을 골랐거나 창을 닫은 뒤에 끝난 읽기는 버린다.
      if (readerRef.current !== reader) return;
      readerRef.current = null;
      setReading(false);
      finish();
    };
    reader.onerror = settle(() => setProblem({ code: 'READ' }));
    reader.onload = settle(() => {
      let text: string;
      try {
        // fatal이라 잘못된 바이트를 대체 문자로 바꾸지 않고 거절한다. 앞의 BOM은 디코더가 뺀다.
        text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(reader.result as ArrayBuffer));
      } catch {
        return setProblem({ code: 'ENCODING' });
      }
      try {
        const list = parseCadPartsList(text);
        setParsed(list);
        setMapping(list.mapping);
      } catch (error) {
        setProblem(toProblem(error));
      }
    });
    reader.readAsArrayBuffer(next);
  };

  const changeColumn = (field: keyof CadColumnMapping, index: number) => {
    setMapping((current) => current && { ...current, [field]: index });
    setProblem(null);
    setRequest(null);
  };

  const choosePeriod = (next: CadPeriodMeaning) => {
    setPeriod(next);
    setProblem(null);
    setRequest(null);
  };

  const mapped = !!parsed && !!mapping && mapping.partNumber >= 0 && mapping.quantity >= 0;
  const ambiguous = useMemo(() => (parsed && mapping ? findAmbiguousQuantity(parsed, mapping) : null), [parsed, mapping]);
  const canCompare = mapped && (!ambiguous || period !== null);
  const blocked = comparing || refreshing || stale || bomStatus !== 'ready';
  const compare = () => {
    if (!parsed || !mapping || !canCompare || blocked) return;
    setRequest(null);
    setRejectedVersion(null);
    setProblem(null);
    try {
      // 계약의 네 값만 보낸다. 파일 이름과 나머지 열은 보내지 않는다.
      const rows = mapCadPartsList(parsed, mapping, period ?? undefined).map(({ rowNumber, partNumber, quantity, unit }) => ({
        rowNumber,
        partNumber,
        quantity,
        unit,
      }));
      setSequence((current) => current + 1);
      setRequest({ version: scopeVersion, rows });
    } catch (error) {
      setProblem(toProblem(error));
    }
  };

  const revisionLabel = formatPdmRevisionLabel(revision.revisionLabel, revision.iteration);
  const refreshProblem: MessageKey | null = !refreshQuery.error
    ? null
    : refreshQuery.error instanceof ApiError && refreshQuery.error.status === 404
      ? 'cadCompare.fail.notFound'
      : 'cadCompare.refreshFailed';
  const problemText = problem && t(
    problem.code === 'QUANTITY' && ambiguous && period === 'THOUSANDS' ? 'cadCompare.bad.QUANTITY_THOUSANDS' : `cadCompare.bad.${problem.code}`,
  );

  return (
    <Modal
      open
      title={t('cadCompare.title')}
      subtitle={denied ? undefined : `${detail.rootPartNumber} · ${revisionLabel}`}
      onClose={onClose}
      closeLabel={t('cadCompare.close')}
      lang={locale}
      maxWidthClass="max-w-5xl"
      testId="cad-compare-modal"
    >
      {denied ? (
        <p role="alert" data-testid="cad-compare-denied" className="border-l-4 border-carbon-error p-3 text-sm">
          {t('cadCompare.denied')}
        </p>
      ) : (
        <>
          <section
            aria-label={t('cadCompare.target')}
            data-testid="cad-compare-target"
            className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-1.5"
          >
            <p className="text-xs text-carbon-ink-muted">{t('cadCompare.target')}</p>
            <p className="text-sm font-semibold [overflow-wrap:anywhere]">
              <span className="font-mono-num">{detail.rootPartNumber}</span> {detail.rootPartName}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <StatusBadge
                tone={lifecycleTone(revision.state)}
                label={`${t('cadCompare.revision')} ${revisionLabel} · ${t(`cadCompare.state.${revision.state}`)}`}
              />
              {revisionId !== detail.latestRevisionId && <StatusBadge tone="neutral" label={t('cadCompare.historical')} />}
              <span>{t('cadCompare.lines', { count: detail.lines.length })}</span>
            </div>
          </section>
          <p className="text-xs text-carbon-ink-muted">{t('cadCompare.readOnly')}</p>

          <section className="space-y-2" aria-labelledby="cad-compare-file-heading">
            <h3 id="cad-compare-file-heading" className="text-sm font-semibold">{t('cadCompare.fileStep')}</h3>
            <p id="cad-compare-file-guide" className="text-xs text-carbon-ink-muted">{t('cadCompare.fileGuide')}</p>
            <input
              ref={inputRef}
              type="file"
              accept={FILE_TYPES.join(',')}
              hidden
              data-testid="cad-compare-file-input"
              aria-label={t('cadCompare.fileInput')}
              onChange={(event) => {
                const next = event.target.files?.[0];
                // 같은 이름으로 고쳐 저장한 파일도 다시 고를 수 있게 비운다.
                event.target.value = '';
                if (next) choose(next);
              }}
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant={parsed ? 'tertiary' : 'primary'}
                size="sm"
                data-testid="cad-compare-file-btn"
                aria-describedby="cad-compare-file-guide"
                onClick={() => inputRef.current?.click()}
              >
                <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
                {t(file ? 'cadCompare.chooseOther' : 'cadCompare.choose')}
              </Button>
              <p role="status" className="text-xs min-w-0 [overflow-wrap:anywhere]" data-testid="cad-compare-file-name">
                {file
                  ? t('cadCompare.selected', { name: file.name, size: formatFileSize(file.size) })
                  : t('cadCompare.noFile')}
                {reading && ` ${t('cadCompare.reading')}`}
              </p>
            </div>
          </section>

          {parsed && mapping && (
            <section className="space-y-3" aria-labelledby="cad-compare-column-heading" data-testid="cad-compare-columns">
              <div>
                <h3 id="cad-compare-column-heading" className="text-sm font-semibold">{t('cadCompare.columnStep')}</h3>
                <p className="text-xs text-carbon-ink-muted">{t('cadCompare.columnGuide')}</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {COLUMN_ROLES.map((field) => (
                  <div key={field} className="min-w-0">
                    <label htmlFor={`cad-compare-${field}`} className="block text-xs font-semibold mb-1">
                      {t(`cadCompare.${field}`)}
                    </label>
                    <select
                      id={`cad-compare-${field}`}
                      data-testid={`cad-compare-${field}`}
                      className="carbon-input"
                      value={mapping[field]}
                      onChange={(event) => changeColumn(field, Number(event.target.value))}
                    >
                      <option value={-1}>{t(field === 'unit' ? 'cadCompare.noUnit' : 'cadCompare.selectColumn')}</option>
                      {parsed.headers.map((header, index) => (
                        <option key={index} value={index}>
                          {columnOption(locale, header, index, field, mapping)}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
              <p role="status" data-testid="cad-compare-roles" className="text-xs [overflow-wrap:anywhere]">
                {COLUMN_ROLES.map((role) =>
                  t('cadCompare.roleAssigned', {
                    role: t(`cadCompare.role.${role}`),
                    column: mapping[role] < 0 ? t('cadCompare.roleMissing') : columnName(locale, parsed.headers[mapping[role]], mapping[role]),
                  }),
                ).join(' · ')}
              </p>
              <FilePreview parsed={parsed} mapping={mapping} locale={locale} />
              {ambiguous && (
                <fieldset data-testid="cad-compare-period" className="border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm">
                  <legend className="sr-only">{t('cadCompare.bad.PERIOD')}</legend>
                  <p role="status" id="cad-compare-period-note">
                    {t('cadCompare.periodRow', { row: ambiguous.rowNumber, quantity: ambiguous.quantity })} {t('cadCompare.bad.PERIOD')}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                    {PERIODS.map((meaning) => (
                      <label key={meaning} className="inline-flex items-center gap-2">
                        <input
                          type="radio"
                          name="cad-compare-period"
                          checked={period === meaning}
                          onChange={() => choosePeriod(meaning)}
                        />
                        {t(`cadCompare.period.${meaning}`, {
                          quantity: ambiguous.quantity,
                          value: meaning === 'DECIMAL' ? ambiguous.quantity.replace(/\.?0+$/, '') : ambiguous.quantity.replace('.', ''),
                        })}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  size="md"
                  data-testid="cad-compare-run"
                  disabled={!canCompare || blocked}
                  aria-describedby={!mapped ? 'cad-compare-map-first' : !canCompare ? 'cad-compare-period-note' : stale ? 'cad-compare-stale-note' : undefined}
                  onClick={compare}
                >
                  <GitCompare className="w-4 h-4" aria-hidden="true" />
                  {t(result ? 'cadCompare.compareAgain' : 'cadCompare.compare')}
                </Button>
                {!mapped && <p id="cad-compare-map-first" className="text-xs">{t('cadCompare.mapFirst')}</p>}
              </div>
            </section>
          )}

          <div
            ref={outcomeRef}
            tabIndex={-1}
            role="group"
            aria-label={t('cadCompare.resultStep')}
            className="space-y-3 focus:outline-none"
            data-testid="cad-compare-outcome"
          >
            {problem && problemText && (
              <div role="alert" data-testid="cad-compare-problem" className="border border-carbon-error border-l-4 p-3 text-sm space-y-1">
                <p className="font-medium text-carbon-error">
                  {problem.rowNumber ? t('cadCompare.atRow', { row: problem.rowNumber, message: problemText }) : problemText}
                </p>
                <p className="text-xs">{t('cadCompare.fixFile')}</p>
              </div>
            )}
            {outdated && (
              <p role="status" data-testid="cad-compare-outdated" className="border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm">
                {t('cadCompare.outdated', { revision: revisionLabel, version: scopeVersion })}
                {refreshed && ` ${t('cadCompare.screenBehind')}`}
              </p>
            )}
            {comparing && <LoadingState label={t('cadCompare.comparing')} />}
            {query.error != null && !isStaleVersion(query.error) && !comparing && (
              <Failure error={query.error} rows={active?.rows ?? []} locale={locale} onRetry={() => void query.reload()} />
            )}
            {/* 낡은 버전은 자동으로 다시 보내지 않는다. 같은 개정을 다시 조회해 버전이 바뀌면 사용자가 비교를 새로 누른다. */}
            {stale && (
              <div
                role="alert"
                data-testid="cad-compare-stale"
                className="border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm space-y-2"
              >
                <p id="cad-compare-stale-note">{t('cadCompare.stale', { revision: revisionLabel, version: scopeVersion })}</p>
                {refreshProblem && !refreshing && (
                  <p data-testid="cad-compare-refresh-failed">{t(refreshProblem, { revision: revisionLabel })}</p>
                )}
                <Button
                  variant="tertiary"
                  size="sm"
                  data-testid="cad-compare-refresh"
                  aria-disabled={refreshing}
                  onClick={refresh}
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  {t(refreshing ? 'cadCompare.reloading' : 'cadCompare.refresh')}
                </Button>
              </div>
            )}
            {bomStatus === 'error' && (
              <div
                role="alert"
                data-testid="cad-compare-screen-error"
                className="border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm space-y-2"
              >
                <p>{t('cadCompare.reloadFailed')}</p>
                <Button variant="tertiary" size="sm" data-testid="cad-compare-reload" onClick={onReload}>
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('cadCompare.reload')}
                </Button>
              </div>
            )}
            {result && (
              <ComparisonResult key={sequence} comparison={result.item} lines={detail.lines} locale={locale} />
            )}
          </div>
        </>
      )}
    </Modal>
  );
};

/** 열 이름이 비었거나 겹쳐도 구분되도록 원본 파일의 열 번호를 언제나 앞에 적는다. */
const columnName = (locale: Locale, header: string, index: number) =>
  translate(locale, 'cadCompare.column', { column: index + 1, name: header.trim() || translate(locale, 'cadCompare.unnamed') });

/** 다른 항목이 이미 쓰는 열이면 선택지에 그 항목을 함께 적는다. */
const columnOption = (locale: Locale, header: string, index: number, field: keyof CadColumnMapping, mapping: CadColumnMapping) => {
  const column = columnName(locale, header, index);
  const used = COLUMN_ROLES.filter((role) => role !== field && mapping[role] === index);
  if (used.length === 0) return column;
  return translate(locale, 'cadCompare.columnUsed', {
    column,
    role: used.map((role) => translate(locale, `cadCompare.role.${role}`)).join(', '),
  });
};

/** 미리보기에서 빠진 열 번호를 `11–23, 25`처럼 적는다. */
const omittedColumns = (columns: number[], count: number) => {
  const ranges: string[] = [];
  let next = 0;
  for (const shown of [...columns, count]) {
    if (shown > next) ranges.push(shown - next === 1 ? `${shown}` : `${next + 1}–${shown}`);
    next = shown + 1;
  }
  return ranges.join(', ');
};

const FilePreview: React.FC<{ parsed: ParsedList; mapping: CadColumnMapping; locale: Locale }> = ({ parsed, mapping, locale }) => {
  const mapped = [mapping.partNumber, mapping.quantity, mapping.unit];
  const columns = parsed.headers.map((_, index) => index).filter((index) => index < PREVIEW_COLUMNS || mapped.includes(index));
  const omitted = omittedColumns(columns, parsed.headers.length);
  const rows = parsed.rows.slice(0, PREVIEW_ROWS);
  const cellClass = (index: number) =>
    `p-2 align-top min-w-[6rem] max-w-[18rem] [overflow-wrap:anywhere] ${mapped.includes(index) ? 'bg-carbon-selected font-semibold' : ''}`;
  return (
    <div className="space-y-1" data-testid="cad-compare-preview">
      <TableScroll label={translate(locale, 'cadCompare.preview')} className="max-h-64 overflow-y-auto border border-carbon-hairline">
        <table className="w-full text-xs">
          <caption className="sr-only">{translate(locale, 'cadCompare.preview')}</caption>
          <thead className="bg-carbon-surface-2 text-left">
            <tr>
              <th scope="col" className="p-2">{translate(locale, 'cadCompare.row')}</th>
              {columns.map((index) => (
                <th key={index} scope="col" data-testid={`cad-compare-preview-column-${index + 1}`} className="p-2 align-top min-w-[6rem] max-w-[18rem]">
                  <span className="block font-mono-num font-normal whitespace-nowrap">
                    {translate(locale, 'cadCompare.columnNumber', { column: index + 1 })}
                  </span>{' '}
                  <span className="block [overflow-wrap:anywhere]">
                    {parsed.headers[index].trim() || translate(locale, 'cadCompare.unnamed')}
                  </span>{' '}
                  {/* 고른 열은 색뿐 아니라 글자로도 알린다. 두 항목이 같은 열을 가리키면 둘 다 적는다. */}
                  {COLUMN_ROLES.filter((role) => mapping[role] === index).map((role) => (
                    <span
                      key={role}
                      data-testid={`cad-compare-role-${role}`}
                      className="mt-1 mr-1 inline-block border border-carbon-ink bg-carbon-canvas px-1.5 py-0.5 text-carbon-ink whitespace-nowrap"
                    >
                      {translate(locale, `cadCompare.role.${role}`)}
                    </span>
                  ))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-carbon-hairline">
            {rows.map((row) => (
              <tr key={row.rowNumber}>
                <th scope="row" className="p-2 text-left align-top font-normal font-mono-num">{row.rowNumber}</th>
                {columns.map((index) => (
                  <td key={index} className={cellClass(index)}>{row.cells[index] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <p className="text-xs text-carbon-ink-muted">
        {translate(locale, 'cadCompare.previewCount', {
          rows: rows.length,
          total: parsed.rows.length,
          columns: columns.length,
          allColumns: parsed.headers.length,
        })}
      </p>
      {omitted && (
        <p className="text-xs text-carbon-ink-muted" data-testid="cad-compare-preview-omitted">
          {translate(locale, 'cadCompare.previewOmitted', { columns: omitted })}
        </p>
      )}
    </div>
  );
};

const failureKey = (error: unknown): MessageKey => {
  if (error instanceof ComparisonMismatch) return 'cadCompare.fail.mismatch';
  if (!(error instanceof ApiError)) return 'cadCompare.fail.server';
  if (error.status === 0) return 'cadCompare.fail.network';
  if (error.status === 404) return 'cadCompare.fail.notFound';
  return [400, 413, 422].includes(error.status) ? 'cadCompare.fail.rejected' : 'cadCompare.fail.server';
};

/** 서버가 `rows[0].quantity`처럼 가리키는 칸. 파서와 같은 규칙이라 같은 안내를 현재 언어로 보여 준다. */
const FIELD_PROBLEMS: Record<string, MessageKey> = {
  partNumber: 'cadCompare.bad.PART_NUMBER',
  quantity: 'cadCompare.bad.QUANTITY',
  unit: 'cadCompare.bad.UNIT',
};

const Failure: React.FC<{ error: unknown; rows: CadComparisonRow[]; locale: Locale; onRetry: () => void }> = ({
  error,
  rows,
  locale,
  onRetry,
}) => {
  const key = failureKey(error);
  const api = error instanceof ApiError ? error : null;
  const rejected = key === 'cadCompare.fail.rejected';
  const violations = rejected && api ? api.violations : [];
  // 서버의 rows[index]는 0부터 센 요청 배열의 위치다. 사용자가 찾을 수 있게 원본 파일의 행 번호로 바꾼다.
  const describe = (field: string | undefined, message: string) => {
    const [, index, name = ''] = /^rows\[(\d+)\](?:\.(\w+))?$/.exec(field ?? '') ?? [];
    const row = index === undefined ? undefined : rows[Number(index)]?.rowNumber;
    if (row === undefined) return message;
    const known = FIELD_PROBLEMS[name];
    return translate(locale, 'cadCompare.atRow', {
      row,
      // 서버 문구에 이미 있는 같은 행 번호는 두 번 적지 않는다.
      message: known ? translate(locale, known) : message.replace(`CAD ${row}행: `, ''),
    });
  };
  return (
    <div role="alert" data-testid="cad-compare-failure" className="border border-carbon-error border-l-4 p-3 text-sm space-y-2">
      <p className="font-medium text-carbon-error">{translate(locale, key)}</p>
      {rejected && api && violations.length === 0 && <p lang={authMessageLang(api.message)}>{api.message}</p>}
      {violations.length > 0 && (
        <ul className="list-disc pl-5 text-xs space-y-1">
          {violations.slice(0, MAX_VIOLATIONS).map((violation, index) => {
            const text = describe(violation.field, violation.message);
            return <li key={index} lang={authMessageLang(text)}>{text}</li>;
          })}
          {violations.length > MAX_VIOLATIONS && (
            <li>{translate(locale, 'cadCompare.moreProblems', { count: violations.length - MAX_VIOLATIONS })}</li>
          )}
        </ul>
      )}
      {api?.traceId && <p className="text-xs text-carbon-ink-muted font-mono-num">traceId: {api.traceId}</p>}
      {!rejected && (
        <Button variant="tertiary" size="sm" data-testid="cad-compare-retry" onClick={onRetry}>
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          {translate(locale, 'cadCompare.retry')}
        </Button>
      )}
    </div>
  );
};

type ResultFilter = 'ALL' | 'DIFFERENCES' | CadComparisonStatus;

const ComparisonResult: React.FC<{ comparison: CadComparison; lines: BomLineView[]; locale: Locale }> = ({
  comparison,
  lines,
  locale,
}) => {
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params);
  const groups = comparison.rows;
  const [filter, setFilter] = useState<ResultFilter>('DIFFERENCES');
  const [search, setSearch] = useState('');
  const { listRef, visibleCount, showMore, reset } = useVisibleRows<HTMLUListElement>();

  const counts = useMemo(() => {
    const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<CadComparisonStatus, number>;
    for (const group of groups) byStatus[group.status] += 1;
    return { ...byStatus, ALL: groups.length, DIFFERENCES: groups.length - byStatus.MATCH };
  }, [groups]);
  const unchecked = useMemo(() => groups.filter(isUnitUnchecked).length, [groups]);
  const lineByKey = useMemo(() => new Map(lines.map((line) => [line.lineKey, line])), [lines]);

  const needle = search.trim().toUpperCase();
  const matching = groups.filter(
    (group) =>
      (filter === 'ALL' || (filter === 'DIFFERENCES' ? group.status !== 'MATCH' : group.status === filter)) &&
      (!needle ||
        [group.partNumber, ...group.cad.map((row) => row.partNumber)].some((number) => number?.toUpperCase().includes(needle))),
  );
  const visible = matching.slice(0, visibleCount);
  const clean = counts.DIFFERENCES === 0 && filter === 'DIFFERENCES' && !needle;
  const choose = (next: ResultFilter) => {
    setFilter(next);
    reset();
  };

  return (
    <section className="space-y-3" aria-labelledby="cad-compare-result-heading" data-testid="cad-compare-result">
      <div>
        <h3 id="cad-compare-result-heading" className="text-sm font-semibold">{t('cadCompare.resultStep')}</h3>
        <p role="status" className="text-sm" data-testid="cad-compare-summary">
          {t('cadCompare.summary', { total: counts.ALL, differences: counts.DIFFERENCES, matches: counts.MATCH })}
        </p>
      </div>
      {unchecked > 0 && (
        <p data-testid="cad-compare-unit-caution" className="border-l-4 border-carbon-warning bg-carbon-surface-1 p-3 text-sm">
          {t('cadCompare.unchecked', { count: unchecked })}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <div role="group" aria-label={t('cadCompare.filters')} className="flex flex-wrap gap-1.5">
          {(['DIFFERENCES', 'ALL', ...STATUSES] as const).map((value) => (
            <Button
              key={value}
              size="sm"
              variant={filter === value ? 'secondary' : 'tertiary'}
              aria-pressed={filter === value}
              data-testid={`cad-compare-filter-${value}`}
              onClick={() => choose(value)}
            >
              {t(value === 'ALL' || value === 'DIFFERENCES' ? `cadCompare.filter.${value}` : `cadCompare.status.${value}`)}{' '}
              <span className="font-mono-num">{counts[value]}</span>
            </Button>
          ))}
        </div>
        <div className="w-full sm:w-56">
          <label htmlFor="cad-compare-search" className="block text-xs mb-1">{t('cadCompare.search')}</label>
          <input
            id="cad-compare-search"
            data-testid="cad-compare-search"
            className="carbon-input"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              reset();
            }}
          />
        </div>
      </div>

      {matching.length === 0 ? (
        <EmptyState
          title={t(clean ? 'cadCompare.noDifferences' : 'cadCompare.noResults')}
          description={clean && unchecked === 0 ? t('cadCompare.noDifferencesNote') : undefined}
          action={
            <Button
              variant="tertiary"
              size="sm"
              data-testid="cad-compare-show-all"
              onClick={() => {
                setSearch('');
                choose('ALL');
              }}
            >
              {t('cadCompare.showAll')}
            </Button>
          }
        />
      ) : (
        <ul ref={listRef} className="border border-carbon-hairline divide-y divide-carbon-hairline" data-testid="cad-compare-groups">
          {visible.map((group) => (
            <ComparisonGroup key={group.partNumber} group={group} lineByKey={lineByKey} locale={locale} />
          ))}
        </ul>
      )}
      <MoreRows total={matching.length} shown={visible.length} locale={locale} onMore={showMore} testId="cad-compare-more" />
    </section>
  );
};

const MoreRows: React.FC<{
  total: number;
  shown: number;
  locale: Locale;
  onMore: (event: React.MouseEvent<HTMLButtonElement>) => void;
  testId: string;
}> = ({ total, shown, locale, onMore, testId }) =>
  total <= shown ? null : (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-carbon-ink-muted">{translate(locale, 'cadCompare.shown', { total, shown })}</p>
      <Button variant="tertiary" size="sm" data-testid={testId} onClick={onMore}>
        {translate(locale, 'cadCompare.more', { count: total - shown })}
      </Button>
    </div>
  );

/** 응답에 값이 없으면 추측하거나 최신 개정으로 채우지 않고 확인할 수 없다고 적는다. */
const ebomReferences = (row: CadComparisonEbomLine, groupPartNumber: string, locale: Locale): string[] => {
  const unavailable = translate(locale, 'cadCompare.unavailable');
  const hasRevision = !!row.childPartRevisionLabel && Number.isInteger(row.childPartIteration);
  return [
    translate(locale, 'cadCompare.ebomLine', { order: Number.isInteger(row.sortNo) ? row.sortNo : unavailable }),
    translate(locale, 'cadCompare.ebomKey', { key: row.lineKey || unavailable }),
    translate(locale, 'cadCompare.childRevision', {
      revision: hasRevision ? formatPdmRevisionLabel(row.childPartRevisionLabel, row.childPartIteration) : unavailable,
    }),
    ...(row.partNumber && row.partNumber !== groupPartNumber
      ? [translate(locale, 'cadCompare.original', { partNumber: row.partNumber })]
      : []),
    ...(row.note === null || row.note === '' ? [] : [translate(locale, 'cadCompare.lineNote', { note: row.note ?? unavailable })]),
  ];
};

const ComparisonGroup: React.FC<{
  group: CadComparisonGroup;
  lineByKey: Map<string, BomLineView>;
  locale: Locale;
}> = ({ group, lineByKey, locale }) => {
  const { partNumber, status } = group;
  const name = group.ebom.map((row) => lineByKey.get(row.lineKey)?.childPartName).find(Boolean);
  const respelled = [...group.cad, ...group.ebom].some((row) => !!row.partNumber && row.partNumber.trim() !== partNumber);
  const note: MessageKey | null =
    status === 'DUPLICATE' ? 'cadCompare.duplicateNote' : status === 'UNIT_DIFFERENCE' ? 'cadCompare.unitNote' : null;
  return (
    <li
      tabIndex={-1}
      data-testid="cad-compare-group"
      data-status={status}
      className="scroll-mt-16 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-carbon-focus grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3 p-3 text-xs"
    >
      <div className="min-w-0 space-y-1.5">
        <p className="[overflow-wrap:anywhere]">
          <span className="font-mono-num text-sm font-semibold whitespace-pre-wrap">{partNumber}</span>
          {name && <span className="block text-carbon-ink-muted">{name}</span>}
        </p>
        <div className="flex flex-wrap gap-1.5">
          <StatusBadge tone={STATUS_TONES[status]} label={translate(locale, `cadCompare.status.${status}`)} />
          {isUnitUnchecked(group) && (
            <StatusBadge tone="neutral" iconType="info" label={translate(locale, 'cadCompare.unitUnchecked')} />
          )}
        </div>
        {note && <p>{translate(locale, note)}</p>}
        {respelled && <p data-testid="cad-compare-spelling">{translate(locale, 'cadCompare.spellingNote')}</p>}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
        <SourceRows
          title={translate(locale, 'cadCompare.cad')}
          locale={locale}
          rows={group.cad.map((row) => ({
            ...row,
            references: [
              translate(locale, 'cadCompare.cadRow', { row: row.rowNumber }),
              translate(locale, 'cadCompare.original', { partNumber: row.partNumber || translate(locale, 'cadCompare.unavailable') }),
            ],
          }))}
        />
        <SourceRows
          title={translate(locale, 'cadCompare.ebom')}
          locale={locale}
          rows={group.ebom.map((row) => ({ ...row, references: ebomReferences(row, partNumber, locale) }))}
        />
      </div>
    </li>
  );
};

/** 한쪽의 원래 행. 중복 품번 하나에 행이 몰려도 나눠서 펼친다. */
const SourceRows: React.FC<{
  title: string;
  locale: Locale;
  /** references는 원본 위치를 가리키는 줄들이다. 첫 줄이 기본이고 나머지는 같은 값의 행을 구분한다. */
  rows: Array<{ references: string[]; quantity: string; unit: string | null }>;
}> = ({ title, locale, rows }) => {
  const { listRef, visibleCount, showMore } = useVisibleRows<HTMLUListElement>();
  const visible = rows.slice(0, visibleCount);
  return (
    <div className="min-w-0 border border-carbon-hairline bg-carbon-surface-1 p-2 space-y-1">
      <p className="text-carbon-ink-muted">{title}</p>
      {rows.length === 0 ? (
        <p>{translate(locale, 'cadCompare.absent')}</p>
      ) : (
        <ul ref={listRef} aria-label={title} className="divide-y divide-carbon-hairline">
          {visible.map((row, index) => (
            <li key={index} tabIndex={-1} className="flex flex-wrap justify-between gap-x-3 py-1 [overflow-wrap:anywhere]">
              <span className="text-carbon-ink-muted min-w-0">
                {row.references.map((reference, line) => (
                  <span key={line} className="block whitespace-pre-wrap">{reference}</span>
                ))}
              </span>
              <span className="font-mono-num font-semibold min-w-0">
                {row.quantity} {row.unit ?? '—'}
              </span>
            </li>
          ))}
        </ul>
      )}
      <MoreRows total={rows.length} shown={visible.length} locale={locale} onMore={showMore} testId="cad-compare-more-rows" />
    </div>
  );
};
