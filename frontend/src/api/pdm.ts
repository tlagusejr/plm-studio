import {
  requestBlob,
  requestForm,
  requestJson,
  type RequestContext,
} from './client';
import type {
  Audit,
  BomCreate,
  BomDetail,
  BomDiff,
  BomPut,
  BomRevisionCreate,
  BomSummary,
  BomTree,
  BomUsageFilter,
  CadComparison,
  CadComparisonRequest,
  MbomCreate,
  MbomPut,
  MbomSaveResult,
  MbomSourceDiff,
  MbomDraftSourceCorrection,
  MbomSourceRevisionCreate,
  DocumentCheckoutRecovery,
  DocumentCreate,
  DocumentDownload,
  DocumentPut,
  DocumentVersion,
  Eco,
  EcoCancel,
  EcoCreate,
  EcoImpact,
  EcoImpactEvidence,
  EcoPut,
  EcoSubmit,
  Ecn,
  EcnSourceHistory,
  Ecr,
  EcrCreate,
  EcrEcoCreate,
  EcrPut,
  EcrSubmit,
  Part,
  PartAttachment,
  PartAttachmentLink,
  PartCreate,
  PartPut,
  PdmDeletedResult,
  PdmDocument,
  PdmItemResponse,
  PdmItemsResponse,
  PdmMember,
  PdmMemberPut,
  PdmOwnedEntityType,
  PdmOwner,
  PdmOwnerChangeRulePut,
  PdmOwnerPut,
  PdmPageResponse,
  PdmSliceResponse,
  PdmRevisionCreate,
  PdmRevisionView,
  PdmScope,
  PdmScopeCreate,
  PdmScopeList,
  PdmWriteResponse,
  WhereUsedPath,
} from './types';

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** 형식이 정해진 파일 요청의 Accept. 오류 본문은 JSON이라 함께 넣는다. */
const fileAccept = (type: string) => `${type}, application/json`;

function scopePath(scopeId: string): string {
  return `/pdm/scopes/${encodeURIComponent(scopeId)}`;
}

function withQuery(path: string, params: Record<string, string | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') query.set(key, value);
  }
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/** 품목·문서·BOM·ECO 목록 화면의 쪽 크기. 서버 상한은 200이다. */
export const PDM_LIST_PAGE_SIZE = 50;

type PageOrFullList<T> = PdmItemsResponse<T> & Partial<PdmPageResponse<T>>;

/** page를 모르는 이전 서버는 전체를 돌려준다. 자르지 않고 전체를 담은 한 쪽으로 본다. */
function toPage<T>(response: PageOrFullList<T>): PdmPageResponse<T> {
  const { page, size, totalItems, totalPages } = response;
  if (page !== undefined && size !== undefined && totalItems !== undefined && totalPages !== undefined) {
    return { ...response, page, size, totalItems, totalPages };
  }
  const count = response.items.length;
  return { ...response, page: 0, size: Math.max(count, 1), totalItems: count, totalPages: count > 0 ? 1 : 0 };
}

function attachmentsPath(scopeId: string, partId: string, revisionId: string): string {
  return `${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}/revisions/${encodeURIComponent(revisionId)}/attachments`;
}

/**
 * PDM HTTP 어댑터(docs/pdm/openapi.yaml의 52개 작업).
 *
 * - 기존 범위의 모든 쓰기는 If-Match: "<scopeVersion>"을 보낸다(POST /pdm/scopes만 예외).
 * - 고정 개정을 지정한 조회는 revisionId를 그대로 보낸다. 없으면 404이며 최신본으로 대체하지 않는다.
 * - storageKey·저장 경로는 응답 타입에 없다.
 */
