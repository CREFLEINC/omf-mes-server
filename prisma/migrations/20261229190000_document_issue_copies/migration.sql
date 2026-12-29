-- LOT 하나에 박스가 여럿이면 같은 라벨을 박스 수만큼 찍는다. 몇 장이든 발행은 한 번이다(사용자 결정 2026-12-29 · client#3200).
ALTER TABLE app.document_issue_log
    ADD COLUMN copies int NOT NULL DEFAULT 1,
    ADD CONSTRAINT ck_document_issue_copies CHECK (copies > 0);

COMMENT ON COLUMN app.document_issue_log.copies IS '이 발행으로 찍은 장수';
