import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { ApiError } from '../../api/client';
import {
  DATE_PATTERNS,
  NUMBERING_TARGETS,
  numberingApi,
  previewNumber,
  SEPARATORS,
  type DatePattern,
  type NumberingRule,
  type NumberingRuleInput,
  type NumberingTarget,
} from '../../api/numbering';
import { pdmApi } from '../../api/pdm';
import { Button, EmptyState, ErrorBanner, LoadingState, Modal, TableScroll } from '../../components/CarbonUI';
import { useScopedMutation, useScopedQuery } from '../../hooks';
import { useI18n, type I18nContextValue, type MessageKey } from '../../i18n/I18nContext';
import { isStaleVersion } from '../pdm/common/pdmHelpers';
import { useForbidden } from './useForbidden';

type Translate = I18nContextValue['t'];

/** 입력칸의 값. 숫자도 사용자가 친 그대로 둔다. */
interface Values {
  prefix: string;
  datePattern: DatePattern;
  separator: string;
  seqDigits: string;
  startValue: string;
  active: boolean;
}
type Field = keyof Values;
const FIELDS: Field[] = ['prefix', 'datePattern', 'separator', 'seqDigits', 'startValue', 'active'];
const FIELD_KEYS: Record<Field, MessageKey> = {
  prefix: 'numbering.prefix',
  datePattern: 'numbering.date',
  separator: 'numbering.separator',
  seqDigits: 'numbering.digits',
  startValue: 'numbering.start',
  active: 'numbering.status',
};
const NEW_RULE: Values = { prefix: '', datePattern: 'NONE', separator: '-', seqDigits: '4', startValue: '1', active: true };

type Write =
  | { kind: 'create'; targetType: NumberingTarget; scopeId: string | null; body: NumberingRuleInput }
  | { kind: 'update'; id: string; body: NumberingRuleInput };

const valuesOf = (rule: NumberingRule): Values => ({
  prefix: rule.prefix,
  datePattern: rule.datePattern,
  separator: rule.separator,
  seqDigits: String(rule.seqDigits),
  startValue: String(rule.startValue),
  active: rule.active,
});

/** 서버의 저장 규칙과 같다. 통과하면 보낼 값을, 아니면 안내 문구를 돌려준다. */
function parse(values: Values, t: Translate): NumberingRuleInput | string {
  const prefix = values.prefix.trim();
  if (!/^[A-Z0-9][A-Z0-9._-]{0,19}$/.test(prefix)) return t('numbering.error.prefix');
  if (!/^[1-9]$/.test(values.seqDigits.trim())) return t('numbering.error.digits');
  const seqDigits = Number(values.seqDigits);
  const max = 10 ** seqDigits - 1;
  const startValue = Number(values.startValue);
  if (!/^\d{1,15}$/.test(values.startValue.trim()) || startValue < 1 || startValue > max) return t('numbering.error.start', { max });
  return { prefix, datePattern: values.datePattern, separator: values.separator, seqDigits, startValue, active: values.active };
}

/** 보내기 전에 막은 저장. 서버가 답한 409와 구별한다. */
const NOT_SENT = 'NOT_SENT';

/** 규칙마다 보낼 수 있는 가장 낮은 버전. 거절되었거나 뒤처진 것으로 확인된 버전은 이보다 낮다. */
type MinVersions = Record<string, number>;

function raise(min: MinVersions, id: string, version: number): void {
  if (Number.isSafeInteger(version) && version > (min[id] ?? 0)) min[id] = version;
}

const isSendable = (min: MinVersions, id: string, version: number) => Number.isSafeInteger(version) && version >= (min[id] ?? 0);

function errorText(error: unknown, t: Translate, write = false): string | null {
  if (!error) return null;
  if (error === NOT_SENT) return t('numbering.error.notSent');
  if (!(error instanceof ApiError)) return t('numbering.error.failed', { status: '-', trace: '-' });
  if (error.status === 0) return t(write ? 'numbering.error.unknown' : 'numbering.error.network');
  switch (error.code) {
    case 'STALE_VERSION':
      return t('numbering.error.stale');
    case 'DUPLICATE':
      return t('numbering.error.duplicate');
    case 'LOCK_CONFLICT':
      return t('numbering.error.busy');
    case 'NOT_FOUND':
      return t('numbering.error.notFound');
    case 'INVALID_INPUT':
      return t('numbering.error.invalid');
    default:
      return t('numbering.error.failed', { status: error.status, trace: error.traceId || '-' });
  }
}

