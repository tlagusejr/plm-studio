-- W3 리뷰 라운드 2: 이미 적용된 V202612220202를 고치지 않고 pms_ticket.due_date의 NOT NULL만 해제한다.
-- H2(MODE=MySQL)와 MySQL 8.0 모두에서 유효한 MODIFY COLUMN 구문을 쓴다.
ALTER TABLE pms_ticket MODIFY COLUMN due_date DATE NULL;
