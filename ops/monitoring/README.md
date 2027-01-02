# PLM Studio 모니터링 스택 (Prometheus + Grafana)

Oracle Cloud(ARM64/AMD64) 등 운영 서버에서 PLM Studio의 Spring Boot Actuator/Micrometer 메트릭을 수집·시각화하기 위한 독립 Docker Compose 스택입니다.

## 구성 원칙

- **멀티아키텍처 공식 이미지**: `prom/prometheus:v2.55.1`, `grafana/grafana:11.3.1` (`linux/arm64`, `linux/amd64` 모두 지원).
- **완전한 격리**: 전용 네트워크(`plm-monitoring-net`)와 볼륨(`plm_prometheus_data`, `plm_grafana_data`)만 사용하며, 기존 `plm-mysql`·`plm_test` 컨테이너나 네트워크를 건드리지 않습니다.
- **루프백 전용 바인딩**: Prometheus(`127.0.0.1:9090`)와 Grafana(`127.0.0.1:3000`)는 서버 로컬 루프백에만 바인딩됩니다. OCI Security List / 방화벽에서 3000·9090 포트를 외부로 열지 마세요.
- **비밀값 분리**: 비밀번호와 메트릭 토큰은 `.env`에서만 주입하며 저장소에 커밋하지 않습니다.

## 1. 환경 변수 준비

```bash
cd ops/monitoring
cp .env.example .env
chmod 600 .env
```

강한 랜덤 토큰과 비밀번호를 생성해 `.env`에 채웁니다.

```bash
openssl rand -hex 32   # PLM_METRICS_TOKEN
openssl rand -base64 24 # GF_SECURITY_ADMIN_PASSWORD
```

## 2. PLM Studio 백엔드 실행 시 메트릭 토큰 설정

운영(`prod`) 프로파일로 실행할 때 `.env`와 동일한 `PLM_METRICS_TOKEN`을 백엔드 환경 변수로 전달합니다.

```bash
export PLM_METRICS_TOKEN="<생성한 토큰>"
# 컨테이너(host.docker.internal)에서 스크랩할 때는 토큰 인증이 사용됩니다.
# 루프백 무인증 접근까지 끄려면 아래 값을 false로 지정하세요.
export PLM_ALLOW_LOOPBACK_METRICS=false
```

## 3. 모니터링 스택 시작

```bash
cd ops/monitoring
docker compose up -d
docker compose ps
```

> 기본 `prometheus.yml`은 `host.docker.internal:8080`의 `/actuator/prometheus`를 15초 주기로 스크랩합니다. 백엔드 포트가 다르면 `prometheus.yml`의 대상 포트를 환경에 맞게 조정하세요.

## 4. SSH 터널링으로 대시보드 접속

운영 서버의 3000/9090 포트를 외부에 열지 않고, 로컬 PC에서 SSH 포트 포워딩으로 안전하게 접속합니다.

```bash
ssh -N -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 <server-user>@<oracle-server-host>
```

- Grafana: `http://127.0.0.1:3000` (`.env`의 `GF_SECURITY_ADMIN_USER` / `GF_SECURITY_ADMIN_PASSWORD`로 로그인)
- 자동 프로비저닝 대시보드: **Dashboards → PLM Studio → PLM Studio Overview**
  - JVM Heap Memory / JVM GC Pause Time
  - HTTP Request Rate (RPS) / HTTP Latency p95 / HTTP 5xx Error Ratio
  - HikariCP Connection Pool (Active / Idle / Pending / Max)
  - Slow Requests (`plm_http_slow_requests_total`)
  - Cache Hit Ratio
  - Stale Version Conflicts (`plm_conflict_stale_total`)
- Prometheus: `http://127.0.0.1:9090` (Targets에서 `plm-studio` 상태가 `UP`인지 확인)
- 버전 충돌(409 `STALE_VERSION`) 패널은 서버가 시작한 뒤의 누적 횟수를 작업별로 보여 줍니다. 충돌이 한 번도 없으면 비어 있습니다([설명](../../docs/pdm/large-lists-and-conflicts.md)).

## 5. 동작 확인 및 종료

```bash
# 공개 헬스 체크 (항상 {"status":"UP"}만 반환)
curl -fsS http://127.0.0.1:8080/actuator/health

# 토큰 포함 Prometheus 메트릭 확인
curl -fsS -H "Authorization: Bearer ${PLM_METRICS_TOKEN}" http://127.0.0.1:8080/actuator/prometheus | grep plm_http_slow_requests_total

# 모니터링 스택만 중지 (plm-mysql 등 다른 컨테이너에 영향 없음)
cd ops/monitoring && docker compose down
```
