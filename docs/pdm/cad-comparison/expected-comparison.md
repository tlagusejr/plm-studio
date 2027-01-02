# 예제의 예상 비교 결과

모두 지어낸 데이터다. `sample-ebom.csv`는 저장된 EBOM 개정 하나의 직접 하위 라인을 적은 참고표이며 시스템에 가져오는 파일이 아니다. 직접 따라 하려면 시험용 범위에서 같은 품번·수량·단위로 EBOM을 만들어 저장한다. 실제 `lineKey`는 서버가 정하므로 표의 값과 다르다.

아래는 비교 규칙에 따라 적은 기대값이며 실행 결과를 기록한 것이 아니다. 화면의 표시 순서는 다를 수 있다. CAD 행은 원본 파일의 줄 번호다.

## `sample-cad-ko.csv` (단위 있음)

| 품번 | CAD 행: 수량 단위 | EBOM 라인: 수량 단위 | 상태 | 이유 |
|---|---|---|---|---|
| `00120045` | 2: 2.000 EA | demo-line-10: 2 EA | `MATCH` | 소수 끝의 0은 차이가 아니다. 품번 앞의 0은 유지한다. |
| `DEMO-BOLT-M6` | 3: 6 ea | demo-line-20: 8 EA | `QUANTITY_DIFFERENCE` | 단위의 대소문자는 무시하지만 수량이 다르다. |
| `DEMO-SEAL` | 4: 1.5 M | demo-line-30: 1500 MM | `UNIT_DIFFERENCE` | 단위를 환산하지 않는다. |
| `DEMO-COVER` | 5: 1 EA | 없음 | `CAD_ONLY` | CAD 목록에만 있다. |
| `DEMO-LABEL` | 없음 | demo-line-40: 1 EA | `EBOM_ONLY` | EBOM에만 있다. |
| `DEMO-WASHER` | 7: 4 EA, 9: 4 EA | demo-line-50: 8 EA | `DUPLICATE` | CAD에 두 번 나온다. 4와 4를 더해 8과 맞추지 않는다. |
| `DEMO-GASKET` | 10: 1 (단위 없음) | demo-line-60: 1 EA | `MATCH` | 수량만 비교했고 단위는 확인하지 않았다. |
| `demo-clip` | 11: 2 EA | 없음 | `CAD_ONLY` | 품번은 대소문자를 구분한다. |
| `DEMO-CLIP` | 없음 | demo-line-70: 2 EA | `EBOM_ONLY` | 위 `demo-clip`과 다른 품번이다. |

상태별 묶음 수: `MATCH` 2, `QUANTITY_DIFFERENCE` 1, `UNIT_DIFFERENCE` 1, `CAD_ONLY` 2, `EBOM_ONLY` 2, `DUPLICATE` 1. 모두 9묶음이다.

## `sample-cad-en.tsv` (단위 열 없음)

품번, 수량, 행 번호는 위와 같다. 단위가 없으므로 `DEMO-SEAL`만 결과가 달라진다.

| 품번 | CAD 행: 수량 | EBOM 라인: 수량 단위 | 상태 | 이유 |
|---|---|---|---|---|
| `DEMO-SEAL` | 4: 1.5 | demo-line-30: 1500 MM | `QUANTITY_DIFFERENCE` | 단위를 확인할 수 없어 1.5와 1500을 그대로 비교한다. |

상태별 묶음 수: `MATCH` 2, `QUANTITY_DIFFERENCE` 2, `CAD_ONLY` 2, `EBOM_ONLY` 2, `DUPLICATE` 1. 모두 9묶음이다. 양쪽에 다 있는 품번은 모두 단위를 확인하지 않은 결과다.
