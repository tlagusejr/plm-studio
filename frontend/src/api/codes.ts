import { requestJson, type RequestContext } from './client';

interface CodeFields {
  code: string;
  nameKo: string;
  nameEn: string;
  active: boolean;
}

export interface GroupInput extends CodeFields {
  description: string | null;
}

export interface ItemInput extends CodeFields {
  sortOrder: number;
  extraJson: string | null;
}

export interface CodeGroup extends GroupInput {
  systemLocked: boolean;
  version: number;
}

export interface CodeItem extends ItemInput {
  id: string;
  groupCode: string;
  version: number;
}

const base = '/admin/code-groups';
const groupPath = (code: string) => `${base}/${encodeURIComponent(code)}`;

export const codesApi = {
  active(code: string, ctx: RequestContext) {
    return requestJson<{ items: CodeItem[] }>(`/codes/${encodeURIComponent(code)}`, { ctx });
  },
  groups(ctx: RequestContext) {
    return requestJson<{ items: CodeGroup[] }>(base, { ctx });
  },
  items(code: string, ctx: RequestContext) {
    return requestJson<{ items: CodeItem[] }>(`${groupPath(code)}/items`, { ctx });
  },
  saveGroup(body: GroupInput, version: number | undefined, ctx: RequestContext) {
    return version === undefined
      ? requestJson<CodeGroup>(base, { method: 'POST', body, ctx })
      : requestJson<CodeGroup>(groupPath(body.code), { method: 'PUT', body, ifMatchVersion: version, ctx });
  },
  saveItem(code: string, body: ItemInput, id: string | undefined, version: number, ctx: RequestContext) {
    const path = `${groupPath(code)}/items`;
    return id === undefined
      ? requestJson<CodeItem>(path, { method: 'POST', body, ctx })
      : requestJson<CodeItem>(`${path}/${encodeURIComponent(id)}`, { method: 'PUT', body, ifMatchVersion: version, ctx });
  },
};
