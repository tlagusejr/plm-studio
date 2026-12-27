import { crc32, inflateRawSync } from 'node:zlib';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { BomDetail, Part, PdmItemsResponse, PdmScope } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type Rows = (string | number)[][];

function readZip(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i += 1) {
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(at + 20));
    entries.set(zip.toString('utf8', at + 46, at + 46 + nameLength), zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

/** 압축하지 않은 ZIP. 항목 이름은 ASCII다. */
function writeZip(entries: Map<string, Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    centrals.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, Buffer.from(name)]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** 내려받은 양식의 머리글 아래에 합성 행을 채운다. */
function fill(template: Buffer, parts: Rows, bom: Rows) {
  const entries = readZip(template);
  [parts, bom].forEach((rows, index) => {
    const name = `xl/worksheets/sheet${index + 1}.xml`;
    const xml = rows
      .map((row, r) => {
        const cells = row.map((value, c) => {
          const ref = `${String.fromCharCode(65 + c)}${r + 2}`;
          return typeof value === 'number' ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
        });
        return `<row r="${r + 2}">${cells.join('')}</row>`;
      })
      .join('');
    entries.set(name, Buffer.from(entries.get(name)!.toString('utf8').replace('</sheetData>', `${xml}</sheetData>`)));
  });
  return { name: '합성 자재.xlsx', mimeType: XLSX, buffer: writeZip(entries) };
}

async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('IMP'), name: '일괄 등록 E2E' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix = ''): Promise<T> => {
    const res = await request.get(base + suffix, { headers: { 'X-Demo-User': 'engineer' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as T;
  };
  let version = ((await created.json()) as PdmScope).scopeVersion;
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown, login = 'engineer'): Promise<T> => {
    const res = await request[method](base + suffix, { headers: { 'X-Demo-User': login, 'If-Match': `"${version}"` }, data });
    expect(res.ok(), await res.text()).toBeTruthy();
    const body = (await res.json()) as { scopeVersion: number; result: T };
    version = body.scopeVersion;
    return body.result;
  };
  await write('put', `/members/${users.engineer.id}`, { role: 'EDITOR' }, 'pm');
  const part = (number: string, name: string) => write<Part>('post', '/parts', { number, name, unit: 'EA' });
  const bom = async (root: Part, lines: [Part, string, number][]) => {
    const empty = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
    return write<BomDetail>('put', `/boms/${empty.id}`, {
      rootPartRevisionId: root.revision.revisionId,
      lines: lines.map(([child, quantity, sortNo]) => ({
        sortNo, childPartId: child.id, childPartRevisionId: child.revision.revisionId, quantity, unit: 'EA',
      })),
    });
  };
  const template = await (await request.get(`${base}/import/template`, { headers: { 'X-Demo-User': 'engineer' } })).body();
  return { id, read, write, part, bom, template };
}

async function open(page: Page, url: string, locale: 'ko' | 'en' = 'ko') {
  await page.addInitScript((lang) => {
    sessionStorage.setItem('plm_studio_demo_user', 'engineer');
    localStorage.setItem('plm_studio_locale', lang);
  }, locale);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

async function chunksOf(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

test('엑셀 일괄 등록: 양식 → 오류 → 고친 파일 → 변경 확인 → 반영하고 다른 BOM의 초안과 기존 루트는 그대로다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { id, read, write, part, bom } = await seed(request);
  const root = await part('ROOT-1', '기존 조립품');
  const bolt = await part('BOLT-1', '볼트');
  const nut = await part('NUT-1', '너트');
  const target = await bom(root, [[nut, '7', 3], [bolt, '2', 8]]);
  const drafting = await bom(await part('DRAFT-1', '작업 중 조립품'), [[bolt, '1', 1]]);
  await write('post', `/parts/${root.id}/revisions`, { change: 'NEW_ITERATION' });
  await open(page, `/pdm/bom?scope=${id}&bom=${drafting.id}`);

  await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
  const quantity = page.locator('input[name="quantity"]');
  await quantity.fill('55');
  await page.getByTestId('pdm-bom-filter-input').fill('-1');

  await page.getByTestId('pdm-open-import-btn').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('pdm-import-template-btn').click()]);
  expect(download.suggestedFilename()).toBe('pdm-import-template.xlsx');
  const template = await chunksOf(await download.createReadStream());

  const input = page.getByTestId('pdm-import-file-input');
  const parts = [['ASM-1', '새 조립품', '', 'EA'], ['001', '새 부품', '', 'EA'], ['BOLT-1', '육각 볼트', '', 'EA']];
  await input.setInputFiles(fill(template, parts, [['ASM-1', '001', 2, 'EA'], ['ROOT-1', 'NONE-1', 1, 'EA']]));
  await page.getByTestId('pdm-import-preview-btn').click();
  await expect(page.getByTestId('pdm-import-errors')).toContainText('BOM 3행');
  await expect(page.getByTestId('pdm-import-commit-btn')).toBeDisabled();

  await input.setInputFiles(fill(template, parts, [['ASM-1', '001', 2, 'EA'], ['ROOT-1', 'BOLT-1', 2.5, 'EA'], ['ROOT-1', '001', 1, 'EA']]));
  await expect(page.getByTestId('pdm-import-preview')).toHaveCount(0);
  await page.getByTestId('pdm-import-preview-btn').click();
  await expect(page.getByTestId('pdm-import-updates')).toContainText('수량 2.5');
  await expect(page.getByTestId('pdm-import-commit-btn')).toBeDisabled();
  await page.getByLabel('기존 자료 2건 변경을 확인했습니다').check();
  await assertNoPageHorizontalOverflow(page);
  const before = await read<PdmScope>();
  await page.getByTestId('pdm-import-commit-btn').click();
  await expect(page.getByTestId('pdm-import-result')).toBeVisible();
  await page.getByTestId('pdm-import-close-btn').click();

  // 화면은 새 목록과 버전을 보이고, 편집하던 값·검색어·선택은 그대로다.
  expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion + 1);
  await expect(page.getByTestId('pdm-scope-summary')).toContainText(`v${before.scopeVersion + 1}`);
  await expect(page.getByTestId('pdm-bom-list')).toContainText('ASM-1');
  await expect(page.getByTestId('pdm-bom-filter-input')).toHaveValue('-1');
  await expect(page.getByTestId(`pdm-bom-row-${drafting.id}`)).toHaveAttribute('aria-current', 'true');
  await expect(quantity).toHaveValue('55');

  const after = (await read<{ item: BomDetail }>(`/boms/${target.id}`)).item;
  expect([after.revision.revisionId, after.rootPartRevisionId]).toEqual([target.revision.revisionId, root.revision.revisionId]);
  expect(after.lines.map((line) => [line.childPartNumber, line.sortNo, line.quantity])).toEqual([['NUT-1', 3, '7'], ['BOLT-1', 8, '2.5'], ['001', 18, '1']]);
  expect(after.lines.slice(0, 2).map((line) => [line.lineKey, line.childPartRevisionId])).toEqual(
    target.lines.map((line) => [line.lineKey, line.childPartRevisionId]),
  );
  // 품목 이름은 어느 BOM에서나 새 이름으로 보이고, 파일에 없는 BOM의 라인은 바뀌지 않는다.
  expect((await read<{ item: BomDetail }>(`/boms/${drafting.id}`)).item.lines).toEqual(
    drafting.lines.map((line) => ({ ...line, childPartName: '육각 볼트' })),
  );
  tracker.assertClean();
});

