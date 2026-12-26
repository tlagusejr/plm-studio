import { requestJson, type RequestContext } from './client';

export type SettingKey = 'UI_NOTICE_BANNER' | 'UI_DEFAULT_PAGE_SIZE' | 'UPLOAD_POLICY_NOTICE' | 'SESSION_IDLE_NOTICE';

export interface SystemSetting {
  key: SettingKey;
  value: string | number;
  valueType: 'STRING' | 'INTEGER';
  isPublic: boolean;
  description: string;
  version: number;
}

export const settingsApi = {
  publicSettings(ctx: RequestContext) {
    return requestJson<Partial<Record<SettingKey, string | number>>>('/settings/public', { ctx });
  },
  list(ctx: RequestContext) {
    return requestJson<{ items: SystemSetting[] }>('/admin/settings', { ctx });
  },
  update(key: SettingKey, value: string | number, version: number, ctx: RequestContext) {
    return requestJson<SystemSetting>(`/admin/settings/${key}`, { method: 'PUT', body: { value }, ifMatchVersion: version, ctx });
  },
};
