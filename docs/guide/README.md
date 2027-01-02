# 사람이 읽는 문서 안내

`docs/guide/`는 **오너, 사용자, 운영자**가 `plm-studio`의 기능, 로컬 실행·체험 방법, 운영 준비 상태를 빠르게 파악할 수 있도록 정리한 문서 모음입니다.

코드 계약, 테스트 기준선, 브랜치·AI 에이전트 작업 지침 같은 개발 내부 문서는 [내부·개발 문서 안내 (`docs/dev/README.md`)](../dev/README.md)에 따로 모여 있습니다.

## 문서 목록과 추천 읽기 순서

| 순서 | 문서 | 대상 | 다루는 내용 |
|---|---|---|---|
| 1 | [기능 안내](features.md) | 오너 · 사용자 | PMS, PDM, BOM/MBOM, 설계 변경(ECR/ECO/ECN), 공통 결재함, 관리자 기능과 현재 제한·보류 항목 |
| 2 | [빠른 시작·체험 가이드](quickstart.md) | 처음 실행하는 사람 | macOS/Linux·Windows 실행 방법, 데모 계정 7종과 권한 차이, 추천 체험 시나리오, 문제 해결 |
| 3 | [운영·배포 준비 안내](operations.md) | 운영자 · 관리자 | 실행 프로파일(`local`·`test`·`mysql`·`prod`), 환경 변수, MySQL 준비, 배포 전 필수 점검 요약 |
| 4 | [품목·BOM 엑셀 일괄 등록 안내](excel-import.md) | 사용자 | 양식 채우기, 미리보기와 반영, 자주 나는 오류, 한도 |
| 5 | [권한 매트릭스와 감사 검색](admin-audit-search.md) | 관리자 | 역할별 권한 표, 감사 기록 검색 조건, CSV 내보내기 |
| 6 | [채번 규칙과 자동 채번](numbering.md) | 사용자 · 시스템 관리자 | 품목·문서·ECR·ECO 번호 받기, 전역·범위별 규칙과 시작값, 결번과 중복 처리 |
| 7 | [CAD 부품 목록과 EBOM 비교 빠른 시작](../pdm/cad-comparison/README.md) | 사용자 | CSV·TSV·TXT 내보내기, 열 맞추기, 비교 결과와 오류 코드, 예제 |

## 관련 입구

- 저장소 첫 화면: [README.md](../../README.md)
- 개발자·AI 에이전트 문서 모음: [docs/dev/README.md](../dev/README.md)
