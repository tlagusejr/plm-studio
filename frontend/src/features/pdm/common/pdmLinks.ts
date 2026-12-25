import type { PDM_ENTITY_PARAMS } from './usePdmScope';

type EntityParam = (typeof PDM_ENTITY_PARAMS)[number];

/** 값이 없는 파라미터는 뺀다. */
function pdmUrl(page: string, scopeId: string, params: Partial<Record<EntityParam, string | null>>): string {
  const selected = Object.entries(params).map(([name, value]) => (value ? `&${name}=${encodeURIComponent(value)}` : ''));
  return `/pdm/${page}?scope=${encodeURIComponent(scopeId)}${selected.join('')}`;
}

/** 개정을 주지 않으면 최신 개정을 연다. */
export const partUrl = (scopeId: string, partId: string, revisionId?: string | null) =>
  pdmUrl('parts', scopeId, { part: partId, revision: revisionId });

export const bomUrl = (scopeId: string, bomId: string, revisionId?: string | null) =>
  pdmUrl('bom', scopeId, { bom: bomId, bomRev: revisionId });

export const documentUrl = (scopeId: string, documentId: string, revisionId?: string | null) =>
  pdmUrl('documents', scopeId, { doc: documentId, docRev: revisionId });

export const ecrUrl = (scopeId: string, ecrId: string) => pdmUrl('ecr', scopeId, { ecr: ecrId });

/** ECO를 주지 않으면 그 범위의 ECO 목록만 연다. */
export const ecoUrl = (scopeId: string, ecoId?: string) => pdmUrl('eco', scopeId, { eco: ecoId });

export const ecnUrl = (scopeId: string, ecnId: string) => pdmUrl('ecn', scopeId, { ecn: ecnId });
