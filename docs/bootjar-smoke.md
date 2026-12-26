# 배포 파일 기동 확인

배포 파일(`bootJar`)을 일회용 환경에서 띄워 노출 경로와 운영 프로파일의 보호 상태를 확인하는 절차다. 실제 서버와 운영 DB에는 쓰지 않는다.

`bootJar`를 만들 때마다 `:plm-app:verifyBootJarContents`가 Swagger 화면, 계약 파일, webjar가 들어 있지 않은지 라이브러리 안까지 열어 확인한다. 아래는 실제로 띄워야 알 수 있는 것만 다룬다.

## 준비

Java 21, Docker, `curl`이 필요하다. 명령은 bash에서 저장소 루트 기준이다.

```bash
./gradlew clean :plm-app:bootJar
JAR=$(ls plm-app/build/libs/*.jar)
WORK=$(mktemp -d)
code() { for p in "$@"; do curl -s -o /dev/null -w "%{http_code} $p\n" -H 'X-Demo-User: pm' "http://127.0.0.1:$PORT$p"; done; }
```

## 1. `local`에서 Swagger가 닫혀 있다

```bash
PORT=8091
PLM_LOCAL_DB="$WORK/db" PLM_VAULT_ROOT="$WORK/vault" java -jar "$JAR" --spring.profiles.active=local --server.port=$PORT &
# "Started PlmStudioApplication"이 나온 뒤
code /swagger-ui /swagger-ui/index.html /swagger-ui/pms.yaml /swagger-ui/pdm.yaml /webjars/
kill %1
```

모두 404여야 한다. `bootRun`으로 띄우면 `/swagger-ui`는 302, 나머지 세 파일은 200이다.

## 2. `prod`가 빈 MySQL에서 기동하고 미인증 보호 API 요청에 401을 반환한다

비밀번호는 이 컨테이너에서만 쓰고 버리는 값이다.

```bash
export DB_URL=jdbc:mysql://127.0.0.1:3307/plm_smoke DB_USER=plm DB_PASSWORD=$(openssl rand -hex 12)
docker run -d --name plm-smoke -p 127.0.0.1:3307:3306 \
  -e MYSQL_DATABASE=plm_smoke -e MYSQL_USER=plm -e MYSQL_PASSWORD="$DB_PASSWORD" -e MYSQL_RANDOM_ROOT_PASSWORD=yes mysql:8.0.40
until docker exec plm-smoke mysql --protocol=TCP -h127.0.0.1 -uplm -p"$DB_PASSWORD" -e 'select 1' plm_smoke; do sleep 2; done

PORT=8092
java -jar "$JAR" --spring.profiles.active=prod --server.port=$PORT &
# "Started PlmStudioApplication"이 나온 뒤
code /api/v1/me /api/v1/projects /api/v1/pdm/scopes                  # 모두 401
code /api/v1/demo/users /swagger-ui /webjars/ /h2-console            # 모두 404
docker exec plm-smoke mysql -uplm -p"$DB_PASSWORD" plm_smoke \
  -e 'select count(*), sum(success), max(version) from flyway_schema_history'   # 두 수가 같고 마지막 버전이 최신 SQL
kill %1
```

`code`는 `X-Demo-User: pm`을 함께 보낸다. 세션이 없으므로 401이어야 한다. 로그인한 사용자는 세션과 업무 권한을 확인하고 쓰기에서는 CSRF를 검사한다. 이 시험은 파일 저장소를 켜지 않는다. 두 슬롯의 파일 검증은 [공유 볼륨 절차](guide/operations.md#shared-volume)에 따라 별도 환경에서 수행한다.

## 3. 데모를 켠 `prod`는 기동을 거부한다

2번과 같은 셸에서 실행한다. `DB_URL` 등이 없으면 데모가 아니라 데이터소스 때문에 멈춘다.

```bash
java -jar "$JAR" --spring.profiles.active=prod --plm.demo-mode.enabled=true; echo "종료 코드 $?"
```

`prod 프로파일에서는 데모 모드와 시드를 켤 수 없습니다.`를 남기고 0이 아닌 코드로 끝나야 한다. `PLM_DEMO`와 `PLM_SEED`는 `local`과 `test`만 읽는다. `prod`에 넣으면 거부하지 않고 무시하며, 데모는 꺼져 있고 미인증 보호 API 요청은 401이다.

## 정리

```bash
docker rm -f plm-smoke; unset DB_URL DB_USER DB_PASSWORD; rm -r "$WORK"
```

## 실행 기록

| 날짜 | 환경 | 결과 |
|---|---|---|
| 2026-12-24 | Linux, OpenJDK 21.0.13, MySQL 8.0.40 | 1번 모두 404. `bootRun`은 302와 200. 2번 마이그레이션 22건 성공(`202612230020`까지), 보호 API 401, 나머지 404. 3번 종료 코드 1, `PLM_DEMO=true`는 무시되고 401. Swagger를 일반 의존성으로 바꾸면 `bootJar`가 파일 23개를 찾고 실패 |

운영 서버, 운영 인증, 프록시를 앞에 둔 구성은 확인하지 않았다.
