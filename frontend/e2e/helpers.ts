import { expect, type APIRequestContext, type Page } from '@playwright/test';
import type { User } from '../src/api/types';

export interface RuntimeErrorTracker {
  pageErrors: string[];
  consoleErrors: string[];
  serverErrors: string[];
  assertClean: () => void;
}

export function attachRuntimeErrorTracker(page: Page): RuntimeErrorTracker {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Ignore expected 4xx HTTP status console notices triggered by intentional negative tests
      if (!/status of 4\d\d/.test(text)) {
        consoleErrors.push(text);
      }
    }
  });

  page.on('response', (res) => {
    if (res.status() >= 500) {
      serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
    }
  });

  return {
    pageErrors,
    consoleErrors,
    serverErrors,
    assertClean: () => {
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join('\n')}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(serverErrors, `Unexpected 5xx responses: ${serverErrors.join('\n')}`).toEqual([]);
    },
  };
}

export function uniqueProjectCode(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  const ts = Date.now().toString(36).slice(-4).toUpperCase();
  return `${prefix}-${ts}${rand}`;
}

export async function switchDemoUser(page: Page, login: string): Promise<void> {
  const selector = page.getByTestId('demo-user-select');
  await expect(selector).toBeVisible();
  await selector.selectOption(login);
  await page.waitForLoadState('networkidle');
}

export async function waitForFontsAndIdle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    if ('fonts' in document) {
      await document.fonts.ready;
    }
  });
}

export async function assertNoPageHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    dims.scrollWidth,
    `Page horizontal overflow detected: scrollWidth=${dims.scrollWidth}, clientWidth=${dims.clientWidth}`,
  ).toBeLessThanOrEqual(dims.clientWidth + 1);
}

export async function fetchDemoUsers(request: APIRequestContext): Promise<Record<string, User>> {
  const res = await request.get('/api/v1/demo/users');
  expect(res.ok(), `GET /api/v1/demo/users failed with ${res.status()}`).toBeTruthy();
  const data = (await res.json()) as { items: User[] };
  const map: Record<string, User> = {};
  for (const u of data.items) {
    map[u.login.toLowerCase()] = u;
  }
  return map;
}

export const SAMPLE_SHA256_V1 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
export const SAMPLE_SHA256_V2 = '60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752';
