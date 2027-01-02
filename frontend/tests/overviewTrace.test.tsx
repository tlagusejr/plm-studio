import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { Audit } from '../src/api/types';
import { jsonResponse } from './httpMocks';
import { FakeBackend, makeProjectState, renderApp, settle } from './lateWriteHarness';

/** 개요 탭의 감사 기록과 PDM 연결. */

let audit: { count: number; restricted: boolean };
const region = () => screen.getByRole('region', { name: '최근 감사 로그' });
const links = () => screen.getByRole('region', { name: 'PDM 모듈 연결' });
const rows = () => within(region()).getAllByRole('row').length - 1;

beforeEach(() => {
  new FakeBackend(makeProjectState('pa', 'A', 5)).install();
  audit = { count: 1, restricted: false };
  const inner = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const res = await inner(input, init);
    if (!String(input).endsWith('/projects/pa/audit') || !res.ok) return res;
    const items = Array.from({ length: audit.count }, (_, i) => ({
      id: `a-${i}`, occurredAt: '2026-12-22T01:00:00Z', actorId: 'u-pm', action: `ACTION_${i}`,
      subjectRef: { module: 'PMS', entityType: 'PROJECT', entityId: 'pa', revisionId: null },
      beforeState: null, afterState: null, traceId: null,
    })) as Audit[];
    return jsonResponse({ ...(await res.json()), items, hasRestrictedItems: audit.restricted });
  });
});

const open = async () => {
  renderApp('/projects/pa?tab=overview');
  await screen.findByTestId('overview-tab');
  await settle();
};

describe('감사 기록의 범위', () => {
  it('읽을 수 없는 기록이 빠졌으면 알린다', async () => {
    audit.restricted = true;
    await open();
    expect(region()).toHaveTextContent('ACTION_0');
    expect(region()).toHaveTextContent('접근 제한된 항목 있음');
  });

  it('모두 읽을 수 없는 기록이면 기록이 없다고 말하지 않는다', async () => {
    audit = { count: 0, restricted: true };
    await open();
    expect(region()).toHaveTextContent('접근 제한된 항목 있음');
    expect(region()).not.toHaveTextContent('감사 기록이 없습니다');
  });

  it('빠진 기록이 없고 50건 이하이면 덧붙이지 않는다', async () => {
    audit.count = 50;
    await open();
    expect(rows()).toBe(50);
    expect(region()).not.toHaveTextContent('접근 제한된 항목 있음');
    expect(region()).not.toHaveTextContent('최근 50건');
  });

  it('50건보다 많으면 최근 50건만 보인다고 적는다', async () => {
    audit.count = 120;
    await open();
    expect(rows()).toBe(50);
    expect(region()).toHaveTextContent('120건 중 최근 50건');
  });
});

describe('PDM 연결이 없을 때의 안내', () => {
  it('없는 기능 대신 게이트 보드의 PDM 대상을 알려 준다', async () => {
    await open();
    expect(links()).toHaveTextContent('연결된 PDM 항목이 없습니다.');
    expect(links()).not.toHaveTextContent('연결할 수 있습니다');
    expect(links()).toHaveTextContent('게이트 보드');
    expect(links()).toHaveTextContent('PDM 대상');
  });
});
