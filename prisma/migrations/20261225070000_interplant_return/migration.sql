-- 공장간 반송(사용자 결정 2026-12-25). 다른 공장에서 넘어온 자재가 도착 검사에서 불합격하면 「반품」 처분으로 보낸 공장의 불량창고로 돌려보낸다.
-- 칸 · 코드값을 더하기만 한다(옛 코드는 새 유형의 전표를 만들지 않는다).

-- 이 반송이 어느 반품 처분의 것인가. ⛔ disposition_decision_id(재고 재등록의 판정)와 섞지 않는다 —
-- 그 칸은 재등록 한도 · 잔량 · 구매입고의 「살아난 양」이 읽는다.
ALTER TABLE logistics.stock_transfer
    ADD COLUMN return_decision_id BIGINT REFERENCES quality.disposition_decision (disposition_decision_id);
CREATE INDEX ix_stock_transfer_return_decision ON logistics.stock_transfer (return_decision_id);

-- 반송 유형이면 반품 처분이 있고, 반송이 아니면 없다.
ALTER TABLE logistics.stock_transfer ADD CONSTRAINT ck_stock_transfer_interplant_return CHECK (
    (transfer_type_code = 'INTERPLANT_RETURN') = (return_decision_id IS NOT NULL));

-- 보낸 공장에 서는 「돌아온 불량」 부적합이 어느 반송으로 왔는가. 받는 공장의 원래 부적합은 source_nonconformance_id 가 가리킨다.
ALTER TABLE quality.nonconformance
    ADD COLUMN return_stock_transfer_id BIGINT REFERENCES logistics.stock_transfer (stock_transfer_id);
CREATE INDEX ix_nonconformance_return_stock_transfer ON quality.nonconformance (return_stock_transfer_id);

-- 이동 유형 코드값. ⭐ 시드가 아니라 마이그인 이유는 배포가 migrate deploy 만 돌기 때문이다. seed.ts 에도 같은 줄을 둔다.
INSERT INTO mdm.code_value (code_group_id, code, code_name, display_order, name_ko, name_vi)
SELECT cg.code_group_id, 'INTERPLANT_RETURN', '공장간 반송', 40, '공장간 반송', 'Trả về nhà máy đã gửi'
  FROM mdm.code_group cg WHERE cg.group_code = 'STOCK_TRANSFER_TYPE'
ON CONFLICT (code_group_id, code) DO NOTHING;
