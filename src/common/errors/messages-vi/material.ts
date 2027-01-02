/**
 * 자재 흐름의 거절 문구 — 자재 투입 · 투입 취소 · 반납 입고 · 현장 반납/넘김(소모 조정) · 생산 창고 자동 보충.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 투입 đưa vào · 반납 trả · 반제품 bán thành phẩm · 소모 tiêu hao · 채움 Bổ sung ·
 * 투입 확인 Xác nhận nạp · 자재 투입 스캔 Quét nạp vật tư · 생산 창고 kho sản xuất · 자재 명세 BOM. 폐기는 취소와 같은 `hủy` 라 `hủy vật tư` 로 가른다.
 * 재공은 반제품과 같은 말 bán thành phẩm 으로 적고(`WIP` 로 두지 않는다), 이관은 chuyển vật tư 다.
 */
export const MATERIAL_VI: Readonly<Record<string, string>> = {
  // 자재 투입
  '아직 생산 창고로 옮기지 않은 자재입니다. 자재 창고에 이동 처리를 요청하세요.':
    'Vật tư này chưa được chuyển đến kho sản xuất. Hãy yêu cầu kho vật tư làm thủ tục chuyển kho.',
  '다른 출고로 피킹한 자재입니다. 다른 자재를 스캔하세요.': 'Vật tư này đã được lấy cho phiếu xuất khác. Hãy quét vật tư khác.',
  '피킹만 하고 출고하지 않은 자재입니다. PDA에서 출고를 완료한 뒤 다시 스캔하세요.':
    'Vật tư này mới được lấy hàng, chưa xuất kho. Hãy hoàn tất xuất kho trên PDA rồi quét lại.',
  '다른 W/O({0})로 출고된 자재입니다. 이 W/O로 출고된 자재를 스캔하거나, 같은 라인에서 이어 쓰려면 먼저 이관하세요.':
    'Vật tư này đã được xuất kho cho W/O khác ({0}). Hãy quét vật tư đã xuất cho W/O này, hoặc chuyển vật tư trước nếu muốn dùng tiếp trên cùng chuyền.',
  '이미 모두 투입된 자재입니다. 다시 등록하지 않아도 됩니다.': 'Vật tư này đã được đưa vào hết. Không cần đăng ký lại.',
  '이관할 때 일부가 이미 투입된 자재입니다. 남은 수량만 등록해 주세요.':
    'Một phần vật tư này đã được đưa vào khi chuyển vật tư. Hãy chỉ đăng ký số lượng còn lại.',
  '다른 작업지시에서 이미 쓴 자재입니다. 다른 자재를 스캔하세요.': 'Vật tư này đã được dùng ở lệnh sản xuất khác. Hãy quét vật tư khác.',
  '남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.': 'Vật tư này không còn số lượng. Hãy quét vật tư khác.',
  '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.': 'Trạng thái của vật tư này vừa thay đổi. Hãy quét lại.',
  '투입 스캔으로 자동으로 바꾼 이관은 취소할 수 없습니다.': 'Không thể hủy lượt chuyển vật tư được đổi tự động khi quét đưa vào.',
  '투입할 수 없는 자재입니다 — 이 작업지시로 출고된 자재 LOT 이 아닙니다.': 'Không thể đưa vật tư này vào. LOT vật tư này không được xuất cho lệnh sản xuất này.',
  '투입할 수 없는 LOT 입니다 — 재공에 남은 수량이 없습니다. 창고에 넣은 LOT 은 이 작업지시로 출고해야 투입할 수 있습니다.':
    'Không thể đưa LOT này vào. Không còn số lượng bán thành phẩm. LOT đã nhập kho thì phải xuất kho cho lệnh sản xuất này mới đưa vào được.',
  '재공에 남은 수량({0})보다 많이 투입할 수 없습니다.': 'Không thể đưa vào nhiều hơn số lượng bán thành phẩm còn lại ({0}).',
  '이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다': 'Công đoạn này không dùng «Quét nạp vật tư». Vật tư được nối theo vật tư đã xuất kho',
  '배포 전 W/O라 반제품은 자재 사용을 확정할 때 앞 공정에서 자동으로 잇습니다':
    'W/O này có từ trước bản cập nhật nên khi chốt vật tư đã dùng, bán thành phẩm được tự động nối từ công đoạn trước',
  '자재 명세를 풀 계획이 없습니다(문의 040).': 'Không có kế hoạch sản xuất để xác định BOM (mục 040).',
  'LOT 의 단위로 투입하세요.': 'Hãy đưa vào theo đơn vị của LOT.',
  '자재 명세에 없는 품목입니다.': 'Mặt hàng này không có trong BOM.',
  '없는 품목입니다.': 'Mặt hàng không tồn tại.',
  '없는 단위입니다.': 'Đơn vị không tồn tại.',
  '없는 LOT 입니다.': 'LOT không tồn tại.',
  '없는 투입입니다.': 'Lượt đưa vào không tồn tại.',
  '없는 자재 투입입니다.': 'Lượt đưa vật tư vào không tồn tại.',
  '품목이 다른 LOT 입니다.': 'LOT này thuộc mặt hàng khác.',
  '투입할 수 없는 상태의 LOT 입니다.': 'LOT đang ở trạng thái không đưa vào được.',
  '다른 MES W/O 의 것입니다.': 'Mục này thuộc MES W/O khác.',
  '다른 품목의 반제품입니다.': 'Bán thành phẩm này thuộc mặt hàng khác.',
  '이 W/O 의 앞 공정 반제품이 아닙니다.': 'Không phải bán thành phẩm của công đoạn trước thuộc W/O này.',
  '남은 수량을 넘습니다 (남은 {0})': 'Vượt số lượng còn lại (còn lại {0})',
  '투입 수량은 0 보다 커야 합니다.': 'Số lượng đưa vào phải lớn hơn 0.',
  // 재생재(사용자 결정 2026-12-16) — 재생재 nhựa tái chế(클라이언트 POP 재생재 등록 화면과 같은 말) · 필요량 lượng cần
  '재생재는 재고 단위로 투입합니다.': 'Nhựa tái chế phải đưa vào theo đơn vị tồn kho.',
  '재생재는 필요량의 {0}%({1})까지만 투입할 수 있습니다 — 투입한 재생재 {2}.':
    'Nhựa tái chế chỉ được đưa vào tối đa {0}% lượng cần ({1}). Đã đưa vào {2}.',
  '입력 수량과 입력 단위는 함께 옵니다.': 'Số lượng nhập và đơn vị nhập phải đi cùng nhau.',
  '입력 수량은 0 보다 작을 수 없습니다.': 'Số lượng nhập không được nhỏ hơn 0.',
  '투입 길은 SCAN·LIST 만 받습니다.': 'Cách đưa vào chỉ nhận SCAN hoặc LIST.',
  '빈 값을 보낼 수 없습니다.': 'Không được gửi giá trị trống.',

  // 투입 취소
  '투입 취소는 취소 기능으로 하세요.': 'Muốn hủy đưa vào, hãy dùng chức năng hủy.',
  '취소 기록은 취소할 수 없습니다.': 'Không thể hủy một ghi nhận hủy.',
  '이미 취소된 투입입니다.': 'Lượt đưa vào này đã bị hủy rồi.',
  '자재 사용이 확정된 W/O의 출고는 취소할 수 없습니다.': 'W/O đã chốt vật tư đã dùng nên không thể hủy xuất kho.',
  '투입을 스캔하지 않는 공정은 실적이 있으면 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.':
    'Công đoạn không dùng «Quét nạp vật tư» nên khi đã có kết quả thì không thể hủy xuất kho. Vật tư còn lại hãy xử lý bằng trả vật tư.',
  '투입 확인이나 채움이 있어 출고를 취소할 수 없습니다. 그 기록을 먼저 취소하세요.':
    'Có «Xác nhận nạp» hoặc «Bổ sung» nên không thể hủy xuất kho. Hãy hủy ghi nhận đó trước.',
  '반납·폐기·이관한 자재가 있어 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.':
    'Có vật tư đã trả, đã hủy hoặc đã chuyển nên không thể hủy xuất kho. Vật tư còn lại hãy xử lý bằng trả vật tư.',
  '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.':
    'Có vật tư đã đưa vào nên không thể hủy xuất kho. Hãy hủy đưa vào trước.',
  '작업이 진행 중일 때만 투입을 취소할 수 있습니다.': 'Chỉ hủy đưa vào được khi đang làm việc.',
  // PDA 자재 투입(사용자 결정 2026-12-26)
  '생산 창고를 작업 창고로 고른 기기에서만 자재 투입을 할 수 있습니다.': 'Chỉ đưa vật tư vào được trên máy đã chọn kho sản xuất làm kho làm việc.',
  '작업을 시작하지 않은 작업지시입니다. POP 에서 작업을 시작한 뒤 투입하세요.': 'Lệnh sản xuất này chưa bắt đầu làm việc. Hãy bắt đầu công việc trên POP rồi mới đưa vật tư vào.',
  '이 기기에 지정되지 않은 창고의 자재입니다. 그 창고가 지정된 기기나 POP 에서 투입하세요.':
    'Vật tư này thuộc kho chưa được gán cho máy này. Hãy đưa vào trên máy đã được gán kho đó hoặc trên POP.',
  '실적에 맞춰 서버가 뺀 투입은 취소할 수 없습니다.': 'Không thể hủy lượt đưa vào do máy chủ tự trừ theo kết quả.',
  '이 LOT 의 남은 수량을 되돌린 소모 조정이 있어 취소할 수 없습니다 — 그 조정을 먼저 취소하세요.':
    'Đã có điều chỉnh tiêu hao trả lại lượng còn lại của LOT này nên không thể hủy. Hãy hủy điều chỉnh đó trước.',
  '다른 W/O로 이관한 자재입니다. 이관을 먼저 취소하세요.': 'Vật tư này đã chuyển sang W/O khác. Hãy hủy lượt chuyển trước.',
  '취소 사유를 고르세요.': 'Hãy chọn lý do hủy.',
  '기타 사유의 내용을 입력하세요.': 'Hãy nhập nội dung cho lý do «Khác».',

  // 반납 입고
  'W/O 를 찾을 수 없습니다.': 'Không tìm thấy W/O.',
  'LOT 을 찾을 수 없습니다.': 'Không tìm thấy LOT.',
  '없는 자재 반출입니다.': 'Phiếu trả vật tư không tồn tại.',
  '반납할 수 있는 자재 LOT 이 아닙니다': 'Không phải LOT vật tư có thể trả',
  '반납할 양이 남지 않았습니다': 'Không còn lượng để trả',
  '출고된 양보다 많이 반납할 수 없습니다 (반납 가능 {0})': 'Không thể trả nhiều hơn lượng đã xuất kho (có thể trả {0})',
  '실적으로 쓴 양을 빼고 남은 양보다 많이 반납할 수 없습니다 (반납 가능 {0})':
    'Không thể trả nhiều hơn lượng còn lại sau khi trừ lượng đã dùng theo kết quả sản xuất (có thể trả {0})',
  '고른 W/O 는 이 LOT 을 지금 가진 W/O 가 아닙니다. 다시 찾아 고르세요': 'W/O đã chọn không phải W/O đang giữ LOT này. Hãy tìm và chọn lại',
  '생산창고 위치가 아닙니다. 반납은 생산창고 위치로만 받습니다': 'Không phải vị trí kho sản xuất. Chỉ nhận trả vật tư vào vị trí kho sản xuất',
  '찾을 수 없는 위치입니다': 'Không tìm thấy vị trí',
  '소수 {0}자리까지 적을 수 있습니다.': 'Nhập được tối đa {0} chữ số thập phân.',
  '한 번에 한 공장의 LOT 만 반납할 수 있습니다.': 'Mỗi lần chỉ trả được LOT của một nhà máy.',
  '시각 형식이 아닙니다.': 'Không đúng định dạng thời gian.',
  '같은 LOT 이 두 줄입니다.': 'Cùng một LOT xuất hiện ở hai dòng.',

  // 현장 반납 · 채움 · 투입 확인(소모 조정)
  '없는 소모 조정 기록입니다.': 'Ghi nhận điều chỉnh tiêu hao không tồn tại.',
  '이 LOT 의 재고 행이 아닙니다.': 'Không phải dòng tồn kho của LOT này.',
  '수량은 0 보다 커야 합니다.': 'Số lượng phải lớn hơn 0.',
  '사유를 입력하세요': 'Hãy nhập lý do',
  '자재 LOT 이 아닙니다': 'Không phải LOT vật tư',
  '채움은 자재 LOT 과 생산 LOT 만 받습니다': '«Bổ sung» chỉ nhận LOT vật tư và LOT sản xuất',
  '이 W/O 로 출고된 자재 LOT 이 아닙니다': 'Không phải LOT vật tư được xuất cho W/O này',
  '이 W/O 로 나간 양보다 많이 반납·폐기할 수 없습니다 (가능 {0})': 'Không thể trả hoặc hủy vật tư nhiều hơn lượng đã xuất cho W/O này (tối đa {0})',
  '이미 투입 스캔·투입 확인·채움된 LOT 입니다': 'LOT này đã được quét nạp, xác nhận nạp hoặc bổ sung rồi',
  '이 공정은 자재 투입 스캔을 쓰지 않아 투입 확인이 필요 없습니다': 'Công đoạn này không dùng «Quét nạp vật tư» nên không cần «Xác nhận nạp»',
  '현장 POP 은 현장 반납 · 이관 · 폐기 · 반제품 되돌림만 등록할 수 있습니다':
    'POP tại xưởng chỉ đăng ký được trả tại xưởng, chuyển vật tư, hủy vật tư và trả lại bán thành phẩm',
  '이 단말이 등록한 기록만 취소할 수 있습니다': 'Chỉ hủy được ghi nhận do máy này đăng ký',
  '폐기 사유 코드는 폐기에만 적습니다': 'Mã lý do hủy vật tư chỉ dùng khi hủy vật tư',
  '폐기 사유를 고르세요': 'Hãy chọn lý do hủy vật tư',
  '이미 취소된 기록입니다': 'Ghi nhận này đã bị hủy rồi',
  '이 품목은 모자라지 않습니다': 'Mặt hàng này không thiếu',
  '모자란 양보다 많이 채울 수 없습니다 (가능 {0})': 'Không thể bổ sung nhiều hơn lượng còn thiếu (tối đa {0})',
  '불량·보류·검사 대기 중인 LOT 으로는 채울 수 없습니다. 정상 LOT 을 고르세요.':
    'Không thể bổ sung bằng LOT bị lỗi, đang tạm giữ hoặc đang chờ kiểm tra. Hãy chọn LOT bình thường.',
  '실제 재고가 확인되지 않습니다. 그래도 등록하시겠습니까?': 'Chưa xác nhận được tồn kho thực tế. Vẫn đăng ký?',
  '생산 LOT 이 아닙니다 — 남은 생산 LOT 되돌림은 W/O 가 만든 생산 LOT 만 받습니다':
    'Không phải LOT sản xuất. Việc trả lại LOT sản xuất còn lại chỉ nhận LOT sản xuất do W/O tạo ra',
  '이 W/O 가 재공에서 바로 투입받거나 이관으로 받은 LOT 이 아닙니다': 'Không phải LOT bán thành phẩm mà W/O này nhận thẳng hoặc nhận chuyển',
  '남은 반제품보다 많이 되돌릴 수 없습니다 (가능 {0})': 'Không thể trả lại nhiều hơn lượng bán thành phẩm còn lại (tối đa {0})',
  '이 LOT 을 만든 W/O 에 생산품 입고 위치가 없습니다 — 도착지를 재공으로 골라 주세요': 'W/O tạo ra LOT này không có vị trí nhập kho thành phẩm. Hãy chọn nơi đến là tồn kho bán thành phẩm',
  '재공에 남은 수량({0})이 되돌린 양보다 적어 취소할 수 없습니다 — 재공을 떠난 재고를 재공으로 옮긴 뒤 취소해 주세요':
    'Số lượng bán thành phẩm còn lại ({0}) ít hơn lượng đã trả lại nên không thể hủy. Hãy chuyển phần đã rời tồn kho bán thành phẩm về lại rồi hủy',
  '도착 창고가 바뀌었습니다. 다시 시도해 주세요.': 'Kho đến đã thay đổi. Hãy thử lại.',
  '자재 사용 확정 권한(W-02-05-FINAL)이 없습니다.': 'Không có quyền chốt vật tư đã dùng (W-02-05-FINAL).',

  // W/O 자재 넘김
  '이관 받을 작업지시를 선택하세요': 'Hãy chọn lệnh sản xuất nhận vật tư',
  '받는 작업지시는 이관에만 적습니다': 'Lệnh sản xuất nhận chỉ nhập khi chuyển vật tư',
  '같은 작업지시로는 이관할 수 없습니다': 'Không thể chuyển sang chính lệnh sản xuất này',
  '그사이 이관 받은 자재가 바뀌었습니다. 다시 시도하세요.': 'Vật tư được chuyển sang vừa thay đổi. Hãy thử lại.',
  '그사이 받는 작업지시가 시작됐습니다. 다시 시도하세요.': 'Lệnh sản xuất nhận vật tư vừa được bắt đầu. Hãy thử lại.',
  '같은 라인의 작업지시로만 이관할 수 있습니다': 'Chỉ chuyển được sang lệnh sản xuất cùng dây chuyền',
  '배포된 작업지시로만 이관할 수 있습니다(배포 · 진행 · 중단)': 'Chỉ chuyển được sang lệnh sản xuất đã phát hành (đã phát hành, đang làm, tạm dừng)',
  '추적 시스템 연동 작업지시는 자재를 이관하거나 받을 수 없습니다': 'Lệnh sản xuất liên kết hệ thống truy xuất không thể chuyển hoặc nhận vật tư',
  '받는 작업지시의 자재 명세에 없는 품목입니다': 'Mặt hàng này không có trong BOM của lệnh sản xuất nhận',
  '받는 W/O의 자재 사용이 확정돼 이관할 수 없습니다': 'W/O nhận đã chốt vật tư đã dùng nên không thể chuyển',
  '이 LOT 은 이미 다른 작업지시로 이관했습니다. 취소한 뒤 다시 이관하세요': 'LOT này đã được chuyển sang lệnh sản xuất khác. Hãy hủy lượt chuyển đó rồi chuyển lại',
  '남은 양보다 많이 이관할 수 없습니다 (가능 {0})': 'Không thể chuyển nhiều hơn lượng còn lại (tối đa {0})',
  '불량·보류·검사 대기 중인 LOT 은 다른 W/O 로 이관할 수 없습니다. 반납하거나 폐기하세요.':
    'LOT bị lỗi, đang tạm giữ hoặc đang chờ kiểm tra thì không thể chuyển sang W/O khác. Hãy trả lại hoặc hủy vật tư.',
  '받은 작업지시가 이 LOT 을 이미 투입·반납·폐기·불량 등록했거나 다시 이관해 취소할 수 없습니다':
    'Lệnh sản xuất nhận đã đưa vào, trả, hủy, đăng ký lỗi vật tư hoặc chuyển tiếp LOT này nên không thể hủy lượt chuyển',
  // 생산 창고 자동 보충 켜고 끄기(W-02-12) — 자동 보충 bổ sung tự động · 실행 시각 giờ bổ sung tự động
  '오늘 자동 보충 시각({0})이 이미 지났습니다. 지금 한 번 실행하고 내일부터 켤지, 내일부터 켤지 고르세요.':
    'Đã qua giờ bổ sung tự động hôm nay ({0}). Hãy chọn chạy một lần ngay rồi bật từ ngày mai, hoặc bật từ ngày mai.',
  '켤 때는 시작(start)을 보내야 합니다.': 'Khi bật phải gửi cách bắt đầu (start).',
  '끌 때는 시작(start)을 보내지 않습니다.': 'Khi tắt thì không gửi cách bắt đầu (start).',

  // 퍼지(사용자 결정 2026-12-11) — 퍼지 xả nhựa
  '자재 사용이 확정된 W/O라 퍼지를 기록할 수 없습니다.': 'W/O đã chốt vật tư đã dùng nên không thể ghi xả nhựa.',
  '자재 사용이 확정된 W/O라 퍼지를 취소할 수 없습니다.': 'W/O đã chốt vật tư đã dùng nên không thể hủy xả nhựa.',
  '이 W/O 의 작업 세션이 아닙니다.': 'Không phải phiên làm việc của W/O này.',
  'LOT 단위로 적어야 합니다.': 'Hãy nhập theo đơn vị của LOT.',
  '이 W/O 에 남은 양보다 많이 퍼지할 수 없습니다 (가능 {0})': 'Không thể xả nhựa nhiều hơn lượng còn lại của W/O này (tối đa {0})',
  '이미 취소된 퍼지입니다.': 'Lượt xả nhựa này đã bị hủy rồi.',
  '없는 퍼지입니다.': 'Lượt xả nhựa không tồn tại.',
};
