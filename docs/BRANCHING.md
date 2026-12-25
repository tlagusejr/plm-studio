# 브랜치 전략

## 브랜치

- `main`은 항상 검증된 안정 브랜치이자 기본 브랜치다. 상시 `develop` 브랜치는 두지 않는다.
- 작업 브랜치는 최신 `main`에서 만든다: `feature/<scope>`, `fix/<scope>`, `refactor/<scope>`.
- 워커마다 독립된 worktree와 브랜치를 쓴다. 한 worktree를 여러 구현 워커가 함께 쓰지 않는다.
- 여러 작업을 함께 검증해야 할 때만 단기 `integration/<stage>`를 만든다. 이 브랜치도 PR로 `main`에 합친다.

## 작업 시작

아래 `origin`은 GitHub 저장소를 가리키는 원격 이름이다. 이름이 다르면 바꿔 쓴다.

```bash
git fetch origin
git worktree add --no-track -b feature/<scope> ../plm-studio-<scope> origin/main
```

## main 머지 조건

모두 만족해야 한다.

1. PR로 올린다.
2. CI의 `integration-gate`와 `mysql-8.0`이 모두 성공한다.
3. 구현에 참여하지 않은 별도 Opus 세션이 읽기 전용으로 검토하고, Critical/High/Medium 지적의 미해결이 0건이다. 오너가 처리를 결정한 지적은 예외이며 PR에 남은 위험으로 적는다. 낮은(Low) 지적은 백로그에 남긴다.

## 병합 방법

- merge commit으로만 병합한다. squash와 rebase는 [마이그레이션 동결 기준](pdm/migration-baselines.json)의 커밋을 기록에서 빠뜨려 게이트를 실패하게 만들 수 있다.
- 머지 직전에 `main`이 앞서 나갔으면 `main`을 작업 브랜치에 합치고 CI를 다시 통과시킨다.

## 금지

- `main`에 직접 push
- 강제 push
- 검사가 실패·미완료·누락된 상태의 머지
- 관리자 권한으로 검사 우회
- `continue-on-error`를 쓰거나 테스트를 삭제·스킵·약화해서 통과시키기
- 오너 승인 없는 배포와 브랜치 삭제

## 이전 브랜치

`pdm-my1-fix-opus`와 `plm-*` 브랜치는 기록으로 보존한다. 새 작업의 기준으로 쓰지 않는다.

## 적용 상태

저장소 보호 규칙은 아직 설정돼 있지 않다. 지금은 이 문서의 규칙을 사람이 지켜야 한다.
