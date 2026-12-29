/**
 * 공통 거절 문구 — 로그인 · 단말 권한 · 저장 충돌 · 입력 기본 검사. 왼쪽은 코드의 한국어 문장 그대로다(`${…}` 자리는 `{0}` · `{1}`).
 * 낱말은 화면 용어집(omf-mes-client `packages/i18n/src/vi/GLOSSARY.md`)을 따른다. 메뉴 경로는 한국어 문구의 이름을 옮기지 않고
 * 관리웹 메뉴가 실제로 보이는 베트남어 이름(`nav-tree.ts` 의 `labelVi`)을 적는다. 권한 · 단추 이름은 화면처럼 «…» · […] 로 싼다.
 */
export const COMMON_VI: Readonly<Record<string, string>> = {
  // 로그인 · 계정
  '로그인이 필요합니다.': 'Cần đăng nhập.',
  '세션이 필요합니다.': 'Cần đăng nhập.',
  '아이디 또는 비밀번호가 맞지 않습니다': 'Tên đăng nhập hoặc mật khẩu không đúng',
  '사용할 수 없는 계정입니다.': 'Tài khoản này không dùng được.',
  '현재 비밀번호가 맞지 않습니다.': 'Mật khẩu hiện tại không đúng.',

  '아직 받지 않는 값입니다. 서버를 업데이트한 뒤 쓸 수 있습니다.': 'Máy chủ chưa hỗ trợ giá trị này. Hãy cập nhật máy chủ rồi dùng.',

  // 단말
  '단말 인증 범위 밖입니다.': 'Máy này không được phép dùng chức năng này.',
  '단말 토큰이 유효하지 않습니다 — 재발급이 필요합니다.': 'Token của máy này không hợp lệ. Cần cấp lại.',
  '{0}에 토큰을 다시 받아 이 기기의 등록이 풀렸습니다({1}). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.':
    'Token đã được cấp lại lúc {0} nên máy này đã bị hủy đăng ký ({1}). Hãy lấy token mới trên Web quản trị rồi đăng ký máy lại.',
  '단말 토큰이 바뀌어 이 기기의 등록이 풀렸습니다({0}). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.':
    'Token của máy đã thay đổi nên máy này đã bị hủy đăng ký ({0}). Hãy lấy token mới trên Web quản trị rồi đăng ký máy lại.',
  '사용 중지된 단말입니다({0}). 관리웹 시스템 관리 › 단말 관리에서 사용으로 바꾸세요.':
    'Máy này đã ngừng sử dụng ({0}). Hãy chuyển sang sử dụng ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
  '없는 설비(#{0})로 조회했습니다. POP 을 다시 시작하세요.':
    'Đã tra cứu bằng thiết bị không tồn tại (#{0}). Hãy khởi động lại POP.',
  '없는 설비(#{0})로 조회했습니다. 이 단말의 설비는 {1}({2})입니다. POP 을 다시 시작하세요.':
    'Đã tra cứu bằng thiết bị không tồn tại (#{0}). Thiết bị của máy này là {1} ({2}). Hãy khởi động lại POP.',
  '사용 중지되거나 삭제된 위치에는 재고를 둘 수 없습니다 — 다른 위치를 고릅니다.': 'Không thể để hàng vào vị trí đã ngừng dùng hoặc đã xóa. Hãy chọn vị trí khác.',
  '이 기기에 지정되지 않은 창고입니다. 작업 창고를 다시 고르세요.': 'Kho này chưa được gán cho máy này. Hãy chọn lại kho làm việc.',
  '작업 창고 번호(X-Warehouse-Id)가 올바르지 않습니다. 작업 창고를 다시 고르세요.': 'Mã kho làm việc (X-Warehouse-Id) không đúng. Hãy chọn lại kho làm việc.',
  '기본 창고를 지정한 창고 중에서 고르세요.': 'Hãy chọn kho mặc định trong số các kho đã gán.',
  '지금 작업 창고의 자재만 위치를 옮길 수 있습니다.': 'Chỉ chuyển được vị trí của vật tư thuộc kho làm việc hiện tại.',
  '이 W/O 는 취소됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã bị hủy. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã đóng. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 완료됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã hoàn thành. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 배포 전입니다 — 관리웹에서 배포한 뒤 작업하세요.': 'W/O này chưa được phát hành. Hãy phát hành trên Web quản trị rồi mới làm việc.',
  '이 단말에는 이 W/O 공정의 {0} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 해당 공정의 「{1}」을 켜세요.':
    'Máy này không có quyền «{0}» ở công đoạn của W/O này. Hãy bật «{1}» của công đoạn đó ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
  '이 단말에는 {0} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 이 단말 공정의 「반납 가능」을 켜세요.':
    'Máy này không có quyền «{0}». Hãy bật «Trả lại vật tư» của công đoạn gán cho máy này ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
  '이 단말에는 반납 입고 권한이 없습니다. 관리웹 시스템 관리 › 단말 관리에서 이 단말에 창고를 지정하세요.':
    'Máy này không có quyền «Nhập trả vật tư». Hãy chỉ định kho cho máy này ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
  '작업 시작': 'Bắt đầu công việc',
  '자재 투입': 'Đưa vật tư vào',
  '실적 입력': 'Nhập kết quả',
  '작업지시 마감': 'Đóng lệnh sản xuất',
  '반납 처리': 'Xử lý trả vật tư',
  '반납 입고': 'Nhập trả vật tư',
  '고른 금형이 이 단말 공장의 금형이 아닙니다. 관리웹 기준정보 관리 › 툴·금형 › 툴/금형/지그 마스터에서 금형의 공장을 확인하거나 다른 금형을 고르세요.':
    'Khuôn đã chọn không thuộc nhà máy của máy này. Hãy kiểm tra nhà máy của khuôn ở Dữ liệu gốc › Công cụ · khuôn › Dữ liệu gốc công cụ / khuôn / đồ gá trên Web quản trị, hoặc chọn khuôn khác.',
  '고른 작업 세션은 이 단말이 연 세션이 아닙니다 — 이 단말의 작업 시작 화면에서 세션을 다시 연 뒤 실적을 다시 등록하세요.':
    'Phiên làm việc đã chọn không phải do máy này mở. Hãy mở lại phiên ở màn hình bắt đầu công việc của máy này rồi đăng ký lại kết quả.',
  '고른 설비가 이 단말 공장의 설비가 아닙니다. 관리웹 기준정보 관리 › 설비 › 설비·설비그룹 마스터에서 설비의 공장을 확인하거나 다른 설비를 고르세요.':
    'Thiết bị đã chọn không thuộc nhà máy của máy này. Hãy kiểm tra nhà máy của thiết bị ở Dữ liệu gốc › Quản lý dây chuyền sản xuất › Thiết bị trên Web quản trị, hoặc chọn thiết bị khác.',
  '고른 설비로 작업할 수 없습니다 — 이 단말 공장의 가동 중(IN_SERVICE) 설비만 실을 수 있습니다. 관리웹 기준정보 관리 › 설비 › 설비·설비그룹 마스터에서 설비의 공장·상태를 확인하거나 다른 설비를 고르세요.':
    'Không làm việc được với thiết bị đã chọn. Chỉ dùng được thiết bị đang hoạt động (IN_SERVICE) thuộc nhà máy của máy này. Hãy kiểm tra nhà máy và trạng thái của thiết bị ở Dữ liệu gốc › Quản lý dây chuyền sản xuất › Thiết bị trên Web quản trị, hoặc chọn thiết bị khác.',
  '없는 작업자 사번입니다.': 'Mã nhân viên không tồn tại.',

  '없는 단말입니다.': 'Máy không tồn tại.',
  '단말 인증이 필요합니다.': 'Máy này cần được xác thực.',
  '단말 등록 토큰이 유효하지 않습니다.': 'Token đăng ký máy không hợp lệ.',
  '등록 확인 본문은 비어 있어야 합니다.': 'Nội dung yêu cầu xác nhận đăng ký phải để trống.',
  '단말에서만 쓰는 기능입니다.': 'Chức năng này chỉ dùng được trên máy POP hoặc PDA.',
  'PDA 단말에서만 볼 수 있습니다.': 'Chỉ xem được trên PDA.',
  '단말은 W/O 를 골라 실적을 읽습니다 — workOrderId 가 필요합니다.': 'Trên máy, hãy chọn W/O để xem kết quả. Cần workOrderId.',
  '단말 작업 감사 정보가 올바르지 않습니다.': 'Thông tin ghi vết thao tác trên máy không đúng.',
  '활성 동일 공장 작업자와 단말이 필요합니다.': 'Công nhân và máy phải đang hoạt động và thuộc cùng một nhà máy.',
  '작업자 사번 헤더가 필요합니다.': 'Cần header mã nhân viên.',
  '이 공장 작업자 사번이 필요합니다.': 'Cần mã nhân viên của công nhân thuộc nhà máy này.',
  '작업자 인증이 없습니다.': 'Chưa xác nhận công nhân.',
  '세션이 없습니다.': 'Chưa đăng nhập.',
  '이 화면은 OA 사업부 전용입니다.': 'Màn hình này chỉ dành cho bộ phận OA.',
  '게시된 모바일 릴리스가 없습니다.': 'Chưa có bản ứng dụng PDA nào được phát hành.',

  // 저장 충돌 · 같은 요청
  '다른 작업과 겹쳐 저장하지 못했습니다. 다시 시도해 주세요.': 'Chưa lưu được vì trùng với thao tác khác. Hãy thử lại.',
  '다른 사용자가 먼저 저장했습니다. 다시 불러온 뒤 저장하세요.': 'Người dùng khác đã lưu trước. Hãy tải nội dung mới nhất rồi lưu lại.',
  '기간계 재동기화가 같은 자료를 갱신했습니다. 다시 불러온 뒤 저장하세요.': 'Hệ thống ngoài đã đồng bộ lại mục này. Hãy tải nội dung mới nhất rồi lưu lại.',
  '같은 자료를 처리 중입니다. 잠시 뒤 다시 확인하세요.': 'Công việc khác đang xử lý mục này. Lát nữa hãy kiểm tra lại.',
  '같은 요청이 처리 중입니다. 잠시 뒤 다시 확인하세요.': 'Yêu cầu này đang được xử lý. Lát nữa hãy kiểm tra lại.',
  '같은 요청 키로 다른 내용이 왔습니다. 새 키로 보내세요.': 'Cùng một khóa yêu cầu nhưng nội dung khác. Hãy gửi bằng khóa mới.',
  'Idempotency-Key 헤더가 필요합니다.': 'Cần header Idempotency-Key.',
  'Idempotency-Key 는 uuid 여야 합니다.': 'Idempotency-Key phải là UUID.',
  'Idempotency-Key 헤더에 UUID가 필요합니다.': 'Header Idempotency-Key phải là UUID.',
  '작업자 또는 멱등 키가 없습니다.': 'Thiếu công nhân hoặc Idempotency-Key.',
  '단말 작업자와 멱등 키가 필요합니다.': 'Cần công nhân đang thao tác trên máy và Idempotency-Key.',
  'If-Match 헤더가 필요합니다. 상세 조회의 ETag 값을 담으세요.': 'Cần header If-Match. Hãy gửi giá trị ETag của lần tra cứu chi tiết.',
  'If-Match 는 상세 조회가 내린 ETag 값이어야 합니다.': 'If-Match phải là giá trị ETag nhận được khi tra cứu chi tiết.',
  '진행 중인 승인 요청이 이미 있습니다.': 'Đã có yêu cầu phê duyệt đang xử lý.',
  '승인이 필요합니다. 다시 상신하십시오.': 'Cần được phê duyệt. Hãy trình duyệt lại.',

  // 입력 기본 검사 · 그 밖
  '참조하는 대상이 없습니다.': 'Không tìm thấy mục được tham chiếu.',
  '이미 있는 값입니다.': 'Giá trị này đã tồn tại.',
  '대상을 찾을 수 없습니다.': 'Không tìm thấy mục cần xử lý.',
  '공백만으로는 채울 수 없습니다.': 'Không được chỉ gồm khoảng trắng.',
  'YYYY-MM-DD 형식입니다.': 'Phải theo định dạng YYYY-MM-DD.',
  'YYYY-MM-DD 형식의 실재하는 날짜여야 합니다.': 'Phải là ngày có thật theo định dạng YYYY-MM-DD.',
  '유효한 date-time 형식이 아닙니다.': 'Không đúng định dạng ngày giờ.',
  '마이크로초로 보존할 수 없는 시각입니다.': 'Không lưu được thời điểm này với độ chính xác micro giây.',
  'true 또는 false 여야 합니다.': 'Phải là true hoặc false.',
  'true 나 false 여야 합니다.': 'Phải là true hoặc false.',
  '문자열이어야 합니다.': 'Phải là chuỗi ký tự.',
  '상태 값이 올바르지 않습니다.': 'Giá trị trạng thái không đúng.',
  '페이지 범위가 너무 큽니다.': 'Phạm vi trang quá lớn.',
  '공장이 필요합니다.': 'Cần chỉ định nhà máy.',
  '{0} 중 하나입니다.': 'Phải là một trong {0}.',
  '{0} 중 하나이고, 뒤에 ,asc · ,desc 를 붙일 수 있습니다.': 'Phải là một trong {0}. Phía sau có thể thêm ,asc hoặc ,desc.',
  '{0} 중 하나에 ,asc 나 ,desc 를 붙입니다.': 'Phải là một trong {0}, kèm ,asc hoặc ,desc.',
  '{0} 에 없는 코드입니다.': 'Mã không có trong {0}.',
  '{0} 에 없거나 사용 중지된 코드입니다.': 'Mã không có trong {0} hoặc đã ngừng dùng.',
  '첨부 저장 경로가 설정되지 않았습니다.': 'Chưa cài đặt đường dẫn lưu tệp đính kèm.',
  '요청을 처리하지 못했습니다.': 'Không xử lý được yêu cầu.',

  // 조회 기간 — 날짜 이름은 화면의 조회 조건 이름이다. 번호 목록은 호출 자리가 적은 글자열이 통째로 바뀐다.
  '{0} 시작({1})이 비었습니다. 시작일을 넣어 다시 조회하세요 — 기간은 최대 {2}일입니다.':
    'Chưa nhập ngày bắt đầu ở mục «{0}» ({1}). Hãy nhập ngày bắt đầu rồi tra cứu lại. Khoảng thời gian tối đa là {2} ngày.',
  '{0} 종료({1})가 시작({2})보다 앞섭니다. 종료일을 시작일 이후로 고쳐 다시 조회하세요.':
    'Ở mục «{0}», ngày kết thúc ({1}) sớm hơn ngày bắt đầu ({2}). Hãy sửa ngày kết thúc từ ngày bắt đầu trở đi rồi tra cứu lại.',
  '{0} 기간이 {1}일입니다. {2}일 이내로 줄여 다시 조회하세요.':
    'Khoảng thời gian ở mục «{0}» dài {1} ngày. Hãy rút ngắn còn tối đa {2} ngày rồi tra cứu lại.',
  '{0} 기간이 {1}일입니다. {2}일 이내로 줄여 다시 조회하세요 — 종료일을 넣지 않으면 오늘까지로 셉니다.':
    'Khoảng thời gian ở mục «{0}» dài {1} ngày. Hãy rút ngắn còn tối đa {2} ngày rồi tra cứu lại. Nếu không nhập ngày kết thúc thì tính đến hôm nay.',
  '조회 기간이 없습니다. {0} 시작({1})을 넣거나 {2} 중 하나를 넣어 다시 조회하세요. 기간은 최대 {3}일입니다.':
    'Chưa có khoảng thời gian tra cứu. Hãy nhập ngày bắt đầu ở mục «{0}» ({1}) hoặc một trong các mục sau rồi tra cứu lại: {2}. Khoảng thời gian tối đa là {3} ngày.',
  '상대(partnerId)·{0} 시작(dateFrom)·종료(dateTo)는 함께 넣어야 합니다. {1} 을 넣어 다시 찾으세요.':
    'Phải nhập cùng lúc đối tác (partnerId), ngày bắt đầu (dateFrom) và ngày kết thúc (dateTo) ở mục «{0}». Hãy nhập {1} rồi tìm lại.',
  '입고일': 'Ngày nhập kho',
  '입하일': 'Ngày nhập hàng',
  '출하일': 'Ngày xuất hàng',
  '생산일': 'Ngày sản xuất',
  '투입일': 'Ngày đưa vào',
  'LOT 번호(lotNo), W/O 번호(workOrderNo), 입하 번호(inboundReceiptNo)': 'số LOT (lotNo), số W/O (workOrderNo), số nhập hàng (inboundReceiptNo)',
  '생산 LOT 번호(lotNo), 출하 번호(shipmentNo), W/O 번호(workOrderNo)': 'số LOT sản xuất (lotNo), số phiếu xuất hàng (shipmentNo), số W/O (workOrderNo)',
  '자재 LOT 번호(lotNo), 입하 번호(inboundReceiptNo)': 'số LOT vật tư (lotNo), số nhập hàng (inboundReceiptNo)',
  'LOT 번호(lotNo), 입하 번호(inboundReceiptNo), W/O 번호(workOrderNo), 입하 LOT 번호(inboundLotNo), 입하 LOT(inboundLotId)':
    'số LOT (lotNo), số nhập hàng (inboundReceiptNo), số W/O (workOrderNo), số LOT nhập hàng (inboundLotNo), LOT nhập hàng (inboundLotId)',
  'LOT 번호(lotNo), 출하 번호(shipmentNo), W/O 번호(workOrderNo)': 'số LOT (lotNo), số phiếu xuất hàng (shipmentNo), số W/O (workOrderNo)',
};
