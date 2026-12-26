import type { Locale } from './I18nContext';

export interface LocalizedNameItem {
  nameKo?: string | null;
  nameEn?: string | null;
}

/**
 * 공통 코드·화면 다국어 항목({ nameKo, nameEn })에서 현재 언어에 맞는 라벨을 반환한다.
 * 해당 언어 값이 비어 있으면 반대 언어 값으로 폴백하고, 둘 다 없으면 빈 문자열을 반환한다.
 */
export function localizedName(item: LocalizedNameItem | null | undefined, locale: Locale): string {
  if (!item) return '';
  const ko = typeof item.nameKo === 'string' ? item.nameKo.trim() : '';
  const en = typeof item.nameEn === 'string' ? item.nameEn.trim() : '';
  if (locale === 'en') {
    return en || ko;
  }
  return ko || en;
}
