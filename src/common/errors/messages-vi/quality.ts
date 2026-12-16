/**
 * 불량 기록 · LOT 보류 · 검사표의 거절 문구.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 판정 đánh giá · 보류 tạm giữ · 해제 gỡ · 보유 수량 số lượng đang giữ ·
 * 검사표 phiếu kiểm tra · 서명 ký · 승인 phê duyệt. 검사표의 「단계」는 검사표 화면이 쓰는 대로 công đoạn 으로 적는다.
 */
export const QUALITY_VI: Readonly<Record<string, string>> = {
  // 불량 기록
  '불량 수량은 0 보다 커야 합니다.': 'Số lượng lỗi phải lớn hơn 0.',
  '검사 결과나 생산 실적이 있어야 불량 기록을 남길 수 있습니다.': 'Phải có kết quả kiểm tra hoặc kết quả sản xuất thì mới ghi lỗi được.',
  '자재 불량은 자재 LOT 이 필요합니다.': 'Lỗi vật tư thì cần LOT vật tư.',
  '투입 기록이 없는 LOT 입니다.': 'LOT này không có lịch sử đưa vào sản xuất.',
  '없는 검사 결과입니다.': 'Kết quả kiểm tra không tồn tại.',
  '이 검사 결과의 LOT 이 아닙니다.': 'Không phải LOT của kết quả kiểm tra này.',
  '이 검사 결과의 MES W/O 가 아닙니다.': 'Không phải MES W/O của kết quả kiểm tra này.',
  '발생·검출 공정이 필요합니다.': 'Cần công đoạn phát sinh và công đoạn phát hiện.',
  '기준정보에 {0}({1}) 공정이 이 공장에 없습니다. 관리자에게 공정 등록을 요청하세요.': 'Dữ liệu gốc không có công đoạn {0} ({1}) trong nhà máy này. Hãy yêu cầu quản trị viên đăng ký công đoạn.',
  '수입검사': 'kiểm tra đầu vào',
  '출하검사': 'kiểm tra xuất hàng',
  '사용할 수 없는 불량 코드입니다.': 'Mã lỗi này không dùng được.',
  '없는 공정입니다.': 'Công đoạn không tồn tại.',
  '기간(detectedFrom·detectedTo)이 필요합니다.': 'Cần khoảng thời gian (detectedFrom và detectedTo).',

  // LOT 보류 · 해제
  '없는 보류입니다.': 'Mục tạm giữ không tồn tại.',
  '보류할 LOT 을 한 건 이상 지정하세요.': 'Hãy chỉ định ít nhất một LOT cần tạm giữ.',
  'LOT 을 2건 이상 보류할 때는 수량을 지정할 수 없습니다.': 'Khi tạm giữ từ 2 LOT trở lên thì không chỉ định được số lượng.',
  '보류 등록의 도착 상태는 INSPECTION_PENDING 또는 DEFECTIVE 입니다.': 'Trạng thái đích khi đăng ký tạm giữ phải là INSPECTION_PENDING hoặc DEFECTIVE.',
  '같은 LOT 을 두 번 지정할 수 없습니다: {0}': 'Không được chỉ định cùng một LOT hai lần: {0}',
  'holdQty·uomId 는 함께 보내거나 함께 생략합니다.': 'holdQty và uomId phải gửi cùng nhau hoặc cùng bỏ trống.',
  '보류 수량은 0 보다 커야 합니다.': 'Số lượng tạm giữ phải lớn hơn 0.',
  '수량은 소수점 6자리까지입니다.': 'Số lượng tối đa 6 chữ số thập phân.',
  '검사 대기로 보류할 때는 해제 조건이 필요합니다.': 'Khi tạm giữ để chờ kiểm tra thì cần điều kiện gỡ.',
  '불량으로 보류할 때는 해제 조건을 받지 않습니다.': 'Khi tạm giữ do lỗi thì không nhập điều kiện gỡ.',
  '보류 해제의 도착 상태는 NORMAL 또는 DEFECTIVE 입니다.': 'Trạng thái đích khi gỡ tạm giữ phải là NORMAL hoặc DEFECTIVE.',
  '해제 수량은 0 보다 커야 합니다.': 'Số lượng gỡ phải lớn hơn 0.',
  '이미 해제된 보류입니다.': 'Mục tạm giữ này đã được gỡ rồi.',
  '지금 LOT 상태에서는 이 보류를 해제할 수 없습니다.': 'Với trạng thái LOT hiện tại thì không gỡ được mục tạm giữ này.',
  '전량 보류는 부분 해제할 수 없습니다.': 'Tạm giữ toàn bộ thì không gỡ một phần được.',
  '해제 수량이 보류 수량을 넘습니다.': 'Số lượng gỡ vượt số lượng tạm giữ.',
  '이미 열려 있는 전량 보류가 있습니다.': 'Đã có mục tạm giữ toàn bộ đang mở.',
  '보류 수량 합계가 보유 수량을 넘습니다.': 'Tổng số lượng tạm giữ vượt số lượng đang giữ.',
  '지금 LOT 상태에서는 이 보류를 걸 수 없습니다. (LOT {0})': 'Với trạng thái LOT hiện tại thì không tạm giữ được. (LOT {0})',
  'heldFrom·heldTo 는 함께 보내거나 함께 생략합니다.': 'heldFrom và heldTo phải gửi cùng nhau hoặc cùng bỏ trống.',

  // 검사표
  '없는 검사표입니다.': 'Phiếu kiểm tra không tồn tại.',
  '없는 시리얼 번호입니다.': 'Số serial không tồn tại.',
  '1차 판정과 최종 판정은 함께 보내거나 함께 빼세요.': 'Hãy gửi cả đánh giá lần 1 và đánh giá cuối cùng, hoặc bỏ cả hai.',
  '출하검사는 OQC 출하검사 판정에서 기록했습니다. 여기서 고칠 수 없습니다.': 'Kiểm tra xuất hàng đã được ghi ở «OQC (kiểm tra xuất hàng)». Không sửa được ở đây.',
  '완료된 검사표입니다. 승인 취소 뒤에 고치세요.': 'Phiếu kiểm tra đã hoàn tất. Hãy hủy phê duyệt rồi sửa.',
  '완료된 검사표입니다. 승인 취소 뒤에 서명하세요.': 'Phiếu kiểm tra đã hoàn tất. Hãy hủy phê duyệt rồi ký.',
  '이미 완료된 검사표입니다.': 'Phiếu kiểm tra này đã hoàn tất rồi.',
  '임시 저장할 항목 판정이 없습니다.': 'Không có đánh giá hạng mục nào để lưu tạm.',
  '이 검사표 기준에 없는 단계입니다.': 'Công đoạn này không có trong tiêu chuẩn phiếu kiểm tra.',
  '이 단계의 항목이 아닙니다.': 'Không phải hạng mục của công đoạn này.',
  '판정이 기록된 단계입니다. 판정과 함께 저장하세요.': 'Công đoạn này đã có đánh giá. Hãy lưu cùng với đánh giá.',
  '전수 항목을 모두 판정해야 단계 판정을 저장합니다(남은 전수 항목 {0}개).': 'Phải đánh giá hết các hạng mục kiểm tra toàn bộ thì mới lưu được đánh giá công đoạn (còn {0} hạng mục).',
  '판정이 기록되지 않은 단계는 서명할 수 없습니다.': 'Công đoạn chưa có đánh giá thì không ký được.',
  '승인 취소 사유를 적으세요.': 'Hãy nhập lý do hủy phê duyệt.',
  '승인·확인된 적이 없는 검사표입니다.': 'Phiếu kiểm tra này chưa từng được phê duyệt hoặc xác nhận.',
  '서명이 필요한 단계가 남아 있습니다: {0}': 'Còn công đoạn cần ký: {0}',
  '최종 판정이 NG 인 단계가 있습니다: {0}': 'Có công đoạn có đánh giá cuối cùng là NG: {0}',
};
