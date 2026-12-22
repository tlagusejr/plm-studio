import React from 'react';
import { act, render } from '@testing-library/react';
import { vi } from 'vitest';
import { ApiError, type RequestContext } from '../../src/api/client';
import { SessionProvider, useSession, type SessionContextValue } from '../../src/context/SessionContext';

/** 응답 시점을 테스트가 정하는 요청. 취소 신호를 무시하므로 늦은 응답이 실제로 완료 경로까지 간다. */
export interface Call<T> {
  ctx: RequestContext;
  resolve: (value: T) => Promise<void>;
  reject: (error: unknown) => Promise<void>;
}

export class Controlled<T> {
  calls: Array<Call<T>> = [];

  request = (ctx: RequestContext): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      this.calls.push({
        ctx,
        resolve: (value) => act(async () => resolve(value)),
        reject: (error) => act(async () => reject(error)),
      });
    });
}

export function apiError(status: number, code: string): ApiError {
  return new ApiError(status, { code: code as ApiError['code'], message: code, traceId: 't', violations: [] });
}

export function stubSessionApi(): void {
  const users = ['pm', 'qa'].map((login) => ({ id: `u-${login}`, login, displayName: login, systemRole: 'USER' }));
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const login = new Headers(init?.headers).get('X-Demo-User');
    const body = String(input).endsWith('/me') ? (users.find((u) => u.login === login) ?? users[0]) : { items: String(input).endsWith('/demo/users') ? users : [] };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  });
}

/** 실제 SessionProvider 안에서 훅을 돌리고, 렌더마다의 결과를 모두 기록한다. */
export async function renderScoped<P extends object, R>(hook: (props: P) => R, initial: P) {
  stubSessionApi();
  const frames: Array<{ props: P; login: string; result: R }> = [];
  let session!: SessionContextValue;
  const Probe: React.FC<{ value: P }> = ({ value }) => {
    session = useSession();
    frames.push({ props: value, login: session.currentLogin, result: hook(value) });
    return null;
  };
  const tree = (value: P) => (
    <React.StrictMode>
      <SessionProvider initialLogin="pm">
        <Probe value={value} />
      </SessionProvider>
    </React.StrictMode>
  );
  const view = render(tree(initial));
  await act(async () => {});
  return {
    frames,
    get current(): R {
      return frames[frames.length - 1].result;
    },
    show: (value: P) => act(async () => view.rerender(tree(value))),
    switchUser: (login: string) => act(async () => session.switchUser(login)),
    unmount: () => view.unmount(),
  };
}
