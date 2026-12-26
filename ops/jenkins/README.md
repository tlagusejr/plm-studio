# PLM Studio 수동 릴리스 빌드

운영자가 공개 저장소의 현재 `main` 한 커밋을 선택한다. 성공한 Jenkins 빌드 번호별로
`release.zip` 하나를 보관한다. 서버 시작, 설치, 트래픽 전환, 자동 실행은 하지 않는다.

## 준비

- Jenkins에 Pipeline(Declarative, SCM Step, Basic Steps, Nodes and Processes와 의존성)과 Git 플러그인이 필요하다.
  운영자만 실행할 수 있는 단일 Pipeline 작업에서 저장소
  `https://github.com/tlagusejr/plm-studio.git`의 `*/main`, 루트 `Jenkinsfile`만 사용한다.
  자격 증명, 예약, webhook, SCM 폴링, 상위 작업 연결은 두지 않는다. Replay, 작업 설정 변경과
  빌드 번호 재설정 권한은 일반 실행자에게 주지 않는다.
- 컨트롤러와 분리한 Linux ARM64 전용 에이전트 하나에 `plm-build` 라벨을 붙인다.
  전용 비특권 계정에 쓰기 가능한 전용 작업공간과 의존성 캐시만 제공한다.
  컨트롤러 실행 슬롯, Docker 소켓, 호스트 제어, 운영 DB·서비스 계정, Git 자격 증명은 필요 없다.
  다른 작업이나 사용자와 작업공간을 공유하지 않는다. 시작과 종료 때 작업공간을 비운다.
- Git CLI, POSIX sh, CA 인증서, JDK 21(`JAVA_HOME`과 PATH 일치), Node 24와 npm,
  Python 3.13(`python3.13`, 표준 라이브러리)을 준비한다. Gradle은 저장소 래퍼를 쓴다.
  GitHub와 공개 Actions API, Gradle 배포판·플러그인, Maven과 npm 의존성에 HTTPS 접근이 필요하다.
  Git URL 재작성, 별도 Gradle 초기화 스크립트, 테스트 생략 옵션이나 환경별 웹 설정을 넣지 않는다.

## 실행과 판정

1. 공개 저장소 main의 소문자 40자리 SHA와 해당 push의 `ci.yml` 성공을 확인한다.
   Jenkins에서 **Build with Parameters**로 `RELEASE_SHA`만 입력한다.
   첫 실행에서 매개변수가 아직 등록되지 않았다면 빈 SHA로 중단된 뒤 다시 수동 실행한다.
   동시 실행은 대기하고 90분을 넘으면 중단한다. 특정 단계에서 재시작할 수 없다.
2. Git 체크아웃, 원격 main, SHA가 일치해야 한다. 공개 API의 해당 커밋 최신 push 실행에서
   같은 시도의 `build-test`, `e2e`, `integration-gate`, `mysql-8.0` 네 건 모두 성공해야 한다.
   일부 작업만 재실행한 시도는 거절한다. 필요하면 GitHub에서 전체 CI가 끝난 뒤 다시 실행한다.
3. 새 체크아웃에서 `./gradlew --no-daemon --parallel --max-workers=2 clean check :plm-app:bootJar --warning-mode all`,
   frontend의 `npm ci`, `npm run test:run`, `npm run build`를 순서대로 실행한다.
   별도 전용 에이전트의 깨끗한 사본에서 같은 검증과 빌드·패키징을 직접 호출할 수도 있다.
   `python3.13 -I ops/jenkins/release.py build "$RELEASE_SHA" "$BUILD_NUMBER"`에 양의 빌드 번호가 필요하다.
   로컬 파일은 Jenkins 성공 기록을 대신할 수 없다.
4. 임시 ZIP을 다시 열어 확인하고 CI와 main을 재조회한 뒤 한 번에 이름을 바꾼다.
   Jenkins 보관 후에도 묶음과 CI, main을 검사한다. **최종 SUCCESS인 번호**의 파일만 사용한다.
   마지막 검사 이후에도 main은 바뀔 수 있으므로 최신 여부는 사용 시 다시 확인한다.
   최신 버전을 가리키는 별칭은 만들지 않는다.

## 묶음과 후속 인계

- `server.jar`는 Spring Boot 실행 JAR 한 개다. `web/index.html`과 `web/assets/`의 JS·CSS는 같은
  빌드의 정적 사이트다. 이 두 구성 요소를 같은 ZIP에서 꺼내 함께 사용한다. 재빌드하거나 번호를 섞지 않는다.
- `manifest.json`의 `schema`는 1이다. `commit`은 전체 SHA, `build`는 Jenkins 번호,
  `ci.id`, `ci.run_number`, `ci.run_attempt`는 GitHub 실행 ID·번호·시도다.
  `files`는 목록 자체를 제외한 ZIP 상대 경로별 `bytes`와 소문자 16진수 `sha256`을 담는다.
  CI 실행은 저장소의 `actions/runs/<id>/attempts/<run_attempt>`에서 대조한다.
- 성공한 빌드에서 받은 ZIP을 빈 디렉터리에 두고 신뢰하는 스크립트 경로로 아래 명령을 실행한다.
  성공 로그의 목록 전체와 출력이 같은지 확인한다. 내부 해시는 서명이 아니므로 출처가 불분명한 파일은 쓰지 않는다.

```sh
python3.13 -I "$SOURCE/ops/jenkins/release.py" verify "$RELEASE_SHA" "$BUILD_NUMBER"
```

## 실패와 보관

조회 실패·API 한도 초과·결과 누락·중복·실패·main 이동·해시 불일치 시 해당 번호를 폐기 대상으로 본다.
보관 직후 실패한 번호에도 ZIP이 보일 수 있다. 이전 성공 번호는 덮어쓰지 않는다.
API 한도 회복, CI 완료 또는 원인 수정 후 현재 SHA로 처음부터 새 빌드를 시작한다.
이전 작업공간의 파일을 복사하거나 검증 단계를 생략하지 않는다.
Jenkins 보관 정책은 최근 빌드 기록 20건, 산출물은 최근 5회 빌드 범위다.
Jenkins가 별도로 보호하는 마지막 성공이나 영구 보존 지정 빌드는 예외다.

## 검증 범위

저장소 루트에서 `python3.13 ops/jenkins/test_release.py -v`를 실행한다.
격리된 임시 디렉터리와 합성 응답으로 성공·거절·이전 결과 보존을 확인한다.
테스트 대역은 테스트에서만 주입한다. 실제 진입점은 CI 파일이나 대체 URL, 임의 명령을 받지 않는다.
Mac에서 실행한 빌드와 ZIP 검사에는 실제 Jenkins 실행이 포함되지 않는다.
승인된 별도 환경에서 운영자가 수동 원인 판정, ARM64 런타임, 직렬화, 실패 시 보관 상태와 정리 정책을 확인해야 한다.
