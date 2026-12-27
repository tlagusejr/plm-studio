import { bomUrl, documentUrl, ecnUrl, ecoUrl, ecrUrl, partUrl } from '../features/pdm/common/pdmLinks';
import { InvalidNotificationResponse, requestNotifications, requestUnreadCount, type RequestContext } from './client';

/** 계약은 docs/common/notifications.yaml이다. */
export interface AppNotification {
  id: string;
  category: string;
  /** 서버가 저장한 한국어 문구. 화면이 모르는 분류일 때만 보여 준다. */
  title: string;
  message: string;
  targetModule: string;
  targetType: string;
  targetId: string;
  scopeId: string;
  readAt: string | null;
  createdAt: string;
}

export const LIST_LIMIT = 50;

function isNotification(item: unknown): item is AppNotification {
  if (!item || typeof item !== 'object') return false;
  const n = item as Record<string, unknown>;
  return (n.readAt === null || typeof n.readAt === 'string') &&
    ['id', 'category', 'title', 'message', 'targetModule', 'targetType', 'targetId', 'scopeId', 'createdAt'].every((key) => typeof n[key] === 'string');
}

/** [userId]는 화면에 보이는 사용자다. 로그인한 사용자가 다르면 서버가 거절한다. */
export const notificationsApi = {
  /** 최신순. 화면에서 사용할 수 없는 항목이 있으면 목록 오류로 처리한다. */
  async list(userId: string, ctx: RequestContext): Promise<AppNotification[]> {
    const res = await requestNotifications<{ items?: AppNotification[] } | undefined>(`/notifications?limit=${LIST_LIMIT}`, userId, ctx);
    if (!Array.isArray(res?.items) || !res.items.every(isNotification)) throw new InvalidNotificationResponse();
    return res.items;
  },
  /** 수 조회 실패 시 화면에서만 0으로 표시한다. 이동 확인에는 실제 수가 필요하다. */
  async unreadCount(userId: string, ctx: RequestContext): Promise<number> {
    const res = await requestUnreadCount<{ count?: number } | undefined>(userId, ctx);
    const count = res?.count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new InvalidNotificationResponse();
    return count;
  },
  markRead(id: string, userId: string, ctx: RequestContext): Promise<void> {
    return requestNotifications<void>(`/notifications/${encodeURIComponent(id)}/read`, userId, ctx, 'POST');
  },
  markAllRead(userId: string, ctx: RequestContext): Promise<void> {
    return requestNotifications<void>('/notifications/read-all', userId, ctx, 'POST');
  },
};

const PROJECT_TABS: Record<string, string> = { TASK: 'wbs', DELIVERABLE: 'deliverables', TICKET: 'tickets' };

/** 알림이 가리키는 화면의 주소. 모르는 대상이면 null이다. 권한은 옮겨 간 화면이 다시 확인한다. */
export function notificationUrl(n: Pick<AppNotification, 'category' | 'targetModule' | 'targetType' | 'targetId' | 'scopeId'>): string | null {
  const id = encodeURIComponent(n.targetId);
  if (n.targetType === 'APPROVAL') {
    return n.category === 'APPROVAL_REQUESTED' ? `/approvals?id=${id}` : `/approvals?box=sent&id=${id}`;
  }
  if (n.targetModule === 'PMS') {
    const project = `/projects/${encodeURIComponent(n.scopeId)}`;
    if (n.targetType === 'PROJECT') return project;
    const tab = PROJECT_TABS[n.targetType];
    return tab ? `${project}?tab=${tab}&highlight=${id}` : null;
  }
  if (n.targetModule !== 'PDM') return null;
  switch (n.targetType) {
    case 'SCOPE':
      return `/pdm/parts?scope=${encodeURIComponent(n.scopeId)}`;
    case 'PART':
      return partUrl(n.scopeId, n.targetId);
    case 'BOM':
      return bomUrl(n.scopeId, n.targetId);
    case 'DOCUMENT':
      return documentUrl(n.scopeId, n.targetId);
    case 'ECR':
      return ecrUrl(n.scopeId, n.targetId);
    case 'ECO':
      return ecoUrl(n.scopeId, n.targetId);
    case 'ECN':
      return ecnUrl(n.scopeId, n.targetId);
    default:
      return null;
  }
}
