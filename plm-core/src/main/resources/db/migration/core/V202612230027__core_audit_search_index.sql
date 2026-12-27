-- 감사 검색용 인덱스. 테이블·컬럼·기존 인덱스는 바꾸지 않는다.
CREATE INDEX ix_core_audit_log_occurred ON core_audit_log (occurred_at);
CREATE INDEX ix_core_audit_log_actor ON core_audit_log (actor_id, occurred_at);
CREATE INDEX ix_core_audit_log_trace ON core_audit_log (trace_id);
