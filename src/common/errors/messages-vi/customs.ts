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
  // 입하 LOT 최종 마감 — 줄마다 하나씩. {0} P/O 번호 · {1} 줄 번호 · {2} 품목 코드 · {3} 품목명.
  '{0} {1}번 줄({2} {3})의 통관번호가 아직 ERP에 없습니다. ERP에 통관 정보가 등록되면 다시 최종 마감하세요.':
    'Dòng {1} của P/O {0} ({2} {3}) chưa có số thông quan trên ERP. Khi thông tin thông quan đã có trên ERP, hãy chốt cuối cùng lại.',
  '{0} {1}번 줄({2} {3})에 통관번호가 {4}개 있습니다. 실제로 통관된 번호 하나를 고른 뒤 다시 최종 마감하세요.':
    'Dòng {1} của P/O {0} ({2} {3}) có {4} số thông quan. Hãy chọn đúng một số đã thông quan rồi chốt cuối cùng lại.',
  '{0} {1}번 줄({2} {3})의 통관번호를 지금 ERP에서 확인하지 못했습니다. 잠시 뒤 다시 최종 마감하세요.':
    'Hiện chưa kiểm tra được số thông quan của dòng {1} thuộc P/O {0} ({2} {3}) trên ERP. Hãy thử chốt cuối cùng lại sau ít phút.',
};