test('엑셀 일괄 등록: 좁은 화면에서 키보드만으로 진행하고 409 뒤에는 다시 미리보기한다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { id, read, write, part, template } = await seed(request);
  const target = await part('KEY-1', '처음 이름');
  await page.setViewportSize({ width: 375, height: 667 });
  await open(page, `/pdm/bom?scope=${id}`, 'en');

  const trigger = page.getByTestId('pdm-open-import-btn');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const tabTo = async (testId: string) => {
    for (let i = 0; i < 20; i += 1) {
      if (await page.getByTestId(testId).evaluate((el) => el === document.activeElement)) return;
      await page.keyboard.press('Tab');
    }
    throw new Error(`Tab으로 닿지 않습니다: ${testId}`);
  };
  await tabTo('pdm-import-file-btn');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')]);
  await chooser.setFiles(fill(template, [['KEY-1', '엑셀 이름', '', 'EA']], []));
  await tabTo('pdm-import-preview-btn');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pdm-import-updates')).toContainText('처음 이름');

  await write('put', `/parts/${target.id}`, { name: '화면 이름', unit: 'EA' });
  await tabTo('pdm-import-confirm');
  await page.keyboard.press('Space');
  await tabTo('pdm-import-commit-btn');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pdm-import-stale')).toBeVisible();
  await expect(page.getByTestId('pdm-import-file-name')).toContainText('합성 자재.xlsx');
  await assertNoPageHorizontalOverflow(page);

  await tabTo('pdm-import-preview-btn');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pdm-import-updates')).toContainText('화면 이름');
  await expect(page.getByTestId('pdm-import-confirm')).not.toBeChecked();
  await tabTo('pdm-import-confirm');
  await page.keyboard.press('Space');
  await assertNoPageHorizontalOverflow(page);
  await tabTo('pdm-import-commit-btn');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pdm-import-result')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect((await read<PdmItemsResponse<Part>>('/parts')).items.map((item) => item.name)).toEqual(['엑셀 이름']);
  tracker.assertClean();
});

