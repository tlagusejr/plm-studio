# 배포 전 데이터 점검

최근 변경으로 배포 전에 기존 데이터에서 두 가지를 확인해야 한다. 이 문서는 읽기 전용 SQL로 찾는 방법과 발견했을 때 할 일을 적는다.

**실제 DB에서의 실행은 오너가 따로 승인한다.** 이 SQL은 합성 데이터로만 확인했고 실제 데이터에는 아직 실행하지 않았다.

## 실행

MySQL 8.0에서 SELECT 권한만 있는 계정으로 실행한다. 모든 파일은 SELECT 한 문장이다.

```bash
{ echo 'START TRANSACTION READ ONLY;'
  for check in eco-needs-resubmit bom-depth-over-limit bom-depth-deepest; do
    echo "SELECT '$check' AS predeploy_check;"; cat "tools/checks/$check.sql"
  done
  echo 'COMMIT;'
} | mysql --default-character-set=utf8mb4 --table -h <주소> -u <읽기 전용 계정> -p <스키마>
```

점검마다 이름이 먼저 나온다. 이름 다음에 표가 없으면 그 점검의 결과가 없는 것이다.

결과에는 ID, 번호, 유형 코드, 개수만 나온다. 품명, 제목, 사유는 나오지 않는다. 그래도 번호가 들어 있으므로 결과를 이슈나 PR에 그대로 붙이지 않고 건수만 적는다.

운영에서는 부하가 적은 시간에 실행한다. BOM 점검은 라인 테이블 전체를 읽는다.

## 1. 재상신이 필요한 결재 중 ECO

`tools/checks/eco-needs-resubmit.sql`. 결과가 없으면 정상이다.

변경 전 개정이 가장 최근 발행본이 아니면 최종 승인이 409 `RELEASE_BLOCKED`로 막힌다. 한 행이 문제 있는 대상 하나이고, 한 ECO가 여러 행일 수 있다.

| 열 | 뜻 |
|---|---|
| `from_revision_id` | ECO에 적힌 변경 전 개정. NULL이면 이미 발행본이 있는데 첫 발행으로 적힌 것이다 |
| `latest_released_revision_id` | 지금 가장 최근 발행본. 이 값으로 고쳐야 한다. NULL이면 발행본이 없는데 변경 전 개정이 적힌 것이다 |

**할 일:** 현재 결재자가 반려하거나 상신자가 회수한다. ECO가 초안으로 돌아가면 소유자가 화면에서 그 대상을 제거하고 다시 추가해 저장한 뒤 상신한다. 다시 추가할 때 최근 발행본이 변경 전 개정으로 들어간다. DB를 직접 고치지 않는다.

## 2. 깊이 제한을 넘는 BOM

`tools/checks/bom-depth-over-limit.sql`. 결과가 없으면 정상이다.

기본 제한(100단)보다 깊은 BOM은 트리 화면이 400으로 거절해 열리지 않는다. 서버에서 `PLM_PDM_BOM_MAX_TREE_DEPTH`를 바꿔 쓴다면 SQL 안의 `100`도 같은 값으로 바꾼다. 898까지 쓸 수 있다.

898보다 큰 제한을 쓴다면 이 SQL은 그대로는 항상 빈 결과를 준다. `stop_depth`의 `900`을 제한보다 2 이상 큰 값으로 바꾸고, `START TRANSACTION` 앞에서 `SET SESSION cte_max_recursion_depth`를 그보다 크게 정한다. 아래에서 900이라고 적은 값도 바꾼 값으로 읽는다.

| 열 | 뜻 |
|---|---|
| `depth` | 전개 깊이. 루트의 직접 자품목이 1이다 |
| `revision_sequence_no`, `latest_sequence_no` | 두 값이 같으면 최신 개정이다. 화면이 처음 여는 것은 최신 개정이므로 이것부터 본다 |

`depth`가 **900**이면 세다가 멈춘 것이다. 데이터에 순환이 있거나 실제로 900단 이상이다. 순환은 앱이 저장을 막으므로 있으면 손상된 데이터다. 순환에 든 BOM뿐 아니라 그 위의 BOM도 모두 900으로 나온다. 트리 화면은 순환을 한 바퀴만 펼치므로 열릴 수도 있다.

**할 일**
- 101~899: 품목 구성이 맞는지 소유자에게 확인한다. 어느 쪽이든 제한을 넘는 동안은 BOM 화면이 열리지 않으므로 먼저 `PLM_PDM_BOM_MAX_TREE_DEPTH`를 필요한 만큼 올리고 재시작한다. 구성이 맞다면 그대로 두고, 잘못됐다면 화면에서 BOM을 고친 뒤 제한을 되돌린다. 깊을수록 응답이 빠르게 커진다(`docs/pdm/CONTRACT.md`의 측정값 참고). 엑셀 내보내기는 설정과 무관하게 100단까지다.
- 900: 배포 전에 이슈로 남기고 어느 라인이 되돌아가는지 따로 조사한다.

## 3. 가장 깊은 BOM

`tools/checks/bom-depth-deepest.sql`. 깊은 순서로 10건을 보여 준다. 문제가 없어도 제한까지 얼마나 남았는지 볼 때 쓴다. 순환이 있으면 900인 BOM이 10건을 모두 채울 수 있다.
