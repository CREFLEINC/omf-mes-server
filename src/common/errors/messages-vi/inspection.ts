/**
 * 검사(IQC · OQC)의 거절 문구 — 결과 저장 · 판정 확정/확정 취소 · 재검사 · 입하 LOT 검사 · 출하 검사 · 시리얼 판정.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 판정 đánh giá · 판정 확정 xác nhận đánh giá · 종합 판정 đánh giá tổng hợp ·
 * 회차 lượt · 재검사 kiểm tra lại · 검사 의뢰 yêu cầu kiểm tra · 처분 quyết định xử lý · 부적합 mục không phù hợp · 특채 đặc cách ·
 * 합격판정개수 số chấp nhận · 매칭 ghép · 피킹 lấy hàng · 출하작업지시 lệnh xuất hàng.
 */
export const INSPECTION_VI: Readonly<Record<string, string>> = {
  // 결과 저장
  '없는 검사 의뢰입니다.': 'Yêu cầu kiểm tra không tồn tại.',
  '검사를 생략한 의뢰입니다. 결과를 저장할 수 없습니다.': 'Yêu cầu này đã bỏ qua kiểm tra. Không lưu được kết quả.',
  '취소된 의뢰입니다. 결과를 저장할 수 없습니다.': 'Yêu cầu này đã bị hủy. Không lưu được kết quả.',
  '이 계정에 지정된 작업자가 없어 판정을 저장할 수 없습니다 — 사용자 관리에서 작업자를 지정하세요.': 'Tài khoản này chưa được gán công nhân nên không lưu được đánh giá. Hãy gán công nhân ở «Người dùng» trên Web quản trị.',
  '검사자를 풀 수 없습니다 — 사번 헤더를 싣거나 계정에 작업자를 연결하세요.': 'Không xác định được người kiểm tra. Hãy gửi header mã nhân viên hoặc gán công nhân cho tài khoản.',
  '이 MES W/O 의 생산 실적이 아직 없습니다. 실적을 먼저 등록하세요.': 'MES W/O này chưa có kết quả sản xuất. Hãy đăng ký kết quả trước.',
  '같은 의뢰에 같은 회차가 이미 있습니다. 다시 불러온 뒤 저장하세요.': 'Yêu cầu này đã có lượt trùng. Hãy tải lại rồi lưu.',
  '없는 앞 회차입니다.': 'Lượt trước không tồn tại.',
  '앞 회차가 다른 검사 의뢰의 것입니다.': 'Lượt trước thuộc yêu cầu kiểm tra khác.',
  '검사 수량은 0 보다 커야 합니다.': 'Số lượng kiểm tra phải lớn hơn 0.',
  '0 보다 작을 수 없습니다.': 'Không được nhỏ hơn 0.',
  '표본 번호는 0 보다 커야 합니다.': 'Số thứ tự mẫu phải lớn hơn 0.',
  '합격·불합격·보류 수량의 합이 검사 수량과 같아야 합니다.': 'Tổng số lượng đạt, không đạt và tạm giữ phải bằng số lượng kiểm tra.',
  '숫자·문자·불리언 중 한 칸만 채웁니다.': 'Chỉ nhập một trong ba ô: số, chữ hoặc boolean.',
  '4M 변경품은 자재 LOT 이 있는 IQC 검사에만 적을 수 있습니다.': 'Hàng thay đổi 4M chỉ ghi được ở kiểm tra IQC có LOT vật tư.',
  '4M 변경품의 비고를 입력해 주세요.': 'Hãy nhập ghi chú cho hàng thay đổi 4M.',
  '시간대가 붙은 시각(예: 2026-10-30T00:00:00+07:00)이어야 합니다.': 'Phải là thời điểm có múi giờ (ví dụ: 2026-10-30T00:00:00+07:00).',

  // 생산 창고 OQC(P-04-11)
  '생산 창고 OQC 는 그 화면에서 판정합니다.': 'Đánh giá OQC tại kho sản xuất ở màn hình riêng của nó.',
  '생산 LOT 이 아니어서 OQC 를 할 수 없습니다.': 'Không phải LOT sản xuất nên không kiểm tra OQC được.',
  '출하로 피킹된 LOT 입니다. 출하검사에서 판정하세요.': 'LOT đã được lấy hàng để xuất. Hãy đánh giá ở kiểm tra xuất hàng.',
  '불량이거나 불량 처리 중인 LOT 입니다. 불합격 LOT 은 재작업 창고에 도착한 뒤 재검할 수 있습니다.': 'LOT bị lỗi hoặc đang được xử lý lỗi. LOT Không đạt có thể kiểm tra lại sau khi đến kho sửa lại.',
  '지금 LOT 상태에서는 재검할 수 없습니다.': 'Không thể kiểm tra lại ở trạng thái LOT hiện tại.',
  '보류 중인 LOT 입니다. 보류를 먼저 해제하세요.': 'LOT đang tạm giữ. Hãy hủy tạm giữ trước.',
  '재작업 실적이 W/O 수량만큼 등록되지 않은 LOT 입니다. 재작업을 마친 뒤 검사하세요.': 'LOT này chưa đăng ký kết quả làm lại đủ số lượng W/O. Hãy kiểm tra sau khi làm lại xong.',
  'PQC 판정이 끝나지 않은 LOT 입니다.': 'LOT chưa có đánh giá PQC.',
  '제품 창고에 이 LOT 의 재고가 없습니다.': 'Kho thành phẩm không có tồn kho của LOT này.',
  '이 품목의 OQC 검사기준이 없거나 여러 개입니다.': 'Mặt hàng này không có tiêu chuẩn kiểm tra OQC hoặc có nhiều tiêu chuẩn.',
  '마지막 판정이 보류·불합격입니다. 재검 사유를 고르세요.': 'Đánh giá gần nhất là Tạm giữ hoặc Không đạt. Hãy chọn lý do kiểm tra lại.',
  '생산 창고 OQC 불합격·보류 LOT 은 불량창고·재작업창고로만 옮길 수 있습니다. ({0})': 'LOT Không đạt hoặc Tạm giữ ở OQC kho sản xuất chỉ chuyển được vào kho hàng lỗi hoặc kho sửa lại. ({0})',
  '이 OQC 검사기준의 항목이 아닙니다.': 'Không phải hạng mục của tiêu chuẩn kiểm tra OQC này.',

  // 불량 내역 · 불합격 사유
  '불량 내역은 불합격 수량이 있거나 불합격 판정일 때만 보낼 수 있습니다.': 'Chi tiết lỗi chỉ gửi được khi có số lượng không đạt hoặc đánh giá là Không đạt.',
  '불량 내역은 불합격 판정일 때만 보낼 수 있습니다.': 'Chi tiết lỗi chỉ gửi được khi đánh giá là Không đạt.',
  '불량 수량 합계({0})가 불합격 수량({1})과 같아야 합니다.': 'Tổng số lượng lỗi ({0}) phải bằng số lượng không đạt ({1}).',
  '불합격 사유는 IQC 검사 결과에만 함께 보낼 수 있습니다.': 'Lý do không đạt chỉ gửi kèm được với kết quả kiểm tra IQC.',
  '이 회차의 불량 기록에 수리 이력이 있어 사유를 바꿀 수 없습니다.': 'Bản ghi lỗi của lượt này đã có lịch sử sửa chữa nên không đổi được lý do.',

  // 판정 확정
  '확정에는 종합 판정이 필요합니다.': 'Xác nhận thì cần đánh giá tổng hợp.',
  '값 목록 밖의 종합 판정입니다.': 'Đánh giá tổng hợp không nằm trong danh sách giá trị.',
  '검사 단위로 확정하세요 — 입하 LOT 검사는 결과 전부를 한 번에 판정 확정합니다.': 'Hãy xác nhận cho cả yêu cầu kiểm tra. Với kiểm tra LOT nhập hàng, mọi kết quả được xác nhận đánh giá cùng một lúc.',
  '검사 단위로 확정하세요. 공장간 이동 도착 검사는 결과 전부를 한 번에 판정 확정합니다.': 'Hãy xác nhận cho cả yêu cầu kiểm tra. Với kiểm tra hàng chuyển từ nhà máy khác đến, mọi kết quả được xác nhận đánh giá cùng một lúc.',
  '검사 확정에는 계정 또는 단말 작업자 주체 하나가 필요합니다.': 'Xác nhận kiểm tra cần một chủ thể: tài khoản hoặc công nhân trên máy.',
  '검사 확정 작업자가 필요합니다.': 'Cần công nhân xác nhận kiểm tra.',
  '검사 확정 주체가 필요합니다.': 'Cần chủ thể xác nhận kiểm tra.',
  '지금 LOT 상태에서는 이 판정으로 확정할 수 없습니다.': 'Với trạng thái LOT hiện tại thì không xác nhận được với đánh giá này.',
  '{0} 다른 판정으로 확정하려면 변경 사유가 필요합니다.': '{0} Muốn xác nhận với đánh giá khác thì cần lý do thay đổi.',
  '불합격 수량이 합격판정개수({0})를 넘어 자동 판정은 불합격입니다.': 'Số lượng không đạt vượt số chấp nhận ({0}) nên đánh giá tự động là Không đạt.',
  '보류 수량이 있어 자동 판정은 보류입니다(합격판정개수 {0} 기준).': 'Có số lượng tạm giữ nên đánh giá tự động là Tạm giữ (theo số chấp nhận {0}).',
  '불합격 수량이 합격판정개수({0}) 이하이고 보류가 없어 자동 판정은 합격입니다.': 'Số lượng không đạt không vượt số chấp nhận ({0}) và không có tạm giữ nên đánh giá tự động là Đạt.',
  '치수 항목이 불합격이라 자동 판정은 불합격입니다.': 'Hạng mục kích thước không đạt nên đánh giá tự động là Không đạt.',
  '확정된 검사 결과는 고칠 수 없습니다 — 번복은 재검 회차입니다.': 'Kết quả kiểm tra đã xác nhận thì không sửa được. Muốn đổi đánh giá thì tạo lượt kiểm tra lại.',
  '판정 확정된 결과입니다 — 확정을 취소한 뒤 고치세요(재작업으로 다시 연 검사는 새 결과를 더하세요).': 'Kết quả này đã xác nhận đánh giá. Hãy hủy xác nhận rồi sửa (với kiểm tra mở lại do làm lại thì hãy thêm kết quả mới).',
  '확정된 검사 결과는 지울 수 없습니다.': 'Kết quả kiểm tra đã xác nhận thì không xóa được.',
  '이 결과의 불량 기록에 수리 이력이 있어 지울 수 없습니다.': 'Bản ghi lỗi của kết quả này đã có lịch sử sửa chữa nên không xóa được.',

  // 재검사
  '불합격 LOT 은 처분 판정(재작업) 뒤에 재검사할 수 있습니다.': 'LOT không đạt chỉ kiểm tra lại được sau quyết định xử lý (làm lại).',
  '검사 대기 중인 LOT 만 재검사할 수 있습니다.': 'Chỉ kiểm tra lại được LOT đang chờ kiểm tra.',
  '재검사 사유는 입하 LOT 검사 결과에서만 고칩니다 — 번복은 재검 회차입니다.': 'Lý do kiểm tra lại chỉ sửa được ở kết quả kiểm tra LOT nhập hàng. Muốn đổi đánh giá thì tạo lượt kiểm tra lại.',

  // 입하 LOT 검사
  '입하 LOT 검사는 회차를 쓰지 않습니다 — 재검사는 확정 취소 뒤 결과를 더합니다.': 'Kiểm tra LOT nhập hàng không dùng lượt. Muốn kiểm tra lại thì hủy xác nhận rồi thêm kết quả.',
  '입하 LOT 검사 결과는 작성중(DRAFT)으로만 저장합니다 — 판정 확정은 검사 단위로 합니다.': 'Kết quả kiểm tra LOT nhập hàng chỉ lưu ở trạng thái Đang soạn (DRAFT). Xác nhận đánh giá thực hiện cho cả yêu cầu kiểm tra.',
  '판정 확정됐거나 끝난 검사입니다 — 결과를 더하거나 고치거나 지울 수 없습니다.': 'Lần kiểm tra này đã xác nhận đánh giá hoặc đã kết thúc. Không thêm, sửa hoặc xóa kết quả được.',
  '판정 확정됐거나 끝난 검사입니다.': 'Lần kiểm tra này đã xác nhận đánh giá hoặc đã kết thúc.',
  '입하 LOT 검사의 결과만 지울 수 있습니다.': 'Chỉ xóa được kết quả của kiểm tra LOT nhập hàng.',
  '자재 관리 LOT 매칭은 입하 LOT 검사 결과에만 적습니다.': 'Ghép LOT quản lý vật tư chỉ ghi được ở kết quả kiểm tra LOT nhập hàng.',
  '자재 관리 LOT를 1개 이상 고르세요.': 'Hãy chọn ít nhất 1 LOT quản lý vật tư.',
  '한 결과에 같은 자재 관리 LOT 을 두 번 매칭할 수 없습니다.': 'Một kết quả không ghép được cùng một LOT quản lý vật tư hai lần.',
  '이 입하 LOT 의 자재 관리 LOT 만 매칭할 수 있습니다.': 'Chỉ ghép được LOT quản lý vật tư của LOT nhập hàng này.',
  '이 도착 검사의 자재 관리 LOT 만 매칭할 수 있습니다.': 'Chỉ ghép được LOT quản lý vật tư thuộc lần kiểm tra hàng đến nơi này.',
  '불합격·보류 판정을 바꾸는 결과입니다 — 재검 사유를 고르세요.': 'Kết quả này thay đổi đánh giá Không đạt hoặc Tạm giữ. Hãy chọn lý do kiểm tra lại.',
  '자재 관리 LOT를 매칭한 결과가 없습니다 — 결과에 LOT를 고르세요.': 'Chưa có kết quả nào ghép LOT quản lý vật tư. Hãy chọn LOT cho kết quả.',
  '이전 데이터 검사는 결과 단위로 확정합니다.': 'Kiểm tra của dữ liệu cũ thì xác nhận theo từng kết quả.',
  '확정할 검사 결과가 없습니다 — 결과를 먼저 기록하세요.': 'Không có kết quả kiểm tra để xác nhận. Hãy ghi kết quả trước.',
  '결과 {0} 에 판정이 없습니다.': 'Kết quả {0} chưa có đánh giá.',
  '결과 {0} 의 합격·불합격·보류 수량 합이 검사 수량과 다릅니다.': 'Tổng số lượng đạt, không đạt và tạm giữ của kết quả {0} khác số lượng kiểm tra.',

  // 판정 확정 취소
  '판정 확정된 검사만 확정을 취소할 수 있습니다.': 'Chỉ hủy xác nhận được lần kiểm tra đã xác nhận đánh giá.',
  '최종 마감된 입하 LOT 이라 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì LOT nhập hàng đã chốt cuối: {0}',
  '입고된 자재 관리 LOT 이 있어 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì có LOT quản lý vật tư đã nhập kho: {0}',
  '확정 뒤 재고가 움직인 자재 관리 LOT 이 있어 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì sau khi xác nhận, tồn kho của LOT quản lý vật tư đã thay đổi: {0}',
  '부적합 처분 판정이 시작돼 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì đã bắt đầu quyết định xử lý mục không phù hợp: {0}',
  '부적합에 특채가 있어 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì mục không phù hợp đã có đặc cách: {0}',
  '확정 뒤 자재 관리 LOT 상태가 다른 이유로 바뀌어 확정을 취소할 수 없습니다 — {0}': 'Không thể hủy xác nhận vì sau khi xác nhận, trạng thái LOT quản lý vật tư đã đổi vì lý do khác: {0}',

  // 출하 검사(OQC)
  '출하 검사 결과는 출하 완료 때 함께 확정됩니다 — 따로 확정하지 않습니다.': 'Kết quả kiểm tra xuất hàng được xác nhận cùng lúc khi hoàn tất xuất hàng. Không xác nhận riêng.',
  '출하 검사는 회차를 쓰지 않습니다 — 그 LOT 을 매칭한 새 결과를 더하세요.': 'Kiểm tra xuất hàng không dùng lượt. Hãy thêm kết quả mới ghép với LOT đó.',
  '출하 완료로 확정된 검사 결과는 고칠 수 없습니다.': 'Kết quả kiểm tra đã xác nhận khi hoàn tất xuất hàng thì không sửa được.',
  '출하가 완료돼 끝난 검사입니다 — 결과를 더하거나 고칠 수 없습니다.': 'Lần kiểm tra này đã kết thúc vì đã hoàn tất xuất hàng. Không thêm hoặc sửa kết quả được.',
  '판정을 고르세요.': 'Hãy chọn đánh giá.',
  '판정은 합격·불합격·보류 중 하나입니다.': 'Đánh giá phải là Đạt, Không đạt hoặc Tạm giữ.',
  'LOT 을 하나 이상 고르세요.': 'Hãy chọn ít nhất một LOT.',
  '한 결과에 같은 LOT 을 두 번 매칭할 수 없습니다.': 'Một kết quả không ghép được cùng một LOT hai lần.',
  '이 지시서에 피킹된 이 품목의 LOT 만 매칭할 수 있습니다.': 'Chỉ ghép được LOT của mặt hàng này đã lấy hàng cho lệnh xuất hàng này.',
  '라인 {0} 의 피킹이 끝나지 않았습니다. 피킹을 마친 뒤 {1}.': 'Dòng {0} chưa lấy hàng xong. Hãy lấy hàng xong rồi {1}.',
  '판정하세요': 'đánh giá',
  '생략을 실행하세요': 'thực hiện bỏ qua kiểm tra',

  // 시리얼 판정
  '시리얼 판정은 확정 저장에서만 받습니다.': 'Đánh giá serial chỉ nhận khi lưu xác nhận.',
  '시리얼 판정은 출하작업지시 OQC 에서만 받습니다.': 'Đánh giá serial chỉ nhận ở OQC của lệnh xuất hàng.',
  '같은 시리얼이 두 번 실렸습니다.': 'Cùng một serial được gửi hai lần.',
  '검사한 시리얼 수가 검사 수량보다 많습니다.': 'Số serial đã kiểm tra nhiều hơn số lượng kiểm tra.',
  'NG 시리얼 수가 불합격 수량보다 많습니다.': 'Số serial NG nhiều hơn số lượng không đạt.',
  '시리얼 {0} 은 이 의뢰의 품목이 아닙니다.': 'Serial {0} không thuộc mặt hàng của yêu cầu này.',
  '시리얼 {0} 의 LOT 은 이 출하작업지시가 피킹한 LOT 이 아닙니다.': 'LOT của serial {0} không phải LOT đã lấy hàng cho lệnh xuất hàng này.',
  '시리얼 {0} 은 1차 판정이 OK 라 NG 로 바꿀 수 없습니다.': 'Serial {0} có đánh giá lần 1 là OK nên không đổi sang NG được.',

  // 수동 등록(사용자 결정 2026-12-15)
  '이 검사 종류를 등록할 권한이 없습니다.': 'Không có quyền đăng ký loại kiểm tra này.',
  '이 검사 종류에는 넣을 수 없는 칸입니다.': 'Loại kiểm tra này không nhận mục này.',
  'PQC 는 공정이 필요합니다.': 'PQC cần có công đoạn.',
  '검사 기준이 없으면 측정치를 넣을 수 없습니다.': 'Không có tiêu chuẩn kiểm tra thì không nhập được giá trị đo.',
  '없는 라인입니다.': 'Dây chuyền không tồn tại.',
  'LOT 의 품목이 검사 품목과 다릅니다.': 'Mặt hàng của LOT khác mặt hàng kiểm tra.',
  '없는 검사기준 버전입니다.': 'Phiên bản tiêu chuẩn kiểm tra không tồn tại.',
  '검사 기준이 품목·검사 종류·공정과 맞지 않습니다.': 'Tiêu chuẩn kiểm tra không khớp với mặt hàng, loại kiểm tra hoặc công đoạn.',
  '이 검사 기준의 항목이 아닙니다.': 'Không phải hạng mục kiểm tra của tiêu chuẩn này.',
  '수동 등록한 검사에는 결과를 더할 수 없습니다.': 'Không thể thêm kết quả vào kiểm tra đăng ký thủ công.',
  '검사 종류는 바꿀 수 없습니다.': 'Không thể đổi loại kiểm tra.',
  '수동 등록한 검사만 고치거나 취소할 수 있습니다.': 'Chỉ sửa hoặc hủy được kiểm tra đăng ký thủ công.',
  '취소된 수동 검사입니다.': 'Kiểm tra thủ công đã bị hủy.',

  // 조회
  'inspectionRequestId·lotId 또는 기간(inspectedFrom·inspectedTo) 중 하나가 필요합니다.': 'Cần inspectionRequestId, lotId hoặc khoảng thời gian (inspectedFrom và inspectedTo).',
  '기간(inspectedFrom·inspectedTo)이 필요합니다.': 'Cần khoảng thời gian (inspectedFrom và inspectedTo).',
  'inspectedFrom·inspectedTo 는 함께 보내거나 함께 생략한다.': 'inspectedFrom và inspectedTo phải gửi cùng nhau hoặc cùng bỏ trống.',
  '{0} 중 하나이고 asc·desc 만 받는다.': 'Phải là một trong {0} và chỉ nhận asc hoặc desc.',
  '검사 기간은 검사 이력 조회(inspectionHistory=true)에서만 씁니다.': 'Khoảng thời gian kiểm tra chỉ dùng khi tra cứu lịch sử kiểm tra (inspectionHistory=true).',
  '검사 이력은 출하검사(OQC)만 조회합니다.': 'Lịch sử kiểm tra chỉ tra cứu được cho kiểm tra xuất hàng (OQC).',
  '검사 이력은 검사 기간이 필요합니다 — inspectedFrom 과 inspectedTo 를 함께 주세요.': 'Lịch sử kiểm tra cần khoảng thời gian kiểm tra. Hãy gửi cả inspectedFrom và inspectedTo.',
  '검사 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.': 'Ngày kết thúc phải sau ngày bắt đầu và khoảng thời gian kiểm tra không quá 92 ngày.',
  // 공장간 이동 도착 검사의 부적합 처분
  '공장간 이동 도착 검사의 부적합은 선별할 수 없습니다.': 'Mục không phù hợp của kiểm tra hàng chuyển từ nhà máy khác đến thì không phân loại được.',
  '이 부적합은 판정 하나가 LOT 전부를 옮깁니다. 남은 수량 전부({0})로 판정하세요.': 'Với mục không phù hợp này, một quyết định xử lý áp dụng cho toàn bộ LOT. Hãy quyết định với toàn bộ số lượng còn lại ({0}).',
};