for (const width of [375, 1440]) test(`동일 EBOM 초안 보호 및 저장 후 엑셀 재시도 ${width}`, async ({ page, request }) => {
  const { id, read, part, bom, template } = await seed(request);
  const root = await part('ROOT-PM', '조립품');
  const bolt = await part('BOLT-PM', '볼트');
  const nut = await part('NUT-PM', '너트');
  const target = await bom(root, [[nut, '7', 3], [bolt, '2', 8]]);
  await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
  await open(page, `/pdm/bom?scope=${id}&bom=${target.id}`, width === 375 ? 'ko' : 'en');
  await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
  const quantity = page.locator('input[name="quantity"]');
  await quantity.fill('55');
  const file = fill(template, [['WASHER', '와셔', '', 'EA']], [
    ['ROOT-PM', 'NUT-PM', 3.5, 'EA', '새 비고'], ['ROOT-PM', 'WASHER', 1, 'EA'],
  ]);
  const preview = async (retry = false) => {
    await page.getByTestId('pdm-open-import-btn').click();
    if (retry) {
      await expect(page.getByTestId('pdm-import-file-name')).toContainText(file.name);
      await expect(page.getByTestId('pdm-import-preview')).toHaveCount(0);
    } else {
      await page.getByTestId('pdm-import-file-input').setInputFiles(file);
    }
    await page.getByTestId('pdm-import-preview-btn').click();
    await expect(page.getByTestId('pdm-import-updates')).toContainText('새 비고');
    await expect(page.getByTestId('pdm-import-additions')).toContainText('WASHER');
  };
  const detail = async () => (await read<{ item: BomDetail }>(`/boms/${target.id}`)).item;
  await preview();
  const before = await read<PdmScope>();
  const commit = page.getByTestId('pdm-import-commit-btn');
  await expect(page.getByTestId('pdm-import-draft')).toContainText('ROOT-PM');
  await expect(commit).toBeDisabled();
  await expect(page.getByTestId('pdm-import-file-name')).toContainText('합성 자재.xlsx');
  const updates = page.getByTestId('pdm-import-updates');
  expect(await updates.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await assertNoPageHorizontalOverflow(page);
  await page.getByTestId('pdm-import-close-btn').click();
  await expect(quantity).toHaveValue('55');
  expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion);
  expect((await detail()).lines).toEqual(target.lines);

  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(target.id) && r.ok()),
    page.getByTestId('bom-save-btn').click(),
  ]);
  await preview(true);
  await expect(page.getByTestId('pdm-import-confirm')).not.toBeChecked();
  await page.getByTestId('pdm-import-confirm').check();
  await commit.click();
  await expect(page.getByTestId('pdm-import-result')).toBeVisible();
  await page.getByTestId('pdm-import-close-btn').click();
  await expect(page.getByTestId('bom-tree')).toContainText('와셔');
  await expect(quantity).toHaveValue('55');
  expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion + 2);
  expect((await detail()).lines.map((line) => [line.childPartNumber, line.quantity, line.note])).toEqual([
    ['NUT-PM', '3.5', '새 비고'], ['BOLT-PM', '55', null], ['WASHER', '1', null],
  ]);
});

