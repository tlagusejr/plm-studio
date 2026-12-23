import { inflateRawSync } from 'node:zlib';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { PdmScope } from '../src/api/types';
import {
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** ZIP 중앙 디렉터리를 읽어 항목 하나를 푼다. */
function zipEntry(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThanOrEqual(0);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i += 1) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error(`ZIP 항목이 없습니다: ${name}`);
}

/** 시트의 행별 11개 열. 없는 셀은 빈 문자열이다. */
function sheetRows(xlsx: Buffer): string[][] {
  const sheet = zipEntry(xlsx, 'xl/worksheets/sheet1.xml');
  expect(sheet).not.toContain('<f>');
  return [...sheet.matchAll(/<row r="\d+">([\s\S]*?)<\/row>/g)].map((row) => {
    const values = Array<string>(11).fill('');
    for (const cell of row[1].matchAll(/<c r="([A-K])\d+" t="inlineStr"><is><t xml:space="preserve">([\s\S]*?)<\/t>/g)) {
      values[cell[1].charCodeAt(0) - 65] = cell[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    }
    return values;
  });
}

interface Created {
  id: string;
  revision: { revisionId: string };
}

/** 소수 수량의 3단계 BOM을 API로 만든다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('XLS'), name: 'BOM 내보내기 E2E' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const scope = (await created.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${scope.id}`;
  let version = scope.scopeVersion;
  const headers = (login: string) => ({ 'X-Demo-User': login, 'If-Match': `"${version}"` });
  const accept = async <T>(response: Awaited<ReturnType<APIRequestContext['post']>>): Promise<T> => {
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = (await response.json()) as { scopeVersion: number; result: T };
    version = body.scopeVersion;
    return body.result;
  };
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['viewer', 'VIEWER'],
  ] as const) {
    await accept(await request.put(`${base}/members/${users[login].id}`, { headers: headers('pm'), data: { role } }));
  }
  const part = async (number: string) =>
    accept<Created>(
      await request.post(`${base}/parts`, { headers: headers('engineer'), data: { number, name: `=${number}`, unit: 'EA' } }),
    );
  const line = (child: Created, quantity: string, childBom?: Created) => ({
    sortNo: 10,
    childPartId: child.id,
    childPartRevisionId: child.revision.revisionId,
    childBomRevisionId: childBom?.revision.revisionId ?? null,
    quantity,
    unit: 'EA',
  });
  const put = async (bomId: string, root: Created, lines: ReturnType<typeof line>[]) =>
    accept<Created>(
      await request.put(`${base}/boms/${bomId}`, {
        headers: headers('engineer'),
        data: { rootPartRevisionId: root.revision.revisionId, lines },
      }),
    );
  const bom = async (root: Created, lines: ReturnType<typeof line>[]) => {
    const empty = await accept<Created>(
      await request.post(`${base}/boms`, {
        headers: headers('engineer'),
        data: { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId },
      }),
    );
    return put(empty.id, root, lines);
  };

  const root = await part('ACT-100');
  const assembly = await part('ACT-110');
  const sub = await part('ACT-120');
  const leaf = await part('ACT-130');
  const subBom = await bom(sub, [line(leaf, '123456789012.123456')]);
  const assemblyBom = await bom(assembly, [line(sub, '0.000003', subBom)]);
  const rootBom = await bom(root, [line(assembly, '1.5', assemblyBom)]);

  /** 새 반복을 만들고 최상위 수량을 바꾼다. */
  const revise = async () => {
    await accept(
      await request.post(`${base}/boms/${rootBom.id}/revisions`, {
        headers: headers('engineer'),
        data: { change: 'NEW_ITERATION', rootPartRevisionId: root.revision.revisionId },
      }),
    );
    await put(rootBom.id, root, [line(assembly, '2', assemblyBom)]);
  };
  return { scope, rootBom, revise };
}

async function exportFile(page: Page): Promise<{ name: string; rows: string[][] }> {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('pdm-bom-export-btn').click()]);
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  return { name: download.suggestedFilename(), rows: sheetRows(Buffer.concat(chunks)) };
}

test('E2E-07 다단계 BOM을 XLSX로 내려받고 과거 개정은 그때의 수량 그대로다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const url = `/pdm/bom?scope=${data.scope.id}&bom=${data.rootBom.id}`;

  await page.goto('/dashboard');
  await switchDemoUser(page, 'viewer');
  await page.goto(url);
  await waitForFontsAndIdle(page);

  const first = await exportFile(page);
  expect(first.name).toBe('ACT-100_BOM_A.1_IN_WORK.xlsx');
  expect(first.rows[0]).toEqual(['레벨', '상위 품번', '순번', '품번', '품명', '품목 개정', '수량', '누계 수량', '단위', '비고', '하위 BOM']);
  expect(first.rows.slice(1)).toEqual([
    ['0', '', '', 'ACT-100', '=ACT-100', 'A.1', '1', '1', 'EA', '', 'Y'],
    ['1', 'ACT-100', '10', 'ACT-110', '=ACT-110', 'A.1', '1.5', '1.5', 'EA', '', 'Y'],
    ['2', 'ACT-110', '10', 'ACT-120', '=ACT-120', 'A.1', '0.000003', '0.0000045', 'EA', '', 'Y'],
    ['3', 'ACT-120', '10', 'ACT-130', '=ACT-130', 'A.1', '123456789012.123456', '555555.550554555552', 'EA', '', 'N'],
  ]);

  await data.revise();
  await page.reload();
  await waitForFontsAndIdle(page);
  const latest = await exportFile(page);
  expect(latest.name).toBe('ACT-100_BOM_A.2_IN_WORK.xlsx');
  expect(latest.rows[2][6]).toBe('2');

  await page.goto(`${url}&bomRev=${data.rootBom.revision.revisionId}`);
  await waitForFontsAndIdle(page);
  const pinned = await exportFile(page);
  expect(pinned.name).toBe('ACT-100_BOM_A.1_IN_WORK.xlsx');
  expect(pinned.rows).toEqual(first.rows);
  tracker.assertClean();
});
