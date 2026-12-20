/**
 * 설비 · 툴의 거절 문구 — 비가동 · 고장 · 설비 점검 · 툴 사용실적.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 비가동 dừng máy · 고장 sự cố · 점검 kiểm tra định kỳ · 타발수 số nhát dập ·
 * 환산 quy đổi · 단말(PDA) máy quét. 툴의 「폐기」는 툴 사용실적 화면이 쓰는 대로 thanh lý 로 적는다.
 */
export const MAINTENANCE_VI: Readonly<Record<string, string>> = {
  // 비가동
  '안전한 양의 정수여야 합니다.': 'Phải là số nguyên dương an toàn.',
  '이미 종료된 비가동입니다.': 'Lần dừng máy này đã kết thúc rồi.',
  '종료된 비가동은 다시 열 수 없습니다.': 'Lần dừng máy đã kết thúc thì không mở lại được.',
  '이미 진행 중인 비가동이 있습니다.': 'Đã có dừng máy đang diễn ra.',
  '없는 비가동 기록입니다.': 'Bản ghi dừng máy không tồn tại.',
  '사용할 수 없는 비가동 사유입니다.': 'Lý do dừng máy này không dùng được.',
  '종료 시각보다 늦을 수 없습니다.': 'Không được muộn hơn thời điểm kết thúc.',
  '시작 시각보다 이를 수 없습니다.': 'Không được sớm hơn thời điểm bắt đầu.',
  '없는 고장 기록입니다.': 'Bản ghi sự cố không tồn tại.',
  '고장과 같은 설비여야 합니다.': 'Phải cùng thiết bị với sự cố.',
  '선택 설비의 고장이 아닙니다.': 'Không phải sự cố của thiết bị đã chọn.',
  '열린 고장만 새로 연결할 수 있습니다.': 'Chỉ liên kết mới được với sự cố đang mở.',
  '비가동 조회 기간이 필요합니다.': 'Cần khoảng thời gian tra cứu dừng máy.',
  '비가동 조회 종료일이 시작일보다 빠릅니다.': 'Ngày kết thúc tra cứu dừng máy sớm hơn ngày bắt đầu.',
  '비가동 집계 종료일이 시작일보다 빠릅니다.': 'Ngày kết thúc tổng hợp dừng máy sớm hơn ngày bắt đầu.',

  // 고장
  '없는 고장 건입니다.': 'Sự cố không tồn tại.',
  '등록되지 않은 고장 발생 상태입니다.': 'Tình trạng khi xảy ra sự cố này chưa được đăng ký.',
  '처리 시작 시각이 완료 시각보다 늦을 수 없습니다.': 'Thời điểm bắt đầu xử lý không được muộn hơn thời điểm hoàn tất.',
  '사용할 수 없는 설비 고장 원인코드입니다.': 'Mã nguyên nhân sự cố thiết bị này không dùng được.',
  '현재 상태에서는 고장을 수정할 수 없습니다.': 'Ở trạng thái hiện tại không sửa được sự cố.',
  '지원하지 않는 고장 정렬입니다.': 'Cách sắp xếp sự cố này không được hỗ trợ.',
  '고장 조회 기간이 필요합니다.': 'Cần khoảng thời gian tra cứu sự cố.',
  '사진 파일이 필요합니다.': 'Cần tệp ảnh.',
  '사진 크기 제한을 넘었습니다.': 'Ảnh vượt giới hạn dung lượng.',
  '지원하지 않는 사진 형식입니다.': 'Định dạng ảnh này không được hỗ trợ.',
  '파일 이름이 올바르지 않습니다.': 'Tên tệp không đúng.',
  '모바일 단말 전용 사진입니다.': 'Ảnh này chỉ gửi được từ máy quét (PDA).',
  '고장 사진은 최대 세 장입니다.': 'Mỗi sự cố tối đa ba ảnh.',
  '사진 첨부 권한이 없습니다.': 'Không có quyền đính kèm ảnh.',

  // 설비 점검
  '점검 항목이 한 건 이상 필요합니다.': 'Cần ít nhất một hạng mục kiểm tra định kỳ.',
  '같은 점검 항목을 두 번 보낼 수 없습니다.': 'Không được gửi cùng một hạng mục kiểm tra định kỳ hai lần.',
  '불합격 점검은 전체 비고가 필요합니다.': 'Lần kiểm tra định kỳ không đạt thì cần ghi chú chung.',
  '측정값은 정수 14자리와 소수 6자리 안에서 정확히 저장할 수 있어야 합니다.': 'Giá trị đo phải nằm trong 14 chữ số phần nguyên và 6 chữ số thập phân.',
  '점검 조회 기간이 필요합니다.': 'Cần khoảng thời gian tra cứu kiểm tra định kỳ.',
  '없는 점검 기록입니다.': 'Bản ghi kiểm tra định kỳ không tồn tại.',
  '등록되지 않은 설비 점검 유형입니다.': 'Loại kiểm tra định kỳ thiết bị này chưa được đăng ký.',
  '없는 설비 점검 항목입니다.': 'Hạng mục kiểm tra định kỳ thiết bị không tồn tại.',

  // 툴 사용실적
  '없는 툴입니다.': 'Công cụ không tồn tại.',
  '폐기된 툴에는 사용실적을 등록할 수 없습니다.': 'Không đăng ký được kết quả sử dụng cho công cụ đã thanh lý.',
  '타발수는 1 이상의 안전한 정수여야 합니다.': 'Số nhát dập phải là số nguyên an toàn từ 1 trở lên.',
  '누적 타발수가 안전 정수 범위를 넘습니다.': 'Số nhát dập lũy kế vượt phạm vi số nguyên an toàn.',
  '지원하지 않는 수집 방법입니다.': 'Cách thu thập này không được hỗ trợ.',
  '직접 입력에는 환산 근거를 보낼 수 없습니다.': 'Nhập tay thì không gửi căn cứ quy đổi.',
  '환산 기준 수량이 필요합니다.': 'Cần số lượng cơ sở để quy đổi.',
  '환산 비율이 필요합니다.': 'Cần tỷ lệ quy đổi.',
  '두 환산 근거를 함께 보내야 합니다.': 'Phải gửi cả hai căn cứ quy đổi cùng nhau.',
  '양의 유한한 수여야 합니다.': 'Phải là số dương hữu hạn.',
  '정수 14자리와 소수 6자리 안에서 보존돼야 합니다.': 'Phải nằm trong 14 chữ số phần nguyên và 6 chữ số thập phân.',
  '없는 툴 사용이력입니다.': 'Lịch sử sử dụng công cụ không tồn tại.',
  '사용이력 식별자 범위가 너무 큽니다.': 'Mã định danh lịch sử sử dụng vượt phạm vi cho phép.',

  // 비가동 · 고장 등록의 번호
  '번호 준비 뒤 대상의 공장이 바뀌었습니다. 다시 시도해 주세요.': 'Nhà máy của mục này đã thay đổi trong lúc cấp số. Hãy thử lại.',
  '문서 번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số chứng từ. Hãy thử lại.',
};