/** 실제 서버가 받은 반영의 응답만 끊는다. 상세 재조회는 [reread]에 따라 붙잡거나 끊고, release로 되돌린다. */
async function loseCommitResponse(page: Page, bomId: string, reread: 'delayed' | 'failed') {
  const state = { commits: 0, status: 0 };
  let blocked = false;
  let release = () => {};
  const released = new Promise<void>((done) => { release = done; });
  await page.route('**/import/commit', async (route) => {
    state.commits += 1;
    const response = await route.fetch();
    state.status = response.status();
    blocked = true;
    await route.abort('connectionreset');
  });
  await page.route((url) => url.pathname.endsWith(`/boms/${bomId}`), async (route) => {
    if (!blocked || route.request().method() !== 'GET') return route.fallback();
    if (reread === 'failed') return route.abort('connectionreset');
    await released;
    // 다시 조회하면 붙잡힌 앞선 요청은 화면이 이미 취소했다.
    return route.fallback().catch(() => undefined);
  });
  return { state, release: () => { blocked = false; release(); } };
}

for (const width of [375, 1440]) for (const reread of ['delayed', 'failed'] as const) {
  test(`엑셀 반영 응답 유실: 재조회 ${reread} 동안 이전 행을 막고 다음 저장이 반영된 행을 보존한다 ${width}`, async ({ page, request }) => {
    const { id, read, part, bom, template } = await seed(request);
    const root = await part('ROOT-LOST', '조립품');
    const bolt = await part('BOLT-LOST', '볼트');
    const nut = await part('NUT-LOST', '너트');
    const target = await bom(root, [[nut, '7', 3], [bolt, '2', 8]]);
    const lines = async () =>
      (await read<{ item: BomDetail }>(`/boms/${target.id}`)).item.lines.map((line) => [line.childPartNumber, line.quantity, line.note]);
    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await open(page, `/pdm/bom?scope=${id}&bom=${target.id}`, width === 375 ? 'ko' : 'en');
    await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
    const quantity = page.locator('input[name="quantity"]');
    await expect(quantity).toHaveValue('2');
    const network = await loseCommitResponse(page, target.id, reread);

    await page.getByTestId('pdm-open-import-btn').click();
    await page.getByTestId('pdm-import-file-input').setInputFiles(
      fill(template, [['WASHER', '와셔', '', 'EA']], [['ROOT-LOST', 'NUT-LOST', 3.5, 'EA', '새 비고'], ['ROOT-LOST', 'WASHER', 1, 'EA']]),
    );
    await page.getByTestId('pdm-import-preview-btn').click();
    await expect(page.getByTestId('pdm-import-child-bom-note')).toBeVisible();
    await page.getByTestId('pdm-import-confirm').check();
    const before = await read<PdmScope>();
    await page.getByTestId('pdm-import-commit-btn').click();
    await expect(page.getByTestId('pdm-import-retry-note')).toBeVisible();
    expect(network.state.status).toBe(200);
    const imported = [['NUT-LOST', '3.5', '새 비고'], ['BOLT-LOST', '2', null], ['WASHER', '1', null]];
    expect(await lines()).toEqual(imported);
    await assertNoPageHorizontalOverflow(page);
    await page.getByTestId('pdm-import-close-btn').click();

    const check = page.getByTestId('pdm-bom-import-check');
    await expect(check).toContainText(reread === 'delayed' ? '불러오는 중' : '불러오지 못했습니다');
    await expect(quantity).toBeHidden();
    await expect(page.getByTestId('bom-save-btn')).toBeHidden();
    await assertNoPageHorizontalOverflow(page);
    network.release();
    if (reread === 'failed') {
      await page.getByTestId('pdm-bom-import-recheck-btn').focus();
      await page.keyboard.press('Enter');
    }
    await expect(check).toHaveCount(0);
    await expect(page.getByTestId('bom-tree')).toContainText('와셔');
    await quantity.fill('55');
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(target.id) && r.ok()),
      page.getByTestId('bom-save-btn').click(),
    ]);
    const final = [['NUT-LOST', '3.5', '새 비고'], ['BOLT-LOST', '55', null], ['WASHER', '1', null]];
    expect(await lines()).toEqual(final);
    expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion + 2);

    await page.getByTestId('pdm-open-import-btn').click();
    await expect(page.getByTestId('pdm-import-file-name')).toContainText('합성 자재.xlsx');
    expect(network.state.commits).toBe(1);
    await page.reload();
    await expect(page.getByTestId('bom-tree')).toContainText('와셔');
    await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
    await expect(quantity).toHaveValue('55');
    expect(await lines()).toEqual(final);
  });
}

