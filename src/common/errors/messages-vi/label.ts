/**
 * 라벨 · 문서 발행의 거절 문구 — 발행 · 재발행 · 인쇄 보고 · 발행 이력 조회 · 라벨 그리기.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 발행 phát hành · 재발행 phát hành lại · 출력 in · 성적서 giấy chứng nhận · 전기 ghi sổ · 회차 lượt.
 */
export const LABEL_VI: Readonly<Record<string, string>> = {
  // 발행 · 재발행
  '자재 LOT 라벨을 발행할 수 없는 상태입니다.': 'Ở trạng thái này không phát hành được nhãn LOT vật tư.',
  '폐기된 LOT은 라벨을 발행할 수 없습니다.': 'Không phát hành được nhãn cho LOT đã hủy.',
  '실적이 반영된 생산 LOT만 발행할 수 있습니다.': 'Chỉ phát hành được cho LOT sản xuất đã có kết quả.',
  '못 쓰게 된 대차입니다. 라벨 목록을 새로 고치세요.': 'Xe đẩy này không còn dùng được. Hãy tải lại danh sách nhãn.',
  '아직 덜 찬 대차입니다. PDA 에서 대차를 마감한 뒤 라벨을 찍으세요.': 'Xe đẩy chưa đầy. Hãy chốt xe đẩy trên PDA rồi in nhãn.',
  '전기된 출고 라인만 발행할 수 있습니다.': 'Chỉ phát hành được cho dòng xuất kho đã ghi sổ.',
  '확정된 검사 결과만 성적서를 발행할 수 있습니다.': 'Chỉ phát hành được giấy chứng nhận cho kết quả kiểm tra đã xác nhận.',
  '개체별 발행 자격 원천이 확정되지 않았습니다.': 'Chưa xác định được nguồn điều kiện phát hành cho từng đối tượng.',
  '없는 발행 대상입니다.': 'Đối tượng phát hành không tồn tại.',
  '같은 발행 대상은 한 요청에 한 번만 지정할 수 있습니다.': 'Mỗi yêu cầu chỉ chỉ định cùng một đối tượng phát hành một lần.',
  '출력물 종류와 대상 유형이 맞지 않습니다.': 'Loại bản in và loại đối tượng không khớp.',
  '대상에 귀속된 LOT과 일치해야 합니다.': 'Phải trùng với LOT thuộc đối tượng.',
  '안전한 정수 ID여야 합니다.': 'Phải là ID số nguyên an toàn.',
  '재발행 사유가 필요합니다.': 'Cần lý do phát hành lại.',
  '재발행 사유 코드가 올바르지 않습니다.': 'Mã lý do phát hành lại không đúng.',
  '사용 가능한 재발행 사유가 아닙니다.': 'Lý do phát hành lại này không dùng được.',
  '서버가 붙이는 재발행 사유입니다. 다른 사유를 고르세요.': 'Đây là lý do phát hành lại do máy chủ tự gán. Hãy chọn lý do khác.',
  '발행 회차 범위를 초과했습니다.': 'Vượt phạm vi lượt phát hành.',
  '문서 발행이 다른 요청과 계속 충돌했습니다. 다시 시도해 주세요.': 'Việc phát hành chứng từ liên tục trùng với yêu cầu khác. Hãy thử lại.',
  '이 출력물의 요청 형식은 지원하지 않습니다.': 'Không hỗ trợ định dạng yêu cầu của bản in này.',

  // 인쇄 보고
  '없는 발행 기록입니다.': 'Bản ghi phát hành không tồn tại.',
  '이미 인쇄 성공으로 보고된 발행 기록입니다.': 'Bản ghi phát hành này đã được báo in thành công.',
  '인쇄 실패 사유가 필요합니다.': 'Cần lý do in thất bại.',
  '인쇄 성공에는 실패 사유를 지정할 수 없습니다.': 'In thành công thì không nhập lý do thất bại.',

  // 발행 이력 조회
  '라벨 발행 이력은 발행 기간이 필요합니다 — issuedFrom 과 issuedTo 를 함께 주세요.': 'Lịch sử phát hành nhãn cần khoảng thời gian phát hành. Hãy gửi cả issuedFrom và issuedTo.',
  '발행 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.': 'Ngày kết thúc phải sau ngày bắt đầu và khoảng thời gian phát hành không quá 92 ngày.',
  '검색어는 단말의 라벨 발행 이력 조회에서만 씁니다.': 'Từ khóa chỉ dùng khi máy tra cứu lịch sử phát hành nhãn.',
  '대상 유형과 대상 식별자는 함께 지정해야 합니다.': 'Phải chỉ định loại đối tượng cùng với mã định danh đối tượng.',
  '대상 식별자는 1개 이상 1000개 이하여야 합니다.': 'Phải có từ 1 đến 1000 mã định danh đối tượng.',
  '대상 식별자 범위가 너무 큽니다.': 'Mã định danh đối tượng vượt phạm vi cho phép.',
  '발행 기록 식별자 범위가 너무 큽니다.': 'Mã định danh bản ghi phát hành vượt phạm vi cho phép.',
  '식별자 범위가 너무 큽니다.': 'Mã định danh vượt phạm vi cho phép.',
  '단말 식별자 범위가 올바르지 않습니다.': 'Mã định danh của máy không đúng phạm vi.',

  // 라벨 그리기
  '이 출력물의 TSPL 렌디션은 지원하지 않습니다.': 'Bản in này không hỗ trợ dạng TSPL.',
  '이 출력물의 PNG 렌디션은 아직 지원하지 않습니다.': 'Bản in này chưa hỗ trợ dạng PNG.',
  '생산 LOT 라벨 발행 기록만 렌더링할 수 있습니다.': 'Chỉ dựng được bản ghi phát hành nhãn LOT sản xuất.',
  '자재 LOT 라벨 발행 기록만 렌더링할 수 있습니다.': 'Chỉ dựng được bản ghi phát hành nhãn LOT vật tư.',
  '위치 라벨의 대상이 올바르지 않습니다.': 'Đối tượng của nhãn vị trí không đúng.',
  '없는 위치입니다.': 'Vị trí không tồn tại.',
  '라벨 값에 따옴표·역슬래시·줄바꿈을 쓸 수 없습니다.': 'Giá trị nhãn không được chứa dấu ngoặc kép, dấu gạch chéo ngược hoặc xuống dòng.',
};