export const pdmApi = {
  // Scopes, members & owners (9)
  listScopes(ctx: RequestContext): Promise<PdmScopeList> {
    return requestJson<PdmScopeList>('/pdm/scopes', { ctx });
  },
  createScope(payload: PdmScopeCreate, ctx: RequestContext): Promise<PdmScope> {
    return requestJson<PdmScope>('/pdm/scopes', { method: 'POST', body: payload, ctx });
  },
  getScope(scopeId: string, ctx: RequestContext): Promise<PdmScope> {
    return requestJson<PdmScope>(scopePath(scopeId), { ctx });
  },
  listScopeMembers(scopeId: string, ctx: RequestContext): Promise<PdmItemsResponse<PdmMember>> {
    return requestJson<PdmItemsResponse<PdmMember>>(`${scopePath(scopeId)}/members`, { ctx });
  },
  putScopeMember(
    scopeId: string,
    userId: string,
    payload: PdmMemberPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmMember>> {
    return requestJson<PdmWriteResponse<PdmMember>>(
      `${scopePath(scopeId)}/members/${encodeURIComponent(userId)}`,
      { method: 'PUT', body: payload, ifMatchVersion: version, ctx },
    );
  },
  deleteScopeMember(
    scopeId: string,
    userId: string,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDeletedResult>> {
    return requestJson<PdmWriteResponse<PdmDeletedResult>>(
      `${scopePath(scopeId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE', ifMatchVersion: version, ctx },
    );
  },
  putOwner(
    scopeId: string,
    entityType: PdmOwnedEntityType,
    entityId: string,
    payload: PdmOwnerPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmOwner>> {
    return requestJson<PdmWriteResponse<PdmOwner>>(
      `${scopePath(scopeId)}/owners/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`,
      { method: 'PUT', body: payload, ifMatchVersion: version, ctx },
    );
  },
  putOwnerChangeRule(
    scopeId: string,
    payload: PdmOwnerChangeRulePut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmScope>> {
    return requestJson<PdmWriteResponse<PdmScope>>(`${scopePath(scopeId)}/owner-change-rule`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  listScopeAudit(scopeId: string, ctx: RequestContext): Promise<PdmItemsResponse<Audit>> {
    return requestJson<PdmItemsResponse<Audit>>(`${scopePath(scopeId)}/audit`, { ctx });
  },

  // Parts (7)
  listParts(scopeId: string, q: string, ctx: RequestContext): Promise<PdmItemsResponse<Part>> {
    return requestJson<PdmItemsResponse<Part>>(withQuery(`${scopePath(scopeId)}/parts`, { q }), { ctx });
  },
  /** 목록 화면용 한 쪽. 선택 창·대상 고르기처럼 전체가 필요한 곳은 listParts를 그대로 쓴다. */
  listPartsPage(scopeId: string, q: string, page: number, ctx: RequestContext): Promise<PdmPageResponse<Part>> {
    return requestJson<PageOrFullList<Part>>(
      withQuery(`${scopePath(scopeId)}/parts`, { q, page: String(page), size: String(PDM_LIST_PAGE_SIZE) }),
      { ctx },
    ).then(toPage);
  },
  createPart(
    scopeId: string,
    payload: PartCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Part>> {
    return requestJson<PdmWriteResponse<Part>>(`${scopePath(scopeId)}/parts`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getPart(
    scopeId: string,
    partId: string,
    revisionId: string | null | undefined,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<Part>> {
    return requestJson<PdmItemResponse<Part>>(
      withQuery(`${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}`, { revisionId }),
      { ctx },
    );
  },
  putPart(
    scopeId: string,
    partId: string,
    payload: PartPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Part>> {
    return requestJson<PdmWriteResponse<Part>>(`${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  listPartRevisions(scopeId: string, partId: string, ctx: RequestContext): Promise<PdmItemsResponse<PdmRevisionView>> {
    return requestJson<PdmItemsResponse<PdmRevisionView>>(
      `${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}/revisions`,
      { ctx },
    );
  },
  createPartRevision(
    scopeId: string,
    partId: string,
    payload: PdmRevisionCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Part>> {
    return requestJson<PdmWriteResponse<Part>>(
      `${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}/revisions`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  listWhereUsed(
    scopeId: string,
    partId: string,
    revisionId: string | null | undefined,
    ctx: RequestContext,
    usage?: BomUsageFilter,
  ): Promise<PdmItemsResponse<WhereUsedPath>> {
    return requestJson<PdmItemsResponse<WhereUsedPath>>(
      withQuery(`${scopePath(scopeId)}/parts/${encodeURIComponent(partId)}/where-used`, { revisionId, usage }),
      { ctx },
    );
  },

  // Part PDF/STEP attachments (4)
  listPartAttachments(
    scopeId: string,
    partId: string,
    revisionId: string,
    ctx: RequestContext,
  ): Promise<PdmItemsResponse<PartAttachment>> {
    return requestJson<PdmItemsResponse<PartAttachment>>(attachmentsPath(scopeId, partId, revisionId), { ctx });
  },
  linkPartAttachment(
    scopeId: string,
    partId: string,
    revisionId: string,
    payload: PartAttachmentLink,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PartAttachment>> {
    return requestJson<PdmWriteResponse<PartAttachment>>(attachmentsPath(scopeId, partId, revisionId), {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  unlinkPartAttachment(
    scopeId: string,
    partId: string,
    revisionId: string,
    attachmentId: string,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDeletedResult>> {
    return requestJson<PdmWriteResponse<PdmDeletedResult>>(
      `${attachmentsPath(scopeId, partId, revisionId)}/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE', ifMatchVersion: version, ctx },
    );
  },
  getPartAttachmentContent(
    scopeId: string,
    partId: string,
    revisionId: string,
    attachmentId: string,
    disposition: 'inline' | 'attachment',
    contentType: string,
    ctx: RequestContext,
  ): Promise<DocumentDownload> {
    return requestBlob(
      withQuery(`${attachmentsPath(scopeId, partId, revisionId)}/${encodeURIComponent(attachmentId)}/content`, { disposition }),
      { ctx, accept: fileAccept(contentType) },
    );
  },

  // BOMs (9)
  /** usage를 생략하면 서버가 EBOM만 준다. */
  listBoms(
    scopeId: string,
    partId: string | null | undefined,
    ctx: RequestContext,
    usage?: BomUsageFilter,
  ): Promise<PdmItemsResponse<BomSummary>> {
    return requestJson<PdmItemsResponse<BomSummary>>(withQuery(`${scopePath(scopeId)}/boms`, { partId, usage }), { ctx });
  },
  /** 검색어는 루트 품번·이름·BOM ID를 모든 쪽에서 찾는다. 검색을 모르는 이전 서버의 전체 목록은 여기서 거른다. */
  async listBomsPage(
    scopeId: string,
    usage: BomUsageFilter,
    q: string,
    page: number,
    ctx: RequestContext,
  ): Promise<PdmPageResponse<BomSummary>> {
    const response = await requestJson<PageOrFullList<BomSummary>>(
      withQuery(`${scopePath(scopeId)}/boms`, { usage, q, page: String(page), size: String(PDM_LIST_PAGE_SIZE) }),
      { ctx },
    );
    if (response.totalPages !== undefined || !q) return toPage(response);
    const needle = q.toLowerCase();
    return toPage({
      ...response,
      items: response.items.filter((bom) =>
        [bom.rootPartNumber, bom.rootPartName, bom.id].some((value) => value.toLowerCase().includes(needle)),
      ),
    });
  },
  createBom(
    scopeId: string,
    payload: BomCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(`${scopePath(scopeId)}/boms`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getBom(
    scopeId: string,
    bomId: string,
    revisionId: string | null | undefined,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<BomDetail>> {
    return requestJson<PdmItemResponse<BomDetail>>(
      withQuery(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}`, { revisionId }),
      { ctx },
    );
  },
  putBom(
    scopeId: string,
    bomId: string,
    payload: BomPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  listBomRevisions(scopeId: string, bomId: string, ctx: RequestContext): Promise<PdmItemsResponse<PdmRevisionView>> {
    return requestJson<PdmItemsResponse<PdmRevisionView>>(
      `${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/revisions`,
      { ctx },
    );
  },
  createBomRevision(
    scopeId: string,
    bomId: string,
    payload: BomRevisionCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(
      `${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/revisions`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  getBomTree(
    scopeId: string,
    bomId: string,
    revisionId: string | null | undefined,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<BomTree>> {
    return requestJson<PdmItemResponse<BomTree>>(
      withQuery(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/tree`, { revisionId }),
      { ctx },
    );
  },
  /** 지정한 BOM 개정의 다단계 전개를 XLSX로 받는다. */
  exportBom(scopeId: string, bomId: string, revisionId: string, ctx: RequestContext): Promise<DocumentDownload> {
    return requestBlob(withQuery(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/export`, { revisionId }), {
      ctx,
      accept: fileAccept(XLSX_TYPE),
    });
  },
  getBomDiff(
    scopeId: string,
    bomId: string,
    fromRevisionId: string,
    toRevisionId: string,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<BomDiff>> {
    return requestJson<PdmItemResponse<BomDiff>>(
      withQuery(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/diff`, {
        fromRevisionId,
        toRevisionId,
      }),
      { ctx },
    );
  },
  /** CAD 목록을 저장된 EBOM 개정의 직속 행과 비교한다. 읽기라서 버전은 오르지 않지만, 화면에서 본 범위 버전을 If-Match로 보내 낡은 화면의 비교를 409로 거절받는다. */
  compareCadParts(
    scopeId: string,
    bomId: string,
    payload: CadComparisonRequest,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<CadComparison>> {
    return requestJson<PdmItemResponse<CadComparison>>(
      `${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/cad-comparison`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },

  /** 발행된 EBOM 개정을 원본으로 고정한 MBOM을 만든다. */
  createMbom(
    scopeId: string,
    payload: MbomCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(`${scopePath(scopeId)}/boms/mbom`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  /** MBOM의 행과 원본 대응을 함께 저장한다. 일반 putBom은 MBOM을 거절한다. */
  putMbom(
    scopeId: string,
    bomId: string,
    payload: MbomPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<MbomSaveResult>> {
    return requestJson<PdmWriteResponse<MbomSaveResult>>(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/mbom`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  createMbomSourceRevision(
    scopeId: string,
    bomId: string,
    payload: MbomSourceRevisionCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(
      `${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/source-revisions`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  /** 서버 설정으로 켠 경우에만 받는다. 작성 중 반복을 고치지 않고 새 반복을 만든다. */
  correctMbomDraftSource(
    scopeId: string,
    bomId: string,
    payload: MbomDraftSourceCorrection,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<BomDetail>> {
    return requestJson<PdmWriteResponse<BomDetail>>(
      `${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/draft-source-corrections`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  /** MBOM이 고정한 원본과 같은 EBOM의 다른 발행 개정 비교. 대상이 null이면 최신 발행본이다. */
  getMbomSourceDiff(
    scopeId: string,
    bomId: string,
    mbomRevisionId: string,
    targetEbomRevisionId: string | null,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<MbomSourceDiff>> {
    return requestJson<PdmItemResponse<MbomSourceDiff>>(
      withQuery(`${scopePath(scopeId)}/boms/${encodeURIComponent(bomId)}/source-diff`, {
        mbomRevisionId,
        targetEbomRevisionId,
      }),
      { ctx },
    );
  },

  // Documents (10)
  listDocuments(scopeId: string, q: string, ctx: RequestContext): Promise<PdmItemsResponse<PdmDocument>> {
    return requestJson<PdmItemsResponse<PdmDocument>>(withQuery(`${scopePath(scopeId)}/documents`, { q }), { ctx });
  },
  /** 목록 화면용 한 쪽. 선택 창·대상 고르기처럼 전체가 필요한 곳은 listDocuments를 그대로 쓴다. */
  listDocumentsPage(scopeId: string, q: string, page: number, ctx: RequestContext): Promise<PdmPageResponse<PdmDocument>> {
    return requestJson<PageOrFullList<PdmDocument>>(
      withQuery(`${scopePath(scopeId)}/documents`, { q, page: String(page), size: String(PDM_LIST_PAGE_SIZE) }),
      { ctx },
    ).then(toPage);
  },
  createDocument(
    scopeId: string,
    payload: DocumentCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(`${scopePath(scopeId)}/documents`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getDocument(
    scopeId: string,
    documentId: string,
    revisionId: string | null | undefined,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<PdmDocument>> {
    return requestJson<PdmItemResponse<PdmDocument>>(
      withQuery(`${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}`, { revisionId }),
      { ctx },
    );
  },
  putDocument(
    scopeId: string,
    documentId: string,
    payload: DocumentPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}`,
      { method: 'PUT', body: payload, ifMatchVersion: version, ctx },
    );
  },
  checkoutDocument(
    scopeId: string,
    documentId: string,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/checkout`,
      { method: 'POST', ifMatchVersion: version, ctx },
    );
  },
  cancelCheckout(
    scopeId: string,
    documentId: string,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/cancel-checkout`,
      { method: 'POST', ifMatchVersion: version, ctx },
    );
  },
  recoverCheckout(
    scopeId: string,
    documentId: string,
    payload: DocumentCheckoutRecovery,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/recover-checkout`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  checkinDocument(
    scopeId: string,
    documentId: string,
    file: Blob,
    note: string | null | undefined,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    const form = new FormData();
    const fileName = typeof File !== 'undefined' && file instanceof File ? file.name : 'upload.bin';
    form.append('file', file, fileName);
    if (note !== null && note !== undefined && note !== '') form.append('note', note);
    return requestForm<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/checkin`,
      form,
      { ifMatchVersion: version, ctx },
    );
  },
  listDocumentVersions(scopeId: string, documentId: string, ctx: RequestContext): Promise<PdmItemsResponse<DocumentVersion>> {
    return requestJson<PdmItemsResponse<DocumentVersion>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/revisions`,
      { ctx },
    );
  },
  createDocumentRevision(
    scopeId: string,
    documentId: string,
    payload: PdmRevisionCreate,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<PdmDocument>> {
    return requestJson<PdmWriteResponse<PdmDocument>>(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/revisions`,
      { method: 'POST', body: payload, ifMatchVersion: version, ctx },
    );
  },
  downloadDocument(
    scopeId: string,
    documentId: string,
    revisionId: string,
    ctx: RequestContext,
  ): Promise<DocumentDownload> {
    return requestBlob(
      `${scopePath(scopeId)}/documents/${encodeURIComponent(documentId)}/revisions/${encodeURIComponent(revisionId)}/content`,
      { ctx },
    );
  },

  // ECOs & ECNs
  listEcos(scopeId: string, ctx: RequestContext): Promise<PdmItemsResponse<Eco>> {
    return requestJson<PdmItemsResponse<Eco>>(`${scopePath(scopeId)}/ecos`, { ctx });
  },
  /** after는 앞 묶음에서 마지막으로 보인 ECO 번호다. 비어 있어도 보내야 전체 목록이 되지 않는다. */
  listEcosAfter(scopeId: string, after: string, ctx: RequestContext): Promise<PdmSliceResponse<Eco>> {
    const query = new URLSearchParams({ after, size: String(PDM_LIST_PAGE_SIZE) });
    return requestJson<PdmSliceResponse<Eco>>(`${scopePath(scopeId)}/ecos?${query.toString()}`, { ctx });
  },
  createEco(scopeId: string, payload: EcoCreate, version: number, ctx: RequestContext): Promise<PdmWriteResponse<Eco>> {
    return requestJson<PdmWriteResponse<Eco>>(`${scopePath(scopeId)}/ecos`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getEco(scopeId: string, ecoId: string, ctx: RequestContext): Promise<PdmItemResponse<Eco>> {
    return requestJson<PdmItemResponse<Eco>>(`${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}`, { ctx });
  },
  putEco(
    scopeId: string,
    ecoId: string,
    payload: EcoPut,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Eco>> {
    return requestJson<PdmWriteResponse<Eco>>(`${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  submitEco(
    scopeId: string,
    ecoId: string,
    payload: EcoSubmit,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Eco>> {
    return requestJson<PdmWriteResponse<Eco>>(`${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}/submit`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  cancelEco(
    scopeId: string,
    ecoId: string,
    payload: EcoCancel,
    version: number,
    ctx: RequestContext,
  ): Promise<PdmWriteResponse<Eco>> {
    return requestJson<PdmWriteResponse<Eco>>(`${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}/cancel`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getEcoImpact(scopeId: string, ecoId: string, ctx: RequestContext): Promise<PdmItemResponse<EcoImpact>> {
    return requestJson<PdmItemResponse<EcoImpact>>(`${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}/impact`, { ctx });
  },
  getEcoImpactEvidence(
    scopeId: string,
    ecoId: string,
    approvalId: string,
    ctx: RequestContext,
  ): Promise<PdmItemResponse<EcoImpactEvidence>> {
    return requestJson<PdmItemResponse<EcoImpactEvidence>>(
      `${scopePath(scopeId)}/ecos/${encodeURIComponent(ecoId)}/approvals/${encodeURIComponent(approvalId)}/impact`,
      { ctx },
    );
  },
  listEcns(scopeId: string, ctx: RequestContext): Promise<PdmItemsResponse<Ecn>> {
    return requestJson<PdmItemsResponse<Ecn>>(`${scopePath(scopeId)}/ecns`, { ctx });
  },
  getEcn(scopeId: string, ecnId: string, ctx: RequestContext): Promise<PdmItemResponse<Ecn>> {
    return requestJson<PdmItemResponse<Ecn>>(`${scopePath(scopeId)}/ecns/${encodeURIComponent(ecnId)}`, { ctx });
  },

  getEcnSourceHistory(scopeId: string, ecnId: string, ctx: RequestContext): Promise<PdmItemsResponse<EcnSourceHistory>> {
    return requestJson<PdmItemsResponse<EcnSourceHistory>>(
      `${scopePath(scopeId)}/ecns/${encodeURIComponent(ecnId)}/source-history`,
      { ctx },
    );
  },

  // ECRs (6)
  listEcrs(scopeId: string, ctx: RequestContext): Promise<PdmItemsResponse<Ecr>> {
    return requestJson<PdmItemsResponse<Ecr>>(`${scopePath(scopeId)}/ecrs`, { ctx });
  },
  createEcr(scopeId: string, payload: EcrCreate, version: number, ctx: RequestContext): Promise<PdmWriteResponse<Ecr>> {
    return requestJson<PdmWriteResponse<Ecr>>(`${scopePath(scopeId)}/ecrs`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  getEcr(scopeId: string, ecrId: string, ctx: RequestContext): Promise<PdmItemResponse<Ecr>> {
    return requestJson<PdmItemResponse<Ecr>>(`${scopePath(scopeId)}/ecrs/${encodeURIComponent(ecrId)}`, { ctx });
  },
  putEcr(scopeId: string, ecrId: string, payload: EcrPut, version: number, ctx: RequestContext): Promise<PdmWriteResponse<Ecr>> {
    return requestJson<PdmWriteResponse<Ecr>>(`${scopePath(scopeId)}/ecrs/${encodeURIComponent(ecrId)}`, {
      method: 'PUT',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  submitEcr(scopeId: string, ecrId: string, payload: EcrSubmit, version: number, ctx: RequestContext): Promise<PdmWriteResponse<Ecr>> {
    return requestJson<PdmWriteResponse<Ecr>>(`${scopePath(scopeId)}/ecrs/${encodeURIComponent(ecrId)}/submit`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
  createEcoFromEcr(scopeId: string, ecrId: string, payload: EcrEcoCreate, version: number, ctx: RequestContext): Promise<PdmWriteResponse<Eco>> {
    return requestJson<PdmWriteResponse<Eco>>(`${scopePath(scopeId)}/ecrs/${encodeURIComponent(ecrId)}/eco`, {
      method: 'POST',
      body: payload,
      ifMatchVersion: version,
      ctx,
    });
  },
};
