/**
 * BOM 표현 컴포넌트의 공개 계약(Wave 1 소유, docs/pdm/ui-contract.md).
 *
 * D는 `src/features/pdm/bom-view/index.ts`에서 `BomView`라는 이름으로 `React.FC<BomViewProps>`를 내보낸다.
 * C는 `import { BomView } from '<상대 경로>/features/pdm/bom-view'`로만 쓰고 내부 파일을 직접 가져오지 않는다.
 * 이 파일은 타입과 경로 키 함수만 두며 화면 구현이나 대역을 두지 않는다.
 */

declare const pathKeyBrand: unique symbol;

/** 루트에서 행까지의 경로를 나타내는 선택 키. 같은 품목·같은 lineKey가 여러 번 나와도 행마다 다르다. */
export type BomPathKey = string & { readonly [pathKeyBrand]: true };

/** lineKey 배열(API BomTreeNode.path)을 선택 키로 바꾼다. 빈 배열은 루트 품목이다. */
export function bomPathKey(path: readonly string[]): BomPathKey {
  return `/${path.map(encodeURIComponent).join('/')}` as BomPathKey;
}

export const BOM_ROOT_KEY: BomPathKey = bomPathKey([]);

export type BomRevisionState = 'IN_WORK' | 'IN_REVIEW' | 'RELEASED' | 'REJECTED' | 'OBSOLETE';

export interface BomViewRoot {
  partId: string;
  partRevisionId: string;
  number: string;
  name: string;
  /** 표시용 개정. 예: `A.2` */
  partRevision: string;
  bomRevision: string;
  state: BomRevisionState;
}

/** 전위 순서의 행 하나. 루트는 넣지 않는다. */
export interface BomViewRow {
  pathKey: BomPathKey;
  /** 직접 하위 행은 BOM_ROOT_KEY다. */
  parentKey: BomPathKey;
  /** 직접 하위가 1이다. */
  depth: number;
  /** 편집 콜백에 돌려줄 키. 저장 전 새 행은 C가 만든 임시 키다. */
  lineKey: string;
  partId: string;
  partRevisionId: string;
  number: string;
  name: string;
  partRevision: string;
  hasChildren: boolean;
  /** 10진 문자열. D는 숫자로 바꾸거나 반올림하지 않는다. */
  quantity: string;
  totalQuantity: string;
  unit: string;
  note: string | null;
  sortNo: number;
  /** 편집 중인 BOM의 직접 하위 행만 true다. 하위 BOM 안의 행은 같은 품목이라도 false다. */
  editable: boolean;
  change: 'added' | 'modified' | null;
}

export type BomEditableField = 'quantity' | 'unit' | 'note' | 'sortNo';

/** 입력 원문. sortNo도 문자열로 보내고 변환과 검증은 C가 한다. */
export type BomLineEdit = Partial<Record<BomEditableField, string>>;

/** 편집할 수 없는 이유. D가 문구로 표시한다. */
export type BomReadonlyReason = 'ROLE' | 'NOT_OWNER' | 'IN_REVIEW' | 'RELEASED' | 'NOT_LATEST' | 'SOURCE_UNAVAILABLE' | 'SNAPSHOT_MISMATCH' | 'DRAFT_MOVED';

export type BomPermission = { mode: 'edit' } | { mode: 'readonly'; reason: BomReadonlyReason };

export interface BomViewError {
  message: string;
  traceId: string | null;
}

export type BomLoadState =
  /** 보여 줄 이전 데이터가 없는 첫 조회. */
  | { kind: 'loading' }
  /** 첫 조회 실패. root와 rows는 비어 있다. */
  | { kind: 'error'; error: BomViewError }
  /** 데이터가 있다. 재조회 중이거나 재조회가 실패해도 행과 초안을 계속 보여 준다. */
  | { kind: 'ready'; refreshing: boolean; refreshError: BomViewError | null };

/** 초안 충돌. 어느 쪽이든 초안은 그대로다. */
export type BomConflict =
  /** 편집 중 재조회에서 새 버전을 발견했다. */
  | { kind: 'remote-changed'; remoteVersion: number }
  /** 저장이 409 STALE_VERSION으로 거절됐다. 최신본을 아직 받지 못했으면 null이다. */
  | { kind: 'save-rejected'; remoteVersion: number | null };

export interface BomDraftState {
  dirty: boolean;
  /** 편집을 시작한 scopeVersion. */
  baseVersion: number;
  /** 저장 대기 중 더 새 조회가 도착했을 때 편집 기준과 조회 버전을 함께 표시한다. */
  pendingVersionLabel?: string;
  saving: boolean;
  /** 409 STALE_VERSION을 뺀 저장 실패. 충돌은 conflict로만 알린다. */
  saveError: BomViewError | null;
  conflict: BomConflict | { kind: 'unconfirmed'; remoteVersion: number | null } | null;
  /** 행별 필드 오류. 서버 violations와 입력 검증을 C가 합친다. */
  fieldErrors: Readonly<Record<string, Partial<Record<BomEditableField | 'row', string>>>>;
}

/** 모두 C가 구현한다. D는 API·라우터·전역 상태를 직접 쓰지 않는다. */
export interface BomViewCallbacks {
  /** 클릭·Enter·방향키 이동으로 선택이 바뀔 때. */
  onSelect: (pathKey: BomPathKey) => void;
  /** 초안만 바꾼다. 저장하지 않는다. */
  onEditLine: (lineKey: string, edit: BomLineEdit) => void;
  /** C가 품목 선택 화면을 연다. */
  onAddLine: () => void;
  /** C가 해당 행의 자품목 개정·하위 BOM 선택 화면을 연다. */
  onReplaceComponent: (lineKey: string) => void;
  onRemoveLine: (lineKey: string) => void;
  onSave: () => void;
  /** 내 변경을 버리고 최신본을 받는다. 확인 창은 C가 띄운다. */
  onDiscard: () => void;
  /** 충돌 뒤 내 변경을 최신 버전 위에 유지한다. 저장은 하지 않는다. */
  onRebase: () => void;
  /** 다시 조회한다. 초안은 유지된다. */
  onReload: () => void;
  onOpenPart: (partId: string, partRevisionId: string) => void;
}

export interface BomViewProps extends BomViewCallbacks {
  /** 사용자·범위·BOM·개정이 바뀌면 달라진다. D는 이때 펼침·포커스 등 내부 상태를 모두 초기화한다. */
  contextKey: string;
  load: BomLoadState;
  root: BomViewRoot | null;
  rows: readonly BomViewRow[];
  /** C가 소유한다. rows에 없는 키이면 D는 선택 없음으로 표시하고 onSelect를 스스로 부르지 않는다. */
  selectedKey: BomPathKey | null;
  permission: BomPermission;
  /** 읽기 전용이거나 아직 데이터가 없으면 null이다. */
  draft: BomDraftState | null;
}