function display(field: Field, values: Values, t: Translate): string {
  if (field === 'datePattern') return t(`numbering.date.${values.datePattern}`);
  if (field === 'separator') return values.separator || t('numbering.separator.none');
  if (field === 'active') return t(values.active ? 'numbering.active' : 'numbering.inactive');
  return values[field];
}

export const AdminNumberingPage: React.FC<{ onForbidden: () => void }> = ({ onForbidden }) => {
  const { locale, t } = useI18n();
  /** `base`가 null이면 추가다. 규칙과 업무일은 같은 응답의 값이며, 이 창에서 최신 상태를 부를 때만 함께 바꾼다. */
  const [editor, setEditor] = useState<{ base: NumberingRule | null; businessDate: string } | null>(null);
  const [latestWanted, setLatestWanted] = useState(false);
  /** 조회는 됐지만 응답에 이 창의 규칙이나 업무일이 없을 때의 안내. */
  const [latestFault, setLatestFault] = useState<MessageKey | null>(null);
  const [notice, setNotice] = useState<MessageKey | null>(null);
  /**
   * 지금 열린 창이 명시적으로 부른 조회가 있는지. 창을 열거나 닫으면 바로 버린다.
   * 닫기가 아직 반영되지 않은 채 아래 effect가 먼저 돌 수 있어 상태가 아니라 ref로 둔다.
   */
  const latestRequested = useRef(false);
  /** 창을 닫거나 다시 열어도 버리지 않는다. */
  const minVersions = useRef<MinVersions>({});
  const [notSent, setNotSent] = useState(false);

  const rulesQuery = useScopedQuery({ scopeId: null, targetId: 'admin-numbering-rules', load: numberingApi.rules });
  const scopesQuery = useScopedQuery({ scopeId: null, targetId: 'admin-numbering-scopes', load: (ctx) => pdmApi.listScopes(ctx) });
  const write = useScopedMutation<Write, NumberingRule>({
    scopeId: null,
    targetId: 'admin-numbering-write',
    send: (input, version, ctx) =>
      input.kind === 'create'
        ? numberingApi.create(input.targetType, input.scopeId, input.body, ctx)
        : numberingApi.update(input.id, input.body, version, ctx),
  });
  useForbidden(onForbidden, rulesQuery.error, write.error);
  const { clearError } = write;
  const writeError = notSent ? NOT_SENT : write.error;
  const dismissError = () => {
    setNotSent(false);
    clearError();
  };

  const rules = rulesQuery.data?.items;
  const businessDate = rulesQuery.data?.businessDate;
  const scopes = scopesQuery.data?.items ?? [];
  const scopeName = (id: string | null) => {
    if (id === null) return t('numbering.global');
    const scope = scopes.find((s) => s.id === id);
    return scope ? `${scope.name} (${scope.code})` : t('numbering.unknownScope', { id });
  };
  const nameOf = (rule: NumberingRule) =>
    t('numbering.ruleName', { target: t(`numbering.target.${rule.targetType}`), scope: scopeName(rule.scopeId) });

  // 화면에 새 목록이 보이는 시점부터 그보다 낮은 버전을 막는다.
  useLayoutEffect(() => {
    rules?.forEach((rule) => raise(minVersions.current, rule.id, rule.version));
  }, [rules]);

  // 최신 상태를 부른 조회가 끝나면 창의 바탕값, 버전과 업무일만 바꾼다. 고친 값은 창이 들고 있다.
  useEffect(() => {
    if (!latestWanted || !latestRequested.current || rulesQuery.status !== 'ready') return;
    setLatestWanted(false);
    const base = rules?.find((r) => r.id === editor?.base?.id);
    // 기준으로 쓸 수 없는 응답이면 충돌을 풀지 않고 다시 읽게 한다.
    if (!base || !businessDate) {
      setLatestFault(base ? 'numbering.error.failed' : 'numbering.error.notFound');
      return;
    }
    const sendable = isSendable(minVersions.current, base.id, base.version);
    // 먼저 쌓인 닫기나 다른 행 열기를 덮지 않는다. 버전이 그대로여도 업무일과 순번은 새 응답의 값을 함께 쓴다.
    if (sendable || base.version === editor?.base?.version) {
      setEditor((prev) => (prev?.base?.id === base.id ? { base, businessDate } : prev));
    }
    // 이미 낡은 것으로 확인된 버전이면 충돌을 풀지 않는다.
    if (!sendable) {
      setLatestFault('numbering.error.failed');
      return;
    }
    setNotSent(false);
    clearError();
  }, [latestWanted, rulesQuery.status, rules, businessDate, editor, clearError]);

  const open = (base: NumberingRule | null) => {
    if (write.pending || !businessDate) return;
    latestRequested.current = false;
    setNotice(null);
    setLatestWanted(false);
    setLatestFault(null);
    dismissError();
    setEditor({ base, businessDate });
  };
  const close = () => {
    if (write.pending) return;
    latestRequested.current = false;
    setEditor(null);
    setLatestWanted(false);
    setLatestFault(null);
    dismissError();
  };
  const save = async (input: Write, version: number, done: MessageKey) => {
    if (write.pending) return;
    setNotice(null);
    if (input.kind === 'update' && !isSendable(minVersions.current, input.id, version)) {
      clearError();
      setNotSent(true);
      return;
    }
    setNotSent(false);
    const outcome = await write.run(input, version);
    if (outcome.kind === 'failed' && input.kind === 'update' && isStaleVersion(outcome.error)) {
      raise(minVersions.current, input.id, version + 1);
    }
    if (outcome.kind === 'applied') {
      // 응답에 업무일이 없어 규칙을 목록에 섞지 않고 버전만 기억한다.
      raise(minVersions.current, outcome.result.id, outcome.result.version);
      setEditor(null);
      setNotice(done);
    }
    // 충돌이나 결과를 모르는 실패도 목록에서 바로 확인할 수 있게 한다.
    if (outcome.kind === 'applied' || outcome.kind === 'failed') void rulesQuery.reload();
  };
  const toggle = (rule: NumberingRule) => {
    const { prefix, datePattern, separator, seqDigits, startValue } = rule;
    const body = { prefix, datePattern, separator, seqDigits, startValue, active: !rule.active };
    void save({ kind: 'update', id: rule.id, body }, rule.version, rule.active ? 'numbering.deactivated' : 'numbering.activated');
  };

  return (
    <div lang={locale} className="space-y-4" data-testid="admin-numbering-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0 max-w-3xl">
          <h2 className="text-base font-semibold text-carbon-ink">{t('numbering.title')}</h2>
          <p className="text-xs text-carbon-ink-muted">{t('numbering.intro')}</p>
          {rulesQuery.data && (
            <p className="text-xs text-carbon-ink-muted">{t('numbering.today', { date: rulesQuery.data.businessDate })}</p>
          )}
        </div>
        <Button size="sm" data-testid="numbering-create-btn" disabled={!rules} onClick={() => open(null)}>
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          {t('numbering.add')}
        </Button>
      </div>

      <div role="status" data-testid="numbering-notice">
        {notice && <p className="border border-carbon-success border-l-4 bg-carbon-canvas p-3 text-sm text-carbon-ink">{t(notice)}</p>}
      </div>
      {!editor && <ErrorBanner error={errorText(writeError, t, true)} onDismiss={dismissError} dismissLabel={t('numbering.dismiss')} />}
      {(rulesQuery.error !== null || (notSent && !editor)) && (
        <div className="space-y-2">
          <ErrorBanner error={errorText(rulesQuery.error, t)} />
          <Button
            variant="tertiary"
            size="sm"
            data-testid="numbering-retry"
            onClick={() => {
              setNotSent(false);
              void rulesQuery.reload();
            }}
          >
            {t('numbering.reload')}
          </Button>
        </div>
      )}
      {scopesQuery.error !== null && (
        <div className="space-y-2">
          <p className="text-xs text-carbon-ink">{t('numbering.scopesFailed')}</p>
          <Button variant="tertiary" size="sm" data-testid="numbering-scopes-retry" onClick={() => void scopesQuery.reload()}>
            {t('numbering.scopesReload')}
          </Button>
        </div>
      )}

      {!rules ? (
        rulesQuery.status === 'loading' && <LoadingState label={t('numbering.loading')} />
      ) : rules.length === 0 ? (
        <EmptyState title={t('numbering.empty')} description={t('numbering.emptyHelp')} />
      ) : (
        <TableScroll label={t('numbering.table')} className="border border-carbon-hairline bg-carbon-canvas">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="bg-carbon-surface-1 border-b border-carbon-hairline text-xs text-carbon-ink-muted whitespace-nowrap">
                <th className="py-2.5 px-4 font-semibold">{t('numbering.target')}</th>
                <th className="py-2.5 px-4 font-semibold">{t('numbering.scope')}</th>
                <th className="py-2.5 px-4 font-semibold">{t('numbering.next')}</th>
                <th className="py-2.5 px-4 font-semibold">{t('numbering.start')}</th>
                <th className="py-2.5 px-4 font-semibold">{t('numbering.status')}</th>
                <th className="py-2.5 px-4 font-semibold text-right">{t('numbering.manage')}</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => {
                const toggleLabel = t(rule.active ? 'numbering.deactivate' : 'numbering.activate');
                return (
                  <tr key={rule.id} className="border-b border-carbon-hairline" data-testid={`numbering-row-${rule.id}`}>
                    <td className="py-3 px-4 whitespace-nowrap">{t(`numbering.target.${rule.targetType}`)}</td>
                    <td className="cell-name py-3 px-4">{scopeName(rule.scopeId)}</td>
                    <td className="cell-number py-3 px-4 font-mono-num text-xs">
                      {rule.nextNumber ?? <span className="font-sans text-carbon-error">{t('numbering.exhausted')}</span>}
                    </td>
                    <td className="py-3 px-4 font-mono-num text-xs">{rule.startValue}</td>
                    <td className="py-3 px-4 whitespace-nowrap">{t(rule.active ? 'numbering.active' : 'numbering.inactive')}</td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={t('numbering.action', { rule: nameOf(rule), action: t('numbering.edit') })}
                          data-testid={`numbering-edit-${rule.id}`}
                          onClick={() => open(rule)}
                        >
                          {t('numbering.edit')}
                        </Button>
                        <Button
                          variant="tertiary"
                          size="sm"
                          // disabled로 막으면 저장하는 동안 키보드 초점을 잃는다.
                          aria-disabled={write.pending}
                          aria-label={t('numbering.action', { rule: nameOf(rule), action: toggleLabel })}
                          data-testid={`numbering-toggle-${rule.id}`}
                          onClick={() => toggle(rule)}
                        >
                          {toggleLabel}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}

      {editor && rulesQuery.data && (
        <RuleEditorModal
          base={editor.base}
          businessDate={editor.businessDate}
          scopes={scopes.map((s) => ({ id: s.id, label: scopeName(s.id) }))}
          scopeName={scopeName}
          pending={write.pending}
          error={writeError}
          loadingLatest={latestWanted && rulesQuery.status !== 'error'}
          latestError={latestWanted ? errorText(rulesQuery.error, t) : latestFault && t(latestFault, { status: '-', trace: '-' })}
          onLoadLatest={() => {
            latestRequested.current = true;
            setLatestFault(null);
            setLatestWanted(true);
            void rulesQuery.reload();
          }}
          onSave={(input) => void save(input, editor.base?.version ?? 0, editor.base ? 'numbering.updated' : 'numbering.created')}
          onClose={close}
        />
      )}
    </div>
  );
};

type Selected = { field: HTMLInputElement; value: string; start: number; end: number; direction: HTMLInputElement['selectionDirection'] } | null;

/**
 * 최신 값이 들어와 초점이 있는 칸의 값이 바뀌면 브라우저가 선택을 푼다. 그때 바뀌기 직전의 선택이나 커서를 되살린다.
 * 전체 선택은 새 값 전체로, 나머지는 새 길이 안의 같은 구간으로 둔다. 초점은 옮기지 않는다.
 * 훅에는 바뀌기 직전 시점이 없어 클래스로 둔다.
 */
class KeepSelection extends React.Component<{ children: React.ReactNode }> {
  getSnapshotBeforeUpdate(): Selected {
    const field = document.activeElement;
    // 체크박스처럼 글자 선택이 없는 칸은 null이다.
    if (!(field instanceof HTMLInputElement) || field.selectionStart === null || field.selectionEnd === null) return null;
    return { field, value: field.value, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
  }

  componentDidUpdate(_props: unknown, _state: unknown, selected: Selected) {
    if (!selected || selected.field !== document.activeElement || selected.field.value === selected.value) return;
    const { field, value, start, end, direction } = selected;
    const length = field.value.length;
    const whole = value !== '' && start === 0 && end === value.length;
    field.setSelectionRange(Math.min(start, length), whole ? length : Math.min(end, length), direction ?? undefined);
  }

  render() {
    return this.props.children;
  }
}

const RuleEditorModal: React.FC<{
  base: NumberingRule | null;
  businessDate: string;
  scopes: Array<{ id: string; label: string }>;
  scopeName: (id: string | null) => string;
  pending: boolean;
  error: unknown;
  loadingLatest: boolean;
  latestError: string | null;
  onLoadLatest: () => void;
  onSave: (input: Write) => void;
  onClose: () => void;
}> = ({ base, businessDate, scopes, scopeName, pending, error, loadingLatest, latestError, onLoadLatest, onSave, onClose }) => {
  const { locale, t } = useI18n();
  const [targetType, setTargetType] = useState<NumberingTarget>('PART');
  const [scopeId, setScopeId] = useState('');
  /** 직접 고친 칸만 담는다. 나머지는 최신 상태를 불러오면 그 값을 따라가 남의 변경을 되돌리지 않는다. */
  const [draft, setDraft] = useState<Partial<Values>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [previous, setPrevious] = useState<Values | null>(null);
  const current = base ? valuesOf(base) : NEW_RULE;
  const values: Values = { ...current, ...draft };
  const parsed = parse(values, t);
  const preview = typeof parsed === 'string' ? null : previewNumber(parsed, businessDate, base?.nextValues ?? {});
  const stale = error === NOT_SENT || isStaleVersion(error);
  const latestLoaded = previous !== null && !stale && !loadingLatest && !latestError && !error;
  const overlapping = previous ? FIELDS.filter((f) => previous[f] !== current[f] && draft[f] !== undefined && draft[f] !== current[f]) : [];

  // 저장 결과가 나오면 안내로 초점을 옮긴다. 사용자가 고치는 칸의 초점은 빼앗지 않는다.
  const messageRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!formError && !error) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLSelectElement) return;
    messageRef.current?.focus();
  }, [formError, error]);
  // 최신 상태를 읽는 동안 옮긴 초점은 그대로 둔다. 누른 버튼이 사라져 초점을 잃었을 때만 안내로 옮긴다.
  useEffect(() => {
    if (!error && !latestError && !latestLoaded) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    messageRef.current?.focus();
  }, [error, latestError, latestLoaded]);

  const change = <F extends Field>(field: F, value: Values[F]) => setDraft((prev) => ({ ...prev, [field]: value }));

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    // 낡은 버전으로는 다시 보내지 않는다.
    if (pending || loadingLatest || stale) return;
    setFormError(typeof parsed === 'string' ? parsed : null);
    if (typeof parsed === 'string') return;
    onSave(base ? { kind: 'update', id: base.id, body: parsed } : { kind: 'create', targetType, scopeId: scopeId || null, body: parsed });
  };

  const label = (field: string, key: MessageKey) => (
    <label htmlFor={`numbering-${field}`} className="block text-xs font-semibold text-carbon-ink mb-1">
      {t(key)}
    </label>
  );
  const help = (field: string, key: MessageKey) => (
    <p id={`numbering-${field}-help`} className="mt-1 text-xs text-carbon-ink-muted">
      {t(key)}
    </p>
  );
  const control = (field: string, helped = false) => ({
    id: `numbering-${field}`,
    'data-testid': `numbering-${field}`,
    className: 'carbon-input',
    'aria-describedby': helped ? `numbering-${field}-help` : undefined,
  });

  return (
    <Modal
      open
      lang={locale}
      title={t(base ? 'numbering.editTitle' : 'numbering.addTitle')}
      closeLabel={t('common.closeDialog')}
      onClose={onClose}
      testId="numbering-editor-modal"
    >
      <div ref={messageRef} tabIndex={-1} className="space-y-3 empty:hidden focus:outline-none" data-testid="numbering-editor-messages">
        <ErrorBanner error={formError} />
        <ErrorBanner error={errorText(error, t, true)} />
        <ErrorBanner error={latestError} />
        {stale && !loadingLatest && (
          <Button
            size="sm"
            data-testid="numbering-load-latest"
            onClick={() => {
              setPrevious(current);
              onLoadLatest();
            }}
          >
            {t('numbering.loadLatest')}
          </Button>
        )}
        {loadingLatest && <LoadingState label={t('numbering.loadingLatest')} />}
        {latestLoaded && (
          <div role="status" data-testid="numbering-latest" className="border border-carbon-hairline bg-carbon-surface-1 p-3 text-xs text-carbon-ink space-y-1">
            <p>{t('numbering.latest')}</p>
            {overlapping.map((f) => (
              <p key={f} className="[overflow-wrap:anywhere]">
                {t('numbering.latestValue', { field: t(FIELD_KEYS[f]), value: display(f, current, t) })}
              </p>
            ))}
          </div>
        )}
      </div>

      <KeepSelection>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <fieldset disabled={pending} className="space-y-4 min-w-0">
            {base ? (
              <div className="text-sm text-carbon-ink [overflow-wrap:anywhere]" data-testid="numbering-identity">
                <p>
                  {t(`numbering.target.${base.targetType}`)} · {scopeName(base.scopeId)}
                </p>
                <p className="text-xs text-carbon-ink-muted">{t('numbering.fixed')}</p>
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="min-w-0">
                  {label('target', 'numbering.target')}
                  <select {...control('target')} value={targetType} onChange={(e) => setTargetType(e.target.value as NumberingTarget)}>
                    {NUMBERING_TARGETS.map((target) => (
                      <option key={target} value={target}>
                        {t(`numbering.target.${target}`)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="min-w-0">
                  {label('scope', 'numbering.scope')}
                  <select {...control('scope')} value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
                    <option value="">{t('numbering.global')}</option>
                    {scopes.map((scope) => (
                      <option key={scope.id} value={scope.id}>
                        {scope.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
            <div>
              {label('prefix', 'numbering.prefix')}
              <input
                {...control('prefix', true)}
                className="carbon-input font-mono-num"
                autoComplete="off"
                maxLength={20}
                value={values.prefix}
                onChange={(e) => change('prefix', e.target.value)}
              />
              {help('prefix', 'numbering.prefixHelp')}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="min-w-0">
                {label('date', 'numbering.date')}
                <select {...control('date', true)} value={values.datePattern} onChange={(e) => change('datePattern', e.target.value as DatePattern)}>
                  {DATE_PATTERNS.map((pattern) => (
                    <option key={pattern} value={pattern}>
                      {t(`numbering.date.${pattern}`)}
                    </option>
                  ))}
                </select>
                {help('date', 'numbering.dateHelp')}
              </div>
              <div className="min-w-0">
                {label('separator', 'numbering.separator')}
                <select {...control('separator')} value={values.separator} onChange={(e) => change('separator', e.target.value)}>
                  {SEPARATORS.map((separator) => (
                    <option key={separator} value={separator}>
                      {separator || t('numbering.separator.none')}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-0">
                {label('digits', 'numbering.digits')}
                <input
                  {...control('digits', true)}
                  inputMode="numeric"
                  autoComplete="off"
                  value={values.seqDigits}
                  onChange={(e) => change('seqDigits', e.target.value)}
                />
                {help('digits', 'numbering.digitsHelp')}
              </div>
              <div className="min-w-0">
                {label('start', 'numbering.start')}
                <input
                  {...control('start', true)}
                  inputMode="numeric"
                  autoComplete="off"
                  value={values.startValue}
                  onChange={(e) => change('startValue', e.target.value)}
                />
                {help('start', 'numbering.startHelp')}
              </div>
            </div>
            <div>
              <label className="inline-flex items-center gap-2 text-sm text-carbon-ink">
                <input
                  type="checkbox"
                  data-testid="numbering-active"
                  aria-describedby="numbering-active-help"
                  checked={values.active}
                  onChange={(e) => change('active', e.target.checked)}
                />
                {t('numbering.active')}
              </label>
              {help('active', 'numbering.activeHelp')}
            </div>
          </fieldset>
          <div className="border border-carbon-hairline bg-carbon-surface-1 p-3 space-y-1">
            <p className="text-xs font-semibold text-carbon-ink">{t('numbering.preview')}</p>
            <p className="font-mono-num text-sm text-carbon-ink [overflow-wrap:anywhere]" data-testid="numbering-preview">
              {preview ?? t(typeof parsed === 'string' ? 'numbering.previewInvalid' : 'numbering.exhausted')}
            </p>
            <p className="text-xs text-carbon-ink-muted">
              {t('numbering.today', { date: businessDate })} · {t('numbering.previewHelp')}
            </p>
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
            <Button variant="tertiary" onClick={onClose} disabled={pending}>
              {t('numbering.close')}
            </Button>
            <Button type="submit" data-testid="numbering-submit" aria-disabled={pending || loadingLatest || stale}>
              {t(pending ? 'numbering.saving' : 'numbering.save')}
            </Button>
          </div>
        </form>
      </KeepSelection>
    </Modal>
  );
};
