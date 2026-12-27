import { requestJson, type RequestContext } from './client';

export const NUMBERING_TARGETS = ['PART', 'DOCUMENT', 'ECR', 'ECO'] as const;
export type NumberingTarget = (typeof NUMBERING_TARGETS)[number];

export const DATE_PATTERNS = ['NONE', 'yyyy', 'yyyyMM', 'yyyyMMdd'] as const;
export type DatePattern = (typeof DATE_PATTERNS)[number];

export const SEPARATORS = ['-', '_', '.', ''] as const;

export interface NumberingFormat {
  prefix: string;
  datePattern: DatePattern;
  seqDigits: number;
  startValue: number;
  separator: string;
}

export interface NumberingRuleInput extends NumberingFormat {
  active: boolean;
}

export interface NumberingRule extends NumberingRuleInput {
  id: string;
  targetType: NumberingTarget;
  /** null이면 전역 규칙이다. */
  scopeId: string | null;
  version: number;
  /** 지금 발급하면 받을 번호. 순번이 자릿수를 넘었으면 null이다. */
  nextNumber: string | null;
  /** 이미 발급한 적이 있는 날짜 형식별 현재 기간의 다음 순번. */
  nextValues: Partial<Record<DatePattern, number>>;
}

export interface NumberingRuleList {
  /** 번호의 날짜와 기간을 정하는 서버의 업무 기준일(yyyy-MM-dd). */
  businessDate: string;
  items: NumberingRule[];
}

/** 서버의 발급 규칙과 같은 계산이다. 순번이 자릿수를 넘으면 null이다. 순번을 소모하지 않는다. */
export function previewNumber(format: NumberingFormat, businessDate: string, nextValues: NumberingRule['nextValues']): string | null {
  const next = String(Math.max(format.startValue, nextValues[format.datePattern] ?? 0));
  if (next.length > format.seqDigits) return null;
  const date = format.datePattern === 'NONE' ? [] : [businessDate.replaceAll('-', '').slice(0, format.datePattern.length)];
  return [format.prefix, ...date, next.padStart(format.seqDigits, '0')].join(format.separator);
}

const base = '/admin/numbering-rules';

export const numberingApi = {
  rules(ctx: RequestContext) {
    return requestJson<NumberingRuleList>(base, { ctx });
  },
  create(targetType: NumberingTarget, scopeId: string | null, body: NumberingRuleInput, ctx: RequestContext) {
    return requestJson<NumberingRule>(base, { method: 'POST', body: { targetType, scopeId, ...body }, ctx });
  },
  update(id: string, body: NumberingRuleInput, version: number, ctx: RequestContext) {
    return requestJson<NumberingRule>(`${base}/${encodeURIComponent(id)}`, { method: 'PUT', body, ifMatchVersion: version, ctx });
  },
  /** 번호를 바로 소비한다. 되돌리거나 자동으로 다시 부르지 않는다. */
  next(targetType: NumberingTarget, scopeId: string, ctx: RequestContext) {
    return requestJson<{ number: string }>(`/numbering/next/${targetType}`, { method: 'POST', body: { scopeId }, ctx });
  },
};
