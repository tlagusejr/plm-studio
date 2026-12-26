import { bomUrl, documentUrl, ecnUrl, ecoUrl, ecrUrl, partUrl } from '../features/pdm/common/pdmLinks';
import { requestNotifications, requestUnreadCount, type RequestContext } from './client';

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

const LIST_LIMIT = 50;

/** [userId]는 화면에 보이는 사용자다. 로그인한 사용자가 다르면 서버가 거절한다. */
export const notificationsApi = {
  /** 최신순. 응답에 목록이 없으면 빈 목록으로 본다. */
  async list(userId: string, ctx: RequestContext): Promise<AppNotification[]> {
    const res = await requestNotifications<{ items?: AppNotification[] } | undefined>(`/notifications?limit=${LIST_LIMIT}`, userId, ctx);
    return Array.isArray(res?.items) ? res.items : [];
  },
  /** 응답에 수가 없으면 0으로 본다. */
  async unreadCount(userId: string, ctx: RequestContext): Promise<number> {
    const res = await requestUnreadCount<{ count?: number } | undefined>(userId, ctx);
    return typeof res?.count === 'number' && res.count > 0 ? res.count : 0;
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
