import { pdmApi } from '../../../api/pdm';
import type { BomSummary, BomUsage, Part, PdmDocument, PdmItemsResponse, PdmRevisionView } from '../../../api/types';
import { useScopedQuery } from '../../../hooks';
import { useHideDenied } from '../common/useHideDenied';

export type ChangeEntityType = 'PART' | 'BOM' | 'DOCUMENT';

export interface ChangeTarget {
  id: string;
  /** BOM은 루트 품목의 번호와 이름이다. */
  number: string;
  name: string;
  usage: BomUsage | null;
  revision: PdmRevisionView;
}

/** 문서 개정만 fileAttached를 갖는다. */
export type ChangeTargetRevision = PdmRevisionView & { fileAttached?: boolean };

/**
 * ECO와 ECR의 대상 고르기가 함께 쓰는 목록 조회. 고른 유형의 목록과 고른 대상의 개정만 읽는다.
 *
 * 어떤 개정을 고를 수 있는지는 ECO(변경 전과 후)와 ECR(발행된 개정)이 달라 화면이 정한다.
 */
export function useChangeTargets(scopeId: string, entityType: ChangeEntityType, entityId: string) {
  const partsQuery = useHideDenied(useScopedQuery<PdmItemsResponse<Part>>({
    scopeId,
    targetId: 'change-target-parts',
    enabled: entityType === 'PART',
    load: (ctx) => pdmApi.listParts(scopeId, '', ctx),
  }));
  const bomsQuery = useHideDenied(useScopedQuery<PdmItemsResponse<BomSummary>>({
    scopeId,
    targetId: 'change-target-boms',
    enabled: entityType === 'BOM',
    load: (ctx) => pdmApi.listBoms(scopeId, null, ctx, 'ALL'),
  }));
  const docsQuery = useHideDenied(useScopedQuery<PdmItemsResponse<PdmDocument>>({
    scopeId,
    targetId: 'change-target-docs',
    enabled: entityType === 'DOCUMENT',
    load: (ctx) => pdmApi.listDocuments(scopeId, '', ctx),
  }));
  const revisionsQuery = useHideDenied(useScopedQuery<ChangeTargetRevision[]>({
    scopeId,
    targetId: `change-target-rev:${entityType}:${entityId || 'none'}`,
    enabled: !!entityId,
    load: async (ctx) => {
      if (entityType === 'PART') return (await pdmApi.listPartRevisions(scopeId, entityId, ctx)).items;
      if (entityType === 'BOM') return (await pdmApi.listBomRevisions(scopeId, entityId, ctx)).items;
      return (await pdmApi.listDocumentVersions(scopeId, entityId, ctx)).items.map((v) => ({ ...v.revision, fileAttached: v.file != null }));
    },
  }));

  const listQuery = entityType === 'PART' ? partsQuery : entityType === 'BOM' ? bomsQuery : docsQuery;
  const targets: ChangeTarget[] =
    entityType === 'PART'
      ? (partsQuery.data?.items ?? []).map((p) => ({ id: p.id, number: p.number, name: p.name, usage: null, revision: p.revision }))
      : entityType === 'BOM'
        ? (bomsQuery.data?.items ?? []).map((b) => ({
            id: b.id,
            number: b.rootPartNumber,
            name: b.rootPartName,
            usage: b.usage,
            revision: b.revision,
          }))
        : (docsQuery.data?.items ?? []).map((d) => ({ id: d.id, number: d.number, name: d.title, usage: null, revision: d.revision }));

  return { targets, listQuery, listLoading: listQuery.status === 'loading', revisionsQuery };
}
