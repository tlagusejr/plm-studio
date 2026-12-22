import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  SAMPLE_SHA256_V1,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VISUAL_DIR = path.resolve(__dirname, '..', 'test-results', 'visual');

test.describe('Visual QA 10-Shot Capture (Desktop 1440x900 & Mobile 390x844)', () => {
  test.beforeAll(() => {
    fs.mkdirSync(VISUAL_DIR, { recursive: true });
  });

  test('captures all 10 Visual QA screenshots with zero errors and no horizontal overflow', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);

    // Find seeded NPD-001 project (or create a clean fallback if absent)
    const listRes = await request.get('/api/v1/projects', { headers: { 'X-Demo-User': 'pm' } });
    expect(listRes.ok()).toBeTruthy();
    const projects = ((await listRes.json()) as { items: Array<{ id: string; code: string }> }).items;
    const npd001 = projects.find((p) => p.code === 'NPD-001') ?? projects[0];
    expect(npd001, 'Seeded NPD-001 project is required for Visual QA').toBeTruthy();

    // Desktop 1440x900 (8 screenshots)
    await page.setViewportSize({ width: 1440, height: 900 });

    // 01-dashboard.png
    await page.goto('/dashboard');
    await switchDemoUser(page, 'pm');
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '01-dashboard.png'), fullPage: true });

    // 02-project.png
    await page.goto(`/projects/${npd001.id}?tab=overview`);
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '02-project.png'), fullPage: true });

    // 03-gate-blocked.png
    await page.goto(`/projects/${npd001.id}?tab=gates`);
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '03-gate-blocked.png'), fullPage: true });

    // 04-wbs-gantt.png
    await page.goto(`/projects/${npd001.id}?tab=wbs`);
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '04-wbs-gantt.png'), fullPage: true });

    // 05-revisions.png
    await page.goto(`/projects/${npd001.id}?tab=deliverables`);
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '05-revisions.png'), fullPage: true });

    // 06-inbox.png (as qa who has seeded pending approval on NPD-002)
    await page.goto('/approvals?box=mine');
    await switchDemoUser(page, 'qa');
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '06-inbox.png'), fullPage: true });

    // 07-risk.png
    await page.goto(`/projects/${npd001.id}?tab=tickets`);
    await switchDemoUser(page, 'pm');
    await waitForFontsAndIdle(page);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '07-risk.png'), fullPage: true });

    // 08-gate-passed.png — create an isolated project and pass PLAN gate cleanly so NPD-001 stays intact
    const passCode = uniqueProjectCode('VQA');
    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code: passCode,
        name: `게이트 통과 스냅샷 ${passCode}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [{ userId: users.qa.id, role: 'APPROVER' }],
      },
    });
    const passProj = (await createRes.json()) as { id: string; projectVersion: number };
    const passGates = ((await (await request.get(`/api/v1/projects/${passProj.id}/gates`, { headers: { 'X-Demo-User': 'pm' } })).json()) as {
      items: Array<{ id: string; stage: string }>;
    }).items;
    const planGate = passGates.find((g) => g.stage === 'PLAN')!;

    let ver = passProj.projectVersion;
    const dEnv = (await (
      await request.post(`/api/v1/projects/${passProj.id}/deliverables`, {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
        data: { gateId: planGate.id, title: '기획 승인 기준서', ownerId: users.pm.id, required: true },
      })
    ).json()) as { projectVersion: number; result: { id: string } };
    ver = dEnv.projectVersion;

    const rEnv = (await (
      await request.post(`/api/v1/projects/${passProj.id}/deliverables/${dEnv.result.id}/revisions`, {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
        data: { note: '승인용 최종본', fileName: 'plan_final_v1.pdf', sizeBytes: 8192, sha256: SAMPLE_SHA256_V1 },
      })
    ).json()) as { projectVersion: number; result: { id: string } };
    ver = rEnv.projectVersion;

    const subD = (await (
      await request.post(
        `/api/v1/projects/${passProj.id}/deliverables/${dEnv.result.id}/revisions/${rEnv.result.id}/submit`,
        {
          headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
          data: { approverIds: [users.qa.id] },
        },
      )
    ).json()) as { projectVersion: number; result: { id: string } };
    ver = subD.projectVersion;

    const appD = (await (
      await request.post(`/api/v1/approvals/${subD.result.id}/approve`, {
        headers: { 'X-Demo-User': 'qa', 'If-Match': `"${ver}"` },
        data: { comment: '산출물 승인' },
      })
    ).json()) as { projectVersion: number };
    ver = appD.projectVersion;

    const subG = (await (
      await request.post(`/api/v1/projects/${passProj.id}/gates/${planGate.id}/submit`, {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
        data: { approverIds: [users.qa.id] },
      })
    ).json()) as { projectVersion: number; result: { id: string } };
    ver = subG.projectVersion;

    await request.post(`/api/v1/approvals/${subG.result.id}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${ver}"` },
      data: { comment: 'PLAN 게이트 통과 승인' },
    });

    await page.goto(`/projects/${passProj.id}?tab=gates`);
    await switchDemoUser(page, 'pm');
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('gate-baseline-PLAN')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '08-gate-passed.png'), fullPage: true });

    // Mobile 390x844 (2 screenshots)
    await page.setViewportSize({ width: 390, height: 844 });

    // 09-mobile-shell.png (drawer menu open)
    await page.goto('/dashboard');
    await waitForFontsAndIdle(page);
    await page.getByTestId('mobile-menu-button').click();
    await expect(page.getByTestId('mobile-nav-drawer')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '09-mobile-shell.png'), fullPage: false });

    // 10-mobile-wbs.png (WBS + Gantt with internal horizontal scroll, zero page overflow)
    await page.goto(`/projects/${npd001.id}?tab=wbs`);
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('gantt-scroll-container')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(VISUAL_DIR, '10-mobile-wbs.png'), fullPage: true });

    tracker.assertClean();
  });
});
