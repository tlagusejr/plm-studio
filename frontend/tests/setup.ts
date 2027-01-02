import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// CI는 한 러너에서 Gradle과 Vitest를 함께 실행해 첫 화면이 기본 1초 안에 나오지 않을 수 있다. 테스트 전체 제한은 vite.config.ts의 testTimeout이다.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});