for (const width of [375, 1440]) {
  test(`엑셀 반영이 재조회보다 늦게 저장되면 이전 행의 초안이 덮어쓰지 못한다 ${width}`, async ({ page, request }) => {
    const { id, read, part, bom, template } = await seed(request);
    const root = await part('ROOT-LATE', '조립품');
    const bolt = await part('BOLT-LATE', '볼트');
    const nut = await part('NUT-LATE', '너트');
    const target = await bom(root, [[nut, '7', 3], [bolt, '2', 8]]);
    const lines = async () =>
      (await read<{ item: BomDetail }>(`/boms/${target.id}`)).item.lines.map((line) => [line.childPartNumber, line.quantity, line.note]);
    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await open(page, `/pdm/bom?scope=${id}&bom=${target.id}`);
    // 브라우저의 연결은 끊기고 요청은 중간에 남았다가, 화면이 이전 버전을 다시 조회한 뒤에 서버에 닿는다.
    let deliver: () => Promise<number> = () => Promise.reject(new Error('반영을 보내지 않았습니다.'));
    await page.route('**/import/commit', async (route) => {
      const sent = route.request();
      const headers = await sent.allHeaders();
      const data = sent.postDataBuffer()!;
      deliver = async () =>
        (await request.post(sent.url(), {
          headers: { 'X-Demo-User': 'engineer', 'If-Match': headers['if-match'], 'Content-Type': headers['content-type'] }, data,
        })).status();
      await route.abort('connectionreset');
    });
    await page.getByTestId('pdm-open-import-btn').click();
    await page.getByTestId('pdm-import-file-input').setInputFiles(
      fill(template, [['WASHER', '와셔', '', 'EA']], [['ROOT-LATE', 'NUT-LATE', 3.5, 'EA', '새 비고'], ['ROOT-LATE', 'WASHER', 1, 'EA']]),
    );
    await page.getByTestId('pdm-import-preview-btn').click();
    await page.getByTestId('pdm-import-confirm').check();
    await page.getByTestId('pdm-import-commit-btn').click();
    await expect(page.getByTestId('pdm-import-retry-note')).toBeVisible();
    await page.getByTestId('pdm-import-close-btn').click();

    // 아직 저장되지 않았으므로 다시 조회한 뒤 편집할 수 있다.
    await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
    const quantity = page.locator('input[name="quantity"]');
    await quantity.fill('55');
    expect(await deliver()).toBe(200);
    await page.getByTestId('bom-save-btn').click();
    const overtaken = page.getByTestId('pdm-bom-import-overtaken');
    await expect(overtaken).toBeVisible();
    await expect(page.getByTestId('bom-past-draft')).toHaveValue(/"quantity": "55"/);
    await expect(page.getByTestId('bom-conflict-rebase-btn')).toBeHidden();
    await assertNoPageHorizontalOverflow(page);
    expect(await lines()).toEqual([['NUT-LATE', '3.5', '새 비고'], ['BOLT-LATE', '2', null], ['WASHER', '1', null]]);

    await page.getByTestId('bom-past-discard').click();
    await page.getByTestId('pdm-bom-discard-confirm').click();
    await expect(overtaken).toHaveCount(0);
    await expect(page.getByTestId('bom-tree')).toContainText('와셔');
    await quantity.fill('55');
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(target.id) && r.ok()),
      page.getByTestId('bom-save-btn').click(),
    ]);
    await page.reload();
    await expect(page.getByTestId('bom-tree')).toContainText('와셔');
    expect(await lines()).toEqual([['NUT-LATE', '3.5', '새 비고'], ['BOLT-LATE', '55', null], ['WASHER', '1', null]]);
  });
}

