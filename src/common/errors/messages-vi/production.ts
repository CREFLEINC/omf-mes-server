/**
 * 생산 실행의 거절 문구 — 작업 시작(세션) · 실적 · 작업 전 확인 · 작업지시 중단/재개/마감.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 작업 세션 phiên làm việc · 중단 tạm dừng · 재개 tiếp tục · 마감 đóng · 자재 사용 확정 chốt vật tư đã dùng ·
 * 편성 lập · 확정 chốt · 배포 phát hành · 선발행 phát trước · 투입 đưa vào · 주/부작업자 công nhân chính/phụ. 재공은 bán thành phẩm 으로 적는다.
 */
export const PRODUCTION_VI: Readonly<Record<string, string>> = {
  // 작업 세션 · 작업자
  '재직 중인 작업자가 아닙니다.': 'Công nhân này không còn làm việc.',
  '시작 시각보다 앞설 수 없습니다.': 'Không được sớm hơn thời điểm bắt đầu.',
  '참여 시각보다 앞설 수 없습니다.': 'Không được sớm hơn thời điểm tham gia.',
  '강제 종료 사유를 입력하세요 — 누가 왜 세션을 닫았는지 기록으로 남습니다.': 'Hãy nhập lý do buộc kết thúc. Hệ thống ghi lại ai đã đóng phiên và vì sao.',
  '이미 종료된 작업 세션입니다. 작업 세션 목록을 새로 고쳐 확인하세요.': 'Phiên làm việc này đã kết thúc. Hãy làm mới danh sách phiên làm việc để kiểm tra.',
  '이미 종료된 작업 세션입니다(관리웹에서 종료됐을 수 있습니다). 작업을 계속하려면 작업 시작을 다시 하세요.':
    'Phiên làm việc này đã kết thúc (có thể đã bị kết thúc trên Web quản trị). Muốn làm tiếp, hãy bắt đầu công việc lại.',
  '없는 작업 세션입니다.': 'Phiên làm việc không tồn tại.',
  '작업 중인 세션만 시작을 취소할 수 있습니다. 목록을 새로 고쳐 확인하세요.': 'Chỉ hủy bắt đầu được với phiên đang làm việc. Hãy làm mới danh sách để kiểm tra.',
  '전에 작업한 적이 있는 W/O 라 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.': 'W/O này đã từng được làm trước đó nên không thể hủy bắt đầu. Hãy kết thúc công việc ở màn hình Công việc sản xuất.',
  '이미 실적·불량 등 기록이 있어 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.': 'Đã có ghi nhận (sản lượng, lỗi…) nên không thể hủy bắt đầu. Hãy kết thúc công việc ở màn hình Công việc sản xuất.',
  '퍼지 기록이 있어 시작을 취소할 수 없습니다. 퍼지를 먼저 취소하세요.': 'Đã có ghi nhận xả nhựa nên không thể hủy bắt đầu. Hãy hủy lượt xả nhựa trước.',
  '그사이 자재 투입이 바뀌었습니다. 다시 시도하세요.': 'Vật tư đưa vào vừa thay đổi. Hãy thử lại.',
  '작업 시작이 취소된 W/O 입니다. 작업지시 목록에서 다시 시작하세요.': 'W/O này đã bị hủy bắt đầu. Hãy bắt đầu lại từ danh sách lệnh sản xuất.',
  '없는 세션 참여 기록입니다.': 'Ghi nhận tham gia phiên không tồn tại.',
  '없는 참조입니다.': 'Mục được tham chiếu không tồn tại.',
  '숫자여야 합니다.': 'Phải là số.',
  '재개에는 사유를 담지 않습니다.': 'Khi tiếp tục thì không nhập lý do.',
  '중단 사유가 필요합니다.': 'Cần nhập lý do tạm dừng.',
  '작업 중에는 부작업자로만 참여합니다.': 'Khi phiên đang làm việc, chỉ tham gia được với vai trò công nhân phụ.',
  '종료된 세션에는 참여할 수 없습니다.': 'Không thể tham gia phiên đã kết thúc.',
  '이미 참여 중인 작업자입니다.': 'Công nhân này đang tham gia rồi.',
  '이미 이탈한 작업자입니다.': 'Công nhân này đã rời phiên rồi.',
  '주작업자는 작업 중에 이탈할 수 없습니다.': 'Công nhân chính không thể rời phiên khi đang làm việc.',
  '동시에 참여할 수 있는 작업자는 {0}명까지입니다.': 'Tối đa {0} công nhân tham gia cùng lúc.',
  '같은 작업자를 두 번 넣을 수 없습니다.': 'Không thể thêm cùng một công nhân hai lần.',
  '작업을 시작하는 작업자는 이미 주작업자로 참여합니다.': 'Công nhân bắt đầu công việc đã là công nhân chính của phiên.',
  '단말을 확인할 수 없어 작업을 시작할 수 없습니다.': 'Chưa xác nhận được máy nên không thể bắt đầu công việc.',
  '이 단말은 이 공정의 작업을 시작할 수 없습니다.': 'Máy này không được bắt đầu công việc ở công đoạn này.',
  '긴급 MES W/O 에서만 우회할 수 있습니다.': 'Chỉ MES W/O khẩn mới được bỏ qua.',
  '이 MES W/O 에 이미 열린 작업 세션이 있습니다. 목록을 새로 고친 뒤 [재개] 또는 [작업 이어하기]로 그 세션을 이어 가세요 — 다른 단말의 세션이면 그 단말에서 재개·종료하거나 관리웹에서 강제 종료하세요.':
    'MES W/O này đã có phiên làm việc đang mở. Hãy làm mới danh sách rồi bấm [Tiếp tục lại] hoặc [Tiếp tục công việc] để làm tiếp phiên đó. Nếu là phiên của máy khác, hãy tiếp tục hoặc kết thúc trên máy đó, hoặc buộc kết thúc trên Web quản trị.',

  // 작업 시작 · 중단 · 재개를 막는 W/O 상태
  '작업을 시작할 수 없는 W/O 입니다 — {0}': 'Không thể bắt đầu W/O này. {0}',
  '{0} 상태입니다. W/O 상태를 확인하세요.': 'W/O đang ở trạng thái {0}. Hãy kiểm tra trạng thái W/O.',
  '지금 상태({0})에서는 할 수 없습니다.': 'Không thực hiện được ở trạng thái hiện tại ({0}).',
  '배포 전입니다. 관리웹에서 W/O 를 배포한 뒤 시작하세요.': 'W/O chưa được phát hành. Hãy phát hành W/O trên Web quản trị rồi bắt đầu.',
  '완료된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.': 'W/O đã hoàn thành. Hãy làm mới danh sách W/O để kiểm tra.',
  '마감된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.': 'W/O đã đóng. Hãy làm mới danh sách W/O để kiểm tra.',
  '취소된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.': 'W/O đã bị hủy. Hãy làm mới danh sách W/O để kiểm tra.',
  '이미 중단된 W/O 입니다. 작업 시작 화면에서 [재개]하세요.': 'W/O này đã tạm dừng rồi. Hãy bấm [Tiếp tục lại] ở màn hình bắt đầu công việc.',
  '배포 전 W/O 는 중단할 수 없습니다. 배포·작업 시작 뒤에 중단하세요.': 'Không thể tạm dừng W/O chưa phát hành. Hãy tạm dừng sau khi đã phát hành và bắt đầu công việc.',
  '완료된 W/O 는 중단할 수 없습니다. W/O 목록을 새로 고쳐 확인하세요.': 'Không thể tạm dừng W/O đã hoàn thành. Hãy làm mới danh sách W/O để kiểm tra.',
  '마감된 W/O 는 중단할 수 없습니다. W/O 목록을 새로 고쳐 확인하세요.': 'Không thể tạm dừng W/O đã đóng. Hãy làm mới danh sách W/O để kiểm tra.',
  '취소된 W/O 는 중단할 수 없습니다. W/O 목록을 새로 고쳐 확인하세요.': 'Không thể tạm dừng W/O đã bị hủy. Hãy làm mới danh sách W/O để kiểm tra.',
  '작업 중인 세션이 없어 W/O 를 중단할 수 없습니다. 작업을 시작한 뒤에 중단하세요.': 'Không có phiên đang làm việc nên không thể tạm dừng W/O. Hãy bắt đầu công việc rồi mới tạm dừng.',

  // LOT 크기 바꾸기
  '이미 {0}개가 담긴 LOT 이 있어 그보다 작게 바꿀 수 없습니다.': 'Đã có LOT chứa {0} cái nên không thể đổi nhỏ hơn số đó.',
  'LOT 이 바뀌었습니다. 현재 LOT 을 다시 불러와 주세요.': 'LOT đã thay đổi. Hãy tải lại LOT hiện tại.',
  '배포 전 W/O 입니다. 배포한 뒤에 바꿔 주세요.': 'W/O chưa phát hành. Hãy đổi sau khi phát hành.',
  '이 W/O 의 LOT 은 바꿀 수 없습니다.': 'Không thể thay đổi LOT của W/O này.',

  // 작업지시 마감
  '진행 중이거나 중단된 W/O 만 마감됩니다 — {0}': 'Chỉ đóng được W/O đang làm hoặc đang tạm dừng. {0}',
  '편성 상태입니다. 배포·작업 시작 전의 W/O 는 마감하지 않고 취소합니다.': 'W/O đang ở trạng thái lập. W/O chưa phát hành hoặc chưa bắt đầu thì hủy chứ không đóng.',
  '확정 상태입니다. 배포·작업 시작 전의 W/O 는 마감하지 않고 취소합니다.': 'W/O đang ở trạng thái đã chốt. W/O chưa phát hành hoặc chưa bắt đầu thì hủy chứ không đóng.',
  '배포 상태입니다. 작업을 시작한 적 없는 W/O 는 마감하지 않고 취소합니다.': 'W/O đang ở trạng thái đã phát hành. W/O chưa từng bắt đầu thì hủy chứ không đóng.',
  '이미 마감된 W/O 입니다. 목록을 새로 고쳐 확인하세요.': 'W/O này đã đóng rồi. Hãy làm mới danh sách để kiểm tra.',
  '취소된 W/O 입니다. 목록을 새로 고쳐 확인하세요.': 'W/O đã bị hủy. Hãy làm mới danh sách để kiểm tra.',
  'OA 자동 W/O 는 flowtrack 에서 마감합니다 — 관리웹·POP 에서는 마감하지 않습니다.': 'W/O tự động OA được đóng trên flowtrack, không đóng trên Web quản trị hay POP.',
  '열린 작업 세션이 있어 마감할 수 없습니다(단말 {0} 외 {1}건). 그 단말에서 작업을 종료하거나 관리웹에서 작업 세션을 강제 종료한 뒤 다시 마감하세요.':
    'Còn phiên làm việc đang mở nên không thể đóng (máy {0} và {1} phiên khác). Hãy kết thúc công việc trên máy đó hoặc buộc kết thúc phiên làm việc trên Web quản trị rồi đóng lại.',
  '열린 작업 세션이 있어 마감할 수 없습니다(단말 {0}). 그 단말에서 작업을 종료하거나 관리웹에서 작업 세션을 강제 종료한 뒤 다시 마감하세요.':
    'Còn phiên làm việc đang mở nên không thể đóng (máy {0}). Hãy kết thúc công việc trên máy đó hoặc buộc kết thúc phiên làm việc trên Web quản trị rồi đóng lại.',
  '(양품 {0} / 지시 {1})': ' (đạt {0} / số lượng lệnh {1})',
  '미달 마감입니다{0}. 잔량 처분(이월 또는 소멸)을 골라 다시 마감하세요.':
    'Lần đóng này thiếu{0}. Hãy chọn xử lý lượng còn lại (chuyển sang kỳ sau hoặc xóa bỏ) rồi đóng lại.',
  '정상·초과 마감입니다{0}. 잔량 처분을 비우고 다시 마감하세요.': 'Lần đóng này bình thường hoặc vượt{0}. Hãy để trống xử lý lượng còn lại rồi đóng lại.',
  '미달·초과 마감은 사유가 필요합니다{0}. 미달·초과 사유를 골라 다시 마감하세요.': 'Đóng thiếu hoặc vượt thì cần lý do{0}. Hãy chọn lý do thiếu hoặc vượt rồi đóng lại.',
  '정상 마감에는 사유를 넣지 않습니다{0}. 사유를 비우고 다시 마감하세요.': 'Đóng bình thường thì không nhập lý do{0}. Hãy để trống lý do rồi đóng lại.',
  '자재 사용이 확정된 W/O라 투입할 수 없습니다': 'W/O đã chốt vật tư đã dùng nên không thể đưa vật tư vào',
  '자재 사용이 확정된 W/O라 실적을 등록할 수 없습니다': 'W/O đã chốt vật tư đã dùng nên không thể đăng ký kết quả',
  '자재 사용이 확정된 W/O라 실적을 정정할 수 없습니다': 'W/O đã chốt vật tư đã dùng nên không thể sửa kết quả',
  '자재 사용이 확정된 W/O라 불량을 등록할 수 없습니다': 'W/O đã chốt vật tư đã dùng nên không thể đăng ký lỗi',
  '자재 사용이 확정된 W/O라 처리할 수 없습니다.': 'W/O đã chốt vật tư đã dùng nên không thể xử lý.',
  '자재 사용이 확정된 W/O라 반납 처리할 수 없습니다.': 'W/O đã chốt vật tư đã dùng nên không thể xử lý trả vật tư.',
  '자재 사용이 확정된 W/O라 투입을 취소할 수 없습니다': 'W/O đã chốt vật tư đã dùng nên không thể hủy đưa vào',

  // 자재 사용 확정(W/O 마감 화면 · 여러 이유가 한 번에 나온다)
  '취소된 W/O에 사용을 확정할 자재가 없습니다': 'W/O đã hủy này không có vật tư nào cần chốt',
  '자재 사용을 확정할 수 없는 W/O 상태입니다': 'Trạng thái W/O này không thể chốt vật tư đã dùng',
  '이미 자재 사용이 확정된 W/O입니다': 'W/O này đã chốt vật tư đã dùng rồi',
  '취소 대기 중인 출고가 있습니다. 출고 취소를 끝내거나 취소 요청을 거둔 뒤 자재 사용을 확정해 주세요. ({0})':
    'Có phiếu xuất kho đang chờ hủy. Hãy hoàn tất việc hủy xuất kho hoặc rút yêu cầu hủy rồi chốt vật tư đã dùng. ({0})',
  '자재 수량이 실적과 맞지 않습니다. 남는 자재는 반납하거나 사용 후 폐기로, 모자란 자재는 채움으로 맞춘 뒤 자재 사용을 확정해 주세요.':
    'Số lượng vật tư không khớp với kết quả. Vật tư thừa hãy trả lại hoặc hủy vật tư sau khi dùng, vật tư thiếu hãy bù bằng «Bổ sung», rồi chốt vật tư đã dùng.',
  '투입 확인이 안 된 자재 LOT이 있습니다. 사용하지 않았으면 반납하거나 폐기하고, 사용했으면 투입 확인을 해 주세요. ({0})':
    'Có LOT vật tư chưa xác nhận nạp. Nếu chưa dùng thì hãy trả lại hoặc hủy vật tư, nếu đã dùng thì hãy «Xác nhận nạp». ({0})',
  '창고가 아직 받지 않은 반납이 있습니다. 창고에서 반납을 받거나 현장 반납을 취소한 뒤 자재 사용을 확정해 주세요. ({0})':
    'Có vật tư trả lại mà kho chưa nhận. Hãy để kho nhận vật tư trả hoặc hủy trả tại xưởng rồi chốt vật tư đã dùng. ({0})',
  '반제품 투입 단위를 W/O 단위로 바꿀 수 없습니다. 단위 환산을 등록하거나 반제품 투입 확인으로 메운 뒤 자재 사용을 확정해 주세요.':
    'Không thể đổi đơn vị bán thành phẩm đã đưa vào sang đơn vị của W/O. Hãy đăng ký quy đổi đơn vị hoặc bù bằng xác nhận nạp bán thành phẩm rồi chốt vật tư đã dùng.',
  '반제품 투입이 실적보다 {0} 부족합니다. 반제품 투입 확인으로 메운 뒤 자재 사용을 확정해 주세요.':
    'Bán thành phẩm đưa vào ít hơn kết quả {0}. Hãy bù bằng xác nhận nạp bán thành phẩm rồi chốt vật tư đã dùng.',
  '자재 사용 자동 확정 일수는 0 이상의 정수입니다(0 = 끔).': 'Số ngày tự động chốt vật tư đã dùng phải là số nguyên từ 0 trở lên (0 = tắt).',

  // 실적 등록
  '0보다 작을 수 없습니다.': 'Không được nhỏ hơn 0.',
  '다섯 수량의 합이 0일 수 없습니다.': 'Tổng năm số lượng không được bằng 0.',
  '배분 수량은 0보다 커야 합니다.': 'Số lượng phân bổ phải lớn hơn 0.',
  '같은 LOT 을 두 번 배분할 수 없습니다.': 'Không thể phân bổ cùng một LOT hai lần.',
  '양품을 담을 LOT 이 없습니다. 현재 LOT 을 다시 불러온 뒤 저장해 주세요.': 'Không có LOT để ghi số lượng đạt. Hãy tải lại LOT hiện tại rồi lưu.',
  '이 수량을 담으면 LOT 크기를 넘습니다. 더 담을 수 있는 수량은 {0}입니다.': 'Ghi số lượng này sẽ vượt kích thước LOT. Số lượng có thể ghi thêm là {0}.',
  '이 LOT 은 다 찼습니다. 더 만든 수량은 새 LOT 에 담아 주세요.': 'LOT này đã đầy. Hãy ghi số lượng làm thêm vào LOT mới.',
  '양품을 담을 생산 LOT 을 골라 주세요.': 'Vui lòng chọn LOT sản xuất để ghi số lượng đạt.',
  '배분 합계가 양품수량을 넘을 수 없습니다.': 'Tổng phân bổ không được vượt số lượng đạt.',
  '실적을 받을 수 없는 MES W/O 상태입니다.': 'MES W/O ở trạng thái này không nhận được kết quả.',
  '마감된 작업지시에는 실적을 추가할 수 없습니다.': 'Không thể thêm kết quả vào lệnh sản xuất đã đóng.',
  '채우던 LOT 이 있습니다. 현재 LOT 을 다시 불러와 주세요.': 'Đang có LOT chưa đầy. Hãy tải lại LOT hiện tại.',
  'LOT 크기가 없습니다. LOT 크기를 먼저 정해 주세요.': 'Chưa có kích thước LOT. Hãy đặt kích thước LOT trước.',
  '이 W/O 에는 LOT 을 새로 만들 수 없습니다.': 'Không thể tạo LOT mới cho W/O này.',
  '새 LOT 과 있는 LOT 을 함께 고를 수 없습니다.': 'Không thể chọn đồng thời LOT mới và LOT có sẵn.',
  '새 LOT 에는 양품이 있어야 합니다.': 'LOT mới phải có số lượng đạt.',
  '이 W/O 에 담을 수 없는 LOT 입니다. 현재 LOT 을 다시 불러온 뒤 저장해 주세요.': 'Không thể ghi vào LOT này cho W/O này. Hãy tải lại LOT hiện tại rồi lưu lại.',
  '재작업 실적은 원래 LOT 에 그대로 기록합니다 — 생산 LOT 을 고르지 않습니다.': 'Kết quả làm lại được ghi vào LOT ban đầu, nên không chọn LOT sản xuất.',
  '실적 단위는 W/O 단위({0})여야 합니다.': 'Đơn vị kết quả phải là đơn vị của W/O ({0}).',
  '{0} 단위는 정수로만 적을 수 있습니다.': 'Đơn vị {0} chỉ nhập được số nguyên.',
  '실적 시각이 현재 시각보다 늦을 수 없습니다. 기기 시계를 확인하세요.': 'Thời điểm kết quả không được muộn hơn thời điểm hiện tại. Hãy kiểm tra đồng hồ của thiết bị.',
  '실적 시각은 W/O 배포 시각보다 앞설 수 없습니다. 기기 시계를 확인하세요.': 'Thời điểm kết quả không được sớm hơn thời điểm phát hành W/O. Hãy kiểm tra đồng hồ của thiết bị.',
  '실적 시각은 작업 시작 시각보다 앞설 수 없습니다. 기기 시계를 확인하세요.': 'Thời điểm kết quả không được sớm hơn thời điểm bắt đầu công việc. Hãy kiểm tra đồng hồ của thiết bị.',
  '재작업 실적의 단위는 W/O 단위와 같아야 합니다.': 'Đơn vị của kết quả làm lại phải giống đơn vị của W/O.',
  '재작업 실적은 W/O 수량을 넘을 수 없습니다. 더 등록할 수 있는 수량은 {0}입니다.': 'Kết quả làm lại không được vượt số lượng W/O. Số lượng còn có thể đăng ký là {0}.',
  '재작업 실적이 W/O 수량보다 {0}만큼 모자라 마감할 수 없습니다. 고치지 못한 수량은 불량이나 폐기로 등록한 뒤 마감하고, 재작업을 그만두려면 W/O 를 취소하세요.':
    'Kết quả làm lại còn thiếu {0} so với số lượng W/O nên không thể đóng. Hãy đăng ký số lượng không sửa được là lỗi hoặc phế phẩm rồi đóng; nếu muốn dừng làm lại, hãy hủy W/O.',
  '원래 LOT 의 재고가 이동 중이라 불량 수량을 나눌 수 없습니다. 재고 이동을 끝낸 뒤 다시 등록하세요.':
    'Tồn kho của LOT ban đầu đang được chuyển nên không thể tách số lượng lỗi. Hãy hoàn tất chuyển kho rồi đăng ký lại.',
  '불량 수량을 새 LOT 으로 나눈 재작업 실적은 정정할 수 없습니다. 나눈 LOT 은 부적합 처분에서 처리하세요.':
    'Không thể sửa kết quả làm lại đã tách số lượng lỗi thành LOT mới. Hãy xử lý LOT đã tách ở phần xử lý không phù hợp.',
  'OQC 를 다시 판정한 LOT 의 재작업 실적은 정정할 수 없습니다.': 'Không thể sửa kết quả làm lại của LOT đã được phán định OQC lại.',
  '폐번된 LOT 에는 배분할 수 없습니다.': 'Không thể phân bổ vào LOT đã bị hủy số.',
  '이 작업 세션은 이 W/O 의 세션이 아닙니다 — 실적 화면에서 W/O 를 다시 고른 뒤 다시 등록하세요.':
    'Phiên làm việc này không thuộc W/O này. Hãy chọn lại W/O ở màn hình nhập kết quả rồi đăng ký lại.',
  '재공 재고를 잡는 W/O 의 실적 단위는 생산 LOT 의 단위와 같아야 합니다.': 'Đơn vị kết quả của W/O có tồn kho bán thành phẩm phải giống đơn vị của LOT sản xuất.',
  '불량 수량은 0보다 커야 합니다.': 'Số lượng lỗi phải lớn hơn 0.',
  '불량 수량은 소수 여섯째 자리까지입니다.': 'Số lượng lỗi tối đa sáu chữ số thập phân.',
  '같은 불량 코드를 두 번 실을 수 없습니다.': 'Không thể nhập cùng một mã lỗi hai lần.',
  '불량 유형 수량의 합이 불량수량과 다릅니다.': 'Tổng số lượng theo loại lỗi khác với số lượng lỗi.',
  '사용할 수 없는 불량 코드입니다 — 사용 중인 상세 코드여야 합니다.': 'Mã lỗi này không dùng được. Phải là mã chi tiết đang dùng.',

  // 실적 정정
  '없는 생산 실적입니다.': 'Kết quả sản xuất không tồn tại.',
  '이미 정정된 실적입니다. 최신 정정본을 정정하십시오.': 'Kết quả này đã được sửa. Hãy sửa trên bản sửa mới nhất.',
  '이 W/O 의 실적이 아닙니다.': 'Không phải kết quả của W/O này.',
  '취소한 실적은 고칠 수 없습니다. 실적을 새로 입력해 주세요.': 'Không thể sửa kết quả đã hủy. Hãy nhập kết quả mới.',
  '사유가 기타이면 정정 내용을 입력해 주세요.': 'Nếu lý do là «Khác», hãy nhập nội dung sửa.',
  '이 작업지시는 마감되어 수량을 정정할 수 없습니다. ERP 생산입고가 이미 송신 대기 중입니다.':
    'Lệnh sản xuất này đã đóng nên không thể sửa số lượng. Nhập kho sản xuất ERP đã ở trạng thái chờ gửi.',
  '재공에 남은 수량({0})보다 많이 줄일 수 없습니다. 재공에서 옮긴 재고를 되돌린 뒤 정정해 주세요.':
    'Không thể giảm nhiều hơn số lượng bán thành phẩm còn lại ({0}). Hãy hoàn tác phần đã chuyển khỏi tồn kho bán thành phẩm rồi sửa.',
  '이미 LOT 에 배분된 실적은 그 LOT 들에 같은 비율로 나눕니다 — LOT 을 고르지 않습니다.':
    'Kết quả đã phân bổ vào LOT được chia cho các LOT đó theo cùng tỷ lệ, nên không chọn LOT.',
  'LOT 은 양품이 없던 실적에 양품을 넣을 때만 고릅니다.': 'Chỉ chọn LOT khi thêm số lượng đạt vào kết quả chưa có số lượng đạt.',
  '양품이 없던 실적에 양품을 넣으려면 배분할 생산 LOT 을 골라야 합니다(예: 양품·불량 재판정으로 불량을 양품으로 돌릴 때).':
    'Muốn thêm số lượng đạt vào kết quả chưa có số lượng đạt thì phải chọn LOT sản xuất để phân bổ (ví dụ: khi đánh giá lại đạt/lỗi và chuyển lỗi thành đạt).',
  'OQC 불합격 LOT은 실적 수량을 고칠 수 없습니다. 재작업 뒤 다시 합격하거나 정상으로 처리된 다음 고쳐 주세요.':
    'LOT Không đạt OQC không thể sửa số lượng kết quả. Hãy sửa sau khi LOT đạt lại sau làm lại hoặc đã được xử lý thành bình thường.',
  'OQC 불합격 LOT 에는 실적을 더 담을 수 없습니다. 다른 생산 LOT 에 담아 주세요.':
    'Không thể thêm kết quả vào LOT Không đạt OQC. Hãy ghi vào LOT sản xuất khác.',
  'OQC 에 합격한 LOT 은 수량을 늘릴 수 없습니다. 다른 생산 LOT 에 담거나, OQC 를 보류로 다시 판정한 뒤 늘리고 다시 검사하세요.':
    'Không thể tăng số lượng của LOT đã Đạt OQC. Hãy ghi vào LOT sản xuất khác, hoặc đánh giá lại OQC thành Tạm giữ, tăng số lượng rồi kiểm tra lại.',
  '이 LOT은 이미 {0}되어 수량을 정정할 수 없습니다. {1} 취소한 뒤 정정해 주세요.': 'LOT này đã được {0} nên không thể sửa số lượng. Hãy hủy {1} rồi sửa.',
  '출하': 'xuất hàng',
  '출하를': 'việc xuất hàng',
  '제품 분리': 'tách sản phẩm',
  '제품 분리를': 'việc tách sản phẩm',
  '입고': 'nhập kho',
  '입고를': 'việc nhập kho',
  '다음 공정 투입': 'đưa vào công đoạn sau',
  '다음 공정 투입을': 'việc đưa vào công đoạn sau',
  '다른 LOT 을 채우는 데 사용': 'dùng để bù cho LOT khác',
  '제품을 받은 LOT 의 OQC 판정을': 'đánh giá OQC của LOT nhận hàng',
  'OQC 에서 불량이 분리': 'tách hàng lỗi khi OQC',
  'OQC 판정을': 'đánh giá OQC',

  // 작업 전 확인
  '없는 MES W/O 입니다.': 'MES W/O không tồn tại.',
  '없는 설비입니다.': 'Thiết bị không tồn tại.',
  '없는 점검 이력입니다.': 'Lịch sử kiểm tra định kỳ không tồn tại.',
  'OVERRIDDEN 판정은 사유가 필요합니다.': 'Quyết định OVERRIDDEN cần có lý do.',

  // 수리 투입 · 반출(M-02-02)
  '없는 불량 기록입니다.': 'Bản ghi lỗi không tồn tại.',
  '수리 수량은 0보다 커야 합니다.': 'Số lượng sửa chữa phải lớn hơn 0.',
  '이 불량에 열린 수리 건이 이미 있습니다.': 'Lỗi này đang có lượt sửa chữa chưa lấy ra.',
  '없는 수리 건입니다.': 'Lượt sửa chữa không tồn tại.',
  '이미 반출된 수리 건입니다.': 'Lượt sửa chữa này đã được lấy ra rồi.',
  '투입 시각보다 앞설 수 없습니다.': 'Không được sớm hơn thời điểm đưa vào.',

  // W/O 목록 조회
  '기간 조건은 공장을 함께 보내야 합니다.': 'Khi lọc theo khoảng thời gian, hãy chọn cả nhà máy.',
  '마감 기간은 workHistory=true 와 함께 씁니다.': 'Khoảng thời gian đóng chỉ dùng cùng workHistory=true.',
  '작업 이력은 정렬이 정해져 있습니다 — sort 를 빼세요.': 'Lịch sử làm việc có thứ tự cố định. Hãy bỏ sort.',
  '작업 이력은 마감 기간이 필요합니다 — closedFrom 과 closedTo 를 함께 주세요.': 'Lịch sử làm việc cần khoảng thời gian đóng. Hãy gửi cả closedFrom và closedTo.',
  '마감 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.': 'Khoảng thời gian đóng phải kết thúc sau khi bắt đầu và không quá 92 ngày.',
  '상태가 비어 있습니다. 상태를 하나 이상 고르거나 이 조건을 빼세요.': 'Chưa chọn trạng thái. Hãy chọn ít nhất một trạng thái hoặc bỏ điều kiện này.',
  '달성률 정렬은 계획 시작 기간이 92일 이하일 때만 사용할 수 있습니다.':
    'Chỉ sắp xếp được theo tỷ lệ đạt khi khoảng ngày bắt đầu kế hoạch không quá 92 ngày.',
  '판정으로 거르려면 계획 시작 기간(92일 이하)을 정하거나, 마감·취소를 뺀 상태만 고르세요.':
    'Muốn lọc theo đánh giá, hãy nhập khoảng ngày bắt đầu kế hoạch (tối đa 92 ngày) hoặc bỏ trạng thái đã đóng và đã hủy.',
  // 품목-생산라인 연결(생산라인 관리 「생산 품목」 탭)
  '{0} 은(는) 반제품 · 제품이라 생산 창고를 정하지 않습니다.': '{0} là bán thành phẩm · thành phẩm nên không chỉ định kho sản xuất.',
  '생산 창고를 정하지 않은 품목은 공장을 골라야 볼 수 있습니다.': 'Hãy chọn nhà máy để xem mặt hàng chưa chỉ định kho sản xuất.',
  '이 공장에서 사용 중인 생산창고가 아닙니다.': 'Không phải kho sản xuất đang sử dụng của nhà máy này.',
  '이 공장의 생산라인이 아닙니다.': 'Không phải dây chuyền sản xuất của nhà máy này.',
  '이 품목은 이미 이 생산라인에 연결되어 있습니다.': 'Mặt hàng này đã được gắn với dây chuyền sản xuất này.',
  '없는 품목-라인 연결입니다.': 'Không có liên kết giữa mặt hàng và dây chuyền này.',
  '생산라인 코드가 비었습니다.': 'Chưa nhập mã dây chuyền sản xuất.',
  '이 공장에 없는 생산라인 코드입니다.': 'Nhà máy này không có mã dây chuyền sản xuất này.',
  '품목 코드가 비었습니다.': 'Chưa nhập mã mặt hàng.',
  'MES 에 없거나 사용 중지된 품목입니다.': 'Mặt hàng không có trong MES hoặc đã ngừng sử dụng.',
  '우선순위는 0 이상의 정수입니다.': 'Thứ tự ưu tiên phải là số nguyên từ 0 trở lên.',
  '파일 안에 같은 품목·생산라인이 두 번 있습니다.': 'Trong tệp có cùng mặt hàng và dây chuyền sản xuất hai lần.',
  '파일 안에 이 품목의 기본 라인이 이미 있습니다.': 'Trong tệp đã có dây chuyền mặc định cho mặt hàng này.',
  // 취소·변경된 ERP W/O(생산 계획 확정 · 배포 · ERP W/O 변경 관리자 확인)
  '취소된 ERP W/O 입니다. 그대로 생산하려면 「ERP W/O 변경 관리자 확인」 화면에서 「기존 작업지시 유지」를 고르세요.':
    'ERP W/O này đã bị hủy. Nếu vẫn muốn sản xuất, hãy chọn "Giữ nguyên lệnh sản xuất" ở màn hình "Quản trị xác nhận thay đổi P/O".',
  '배포한 작업지시는 수량을 바꿀 수 없습니다. 편성을 수정한 뒤 다시 배포하세요.':
    'Không thể đổi số lượng của lệnh sản xuất đã phát hành. Hãy sửa phần đã lập rồi phát hành lại.',
  // 금형 확인(사용자 결정 2026-12-26)
  '이 작업지시의 금형이 아닙니다. 계획 금형은 {0} 입니다.': 'Không phải khuôn của lệnh sản xuất này. Khuôn theo kế hoạch là {0}.',
  '이 작업지시에는 계획한 금형이 없습니다.': 'Lệnh sản xuất này không có khuôn theo kế hoạch.',
};
