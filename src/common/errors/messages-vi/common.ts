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

  // 단말
  '단말 인증 범위 밖입니다.': 'Máy này không được phép dùng chức năng này.',
  '단말 토큰이 유효하지 않습니다 — 재발급이 필요합니다.': 'Token của máy này không hợp lệ. Cần cấp lại.',
  '이 기기에 지정된 창고의 자재만 위치를 옮길 수 있습니다.': 'Chỉ chuyển được vị trí của vật tư thuộc kho đã gán cho máy này.',
  '이 W/O 는 취소됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã bị hủy. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã đóng. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 완료됐습니다 — W/O 목록을 새로 고쳐 확인하세요.': 'W/O này đã hoàn thành. Hãy làm mới danh sách W/O để kiểm tra.',
  '이 W/O 는 배포 전입니다 — 관리웹에서 배포한 뒤 작업하세요.': 'W/O này chưa được phát hành. Hãy phát hành trên Web quản trị rồi mới làm việc.',
  '이 단말에는 이 W/O 공정의 {0} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 해당 공정의 「{1}」을 켜세요.':
    'Máy này không có quyền «{0}» ở công đoạn của W/O này. Hãy bật «{1}» của công đoạn đó ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
  '이 단말에는 {0} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 이 단말 공정의 「반납 가능」을 켜세요.':
    'Máy này không có quyền «{0}». Hãy bật «Trả lại vật tư» của công đoạn gán cho máy này ở Hệ thống › Quản lý thiết bị đầu cuối trên Web quản trị.',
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

  // 저장 충돌 · 같은 요청
  '다른 사용자가 먼저 저장했습니다. 다시 불러온 뒤 저장하세요.': 'Người dùng khác đã lưu trước. Hãy tải nội dung mới nhất rồi lưu lại.',
  '기간계 재동기화가 같은 자료를 갱신했습니다. 다시 불러온 뒤 저장하세요.': 'Hệ thống ngoài đã đồng bộ lại mục này. Hãy tải nội dung mới nhất rồi lưu lại.',
  '같은 자료를 처리 중입니다. 잠시 뒤 다시 확인하세요.': 'Công việc khác đang xử lý mục này. Lát nữa hãy kiểm tra lại.',
  '같은 요청이 처리 중입니다. 잠시 뒤 다시 확인하세요.': 'Yêu cầu này đang được xử lý. Lát nữa hãy kiểm tra lại.',

  // 입력 기본 검사 · 그 밖
  '참조하는 대상이 없습니다.': 'Không tìm thấy mục được tham chiếu.',
  '이미 있는 값입니다.': 'Giá trị này đã tồn tại.',
  '대상을 찾을 수 없습니다.': 'Không tìm thấy mục cần xử lý.',
  '공백만으로는 채울 수 없습니다.': 'Không được chỉ gồm khoảng trắng.',
  'YYYY-MM-DD 형식입니다.': 'Phải theo định dạng YYYY-MM-DD.',
  '{0} 에 없거나 사용 중지된 코드입니다.': 'Mã không có trong {0} hoặc đã ngừng dùng.',
  '요청을 처리하지 못했습니다.': 'Không xử lý được yêu cầu.',
};