for (const width of [375, 1440]) {
  test(`순환 행은 오류에만 보이고 고친 파일을 다시 고르면 같은 건수로 반영한다 ${width}`, async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const { id, read, part, bom, template } = await seed(request);
    const root = await part('CYC-ROOT', '조립품');
    const child = await part('CYC-N', '하위');
    const target = await bom(root, [[child, '1', 3]]);
    const before = await read<PdmScope>();
    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await open(page, `/pdm/bom?scope=${id}&bom=${target.id}`);
    await page.getByTestId('pdm-open-import-btn').click();
    const input = page.getByTestId('pdm-import-file-input');
    const summary = page.getByTestId('pdm-import-preview').getByRole('row');
    const errors = page.getByTestId('pdm-import-errors');
    const counts = async () => (await summary.allInnerTexts()).map((text) => text.trim().split(/\s+/).join(' '));
    const shows = async (expected: string[]) => {
      const shown = await counts();
      expected.forEach((line) => expect(shown).toContain(line));
    };

    // 순환뿐인 파일은 신규도 변경도 없다.
    await input.setInputFiles(fill(template, [], [['CYC-N', 'CYC-ROOT', 2, 'EA']]));
    await page.getByTestId('pdm-import-preview-btn').click();
    await expect(errors).toContainText('BOM 2행');
    await shows(['품목 0 0 0', 'BOM 0 0 0', 'BOM 라인 0 0 0']);
    await expect(page.getByTestId('pdm-import-additions')).toHaveCount(0);
    await expect(page.getByTestId('pdm-import-commit-btn')).toBeDisabled();

    // 정상 신규·변경이 섞이면 그 행만 남는다.
    const parts = [['CYC-NEW', '새 부품', '', 'EA'], ['CYC-N', '새 하위', '', 'EA']];
    await input.setInputFiles(fill(template, parts, [['CYC-N', 'CYC-ROOT', 2, 'EA'], ['CYC-N', 'CYC-NEW', 4, 'EA']]));
    await page.getByTestId('pdm-import-preview-btn').click();
    await expect(errors).toContainText('BOM 2행');
    await shows(['품목 1 1 0', 'BOM 1 0 0', 'BOM 라인 1 0 0']);
    await expect(page.getByTestId('pdm-import-additions')).toContainText('BOM 3행');
    await expect(page.getByTestId('pdm-import-additions')).not.toContainText('BOM 2행');
    await expect(page.getByTestId('pdm-import-updates')).toContainText('새 하위');
    await expect(page.getByTestId('pdm-import-confirm')).toHaveCount(0);
    await expect(page.getByTestId('pdm-import-commit-btn')).toBeDisabled();
    await assertNoPageHorizontalOverflow(page);
    expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion);

    await input.setInputFiles(fill(template, parts, [['CYC-N', 'CYC-NEW', 4, 'EA']]));
    await expect(page.getByTestId('pdm-import-preview')).toHaveCount(0);
    await page.getByTestId('pdm-import-preview-btn').click();
    await expect(page.getByTestId('pdm-import-additions')).toContainText('BOM 2행');
    await expect(errors).toHaveCount(0);
    await shows(['품목 1 1 0', 'BOM 1 0 0', 'BOM 라인 1 0 0']);
    await page.getByTestId('pdm-import-confirm').check();
    await page.getByTestId('pdm-import-commit-btn').click();
    await expect(page.getByTestId('pdm-import-result')).toBeVisible();

    expect((await read<PdmScope>()).scopeVersion).toBe(before.scopeVersion + 1);
    expect((await read<{ item: BomDetail }>(`/boms/${target.id}`)).item.lines).toEqual(target.lines.map((line) => ({ ...line, childPartName: '새 하위' })));
    const boms = (await read<PdmItemsResponse<{ id: string; rootPartNumber: string }>>('/boms')).items;
    const created = boms.find((item) => item.rootPartNumber === 'CYC-N')!;
    expect((await read<{ item: BomDetail }>(`/boms/${created.id}`)).item.lines.map((line) => [line.childPartNumber, line.quantity])).toEqual([['CYC-NEW', '4']]);
    tracker.assertClean();
  });
}
