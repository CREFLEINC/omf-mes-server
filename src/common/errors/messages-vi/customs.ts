/**
 * 외자 발주 통관번호의 거절 문구 — 받아오기 · 후보 고르기 · 입하 LOT 최종 마감(사용자 결정 2026-12-14).
 * 낱말은 화면을 따른다 — 통관번호 số thông quan(「ERP 연동 현황·이력 > 구매 발주」) · 최종 마감 chốt cuối cùng(「입하/입고 작업 기록」) ·
 * 발주 줄 dòng P/O · 외자 발주 P/O nhập khẩu.
 */
export const CUSTOMS_VI: Readonly<Record<string, string>> = {
  '없는 발주입니다.': 'P/O không tồn tại.',
  '없는 발주 줄입니다.': 'Dòng P/O không tồn tại.',
  '외자 발주(발주유형 PO)만 통관번호를 받아 옵니다.': 'Chỉ P/O nhập khẩu (loại đơn PO) mới lấy số thông quan.',
  '취소된 발주 줄은 통관번호를 고를 수 없습니다.': 'Dòng P/O đã hủy thì không chọn được số thông quan.',
  '이 서버는 ERP 통관번호 조회가 설정되어 있지 않습니다.': 'Máy chủ này chưa được thiết lập để tra số thông quan trên ERP.',
  '고른 통관번호({0} / 순번 {1})는 지금 ERP에 있는 이 줄의 번호가 아닙니다. 통관번호를 다시 받아 와서 고르세요.':
    'Số thông quan đã chọn ({0} / thứ tự {1}) hiện không phải là số của dòng này trên ERP. Hãy lấy lại số thông quan rồi chọn lại.',
};
