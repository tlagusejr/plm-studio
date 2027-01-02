import { expect, it } from 'vitest';
import { translate } from '../../src/i18n/I18nContext';

it.each([1, 2])('가려진 프로젝트 %i건의 영어 문구가 건수와 맞다', (count) => {
  const text = translate('en', 'projects.noMatchHint', { count });
  expect(text).toContain(String(count));
  // 건수 뒤에 복수 명사나 동사를 붙이면 한 건일 때 틀린다.
  expect(text).not.toMatch(/\d+ projects|\bare\b/);
});
