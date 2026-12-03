-- IQC 라벨(IQC_LABEL)을 없앤다 — 클라이언트는 자재 LOT 라벨과 함께 찍던 것을 이미 뺐다(omf-mes-client#1722).
-- 발행 이력 조회는 모르는 문서 유형을 500 으로 막으므로, 남은 발행 기록을 지운다.
DELETE FROM app.document_issue_log WHERE document_type_code = 'IQC_LABEL';
