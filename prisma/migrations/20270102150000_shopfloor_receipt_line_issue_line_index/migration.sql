-- 출고 줄마다 받은 양을 더하는 조회가 수령 줄을 처음부터 끝까지 읽었다. 수령이 쌓일수록 느려진다. 표와 값은 바꾸지 않는다.
CREATE INDEX ix_shopfloor_receipt_line_issue_line ON logistics.shopfloor_receipt_line (goods_issue_line_id);
