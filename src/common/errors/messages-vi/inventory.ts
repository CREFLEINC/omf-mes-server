/**
 * 재고의 거절 문구 — 재고 잔액(위치 · 예약 · 피킹) · 재고조정 · 실사 · 재고 조회.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 실사 kiểm kê · 차이 chênh lệch · 조정 điều chỉnh · 장부 수량 số lượng sổ sách · 반영 áp dụng ·
 * 재고 차원(위치·품목·LOT·상태마다 한 행)은 dòng tồn kho · 호퍼 실측 đo lượng còn lại trong phễu.
 */
export const INVENTORY_VI: Readonly<Record<string, string>> = {
  // 재고 잔액
  '하위 위치가 있는 위치에는 재고를 둘 수 없습니다 — 맨 아래 위치를 고릅니다.': 'Không thể để hàng vào vị trí còn có vị trí cấp dưới. Hãy chọn vị trí cấp cuối.',
  '이 위치는 지정 품목만 받습니다.': 'Vị trí này chỉ nhận mặt hàng đã chỉ định.',
  '예약할 가용 재고가 모자랍니다.': 'Không đủ tồn kho khả dụng để đặt trước.',
  '피킹에 쓸 예약 수량이 모자랍니다.': 'Không đủ số lượng đã đặt trước để lấy hàng.',
  '피킹할 재고가 모자랍니다.': 'Không đủ tồn kho để lấy hàng.',
  '소진할 피킹분이 모자랍니다.': 'Không đủ số lượng đã lấy hàng để trừ.',
  '되돌릴 소진 수량이 모자랍니다.': 'Không đủ số lượng đã trừ để hoàn lại.',
  '이 위치에 그 LOT 의 재고가 없습니다.': 'LOT này không có tồn kho ở vị trí này.',
  '구역과 「구역 없음」을 함께 고를 수 없습니다.': 'Không thể chọn đồng thời khu vực và “Không có khu vực”.',

  // 실재고 부족 — thiếu hàng thực tế
  'PDA 에서만 기록할 수 있습니다.': 'Chỉ có thể ghi nhận trên PDA.',
  '이 창고의 피킹 지시가 아닙니다.': 'Không phải lệnh lấy hàng của kho này.',
  '이 위치에는 집을 수 있는 이 자재의 재고가 없습니다.': 'Ở vị trí này không có tồn kho vật tư này để lấy.',
  '그사이 재고 수량이 바뀌었습니다. 수량을 다시 확인하세요.': 'Số lượng tồn kho vừa thay đổi. Hãy kiểm tra lại số lượng.',
  '이 위치의 이 LOT 에는 취소할 실재고 부족 기록이 없습니다.': 'LOT này ở vị trí này không có ghi nhận thiếu hàng thực tế để hủy.',

  // 재고조정
  '없는 재고 조정입니다.': 'Phiếu điều chỉnh tồn kho không tồn tại.',
  '조정번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số phiếu điều chỉnh. Hãy thử lại.',
  '조정 라인이 1건 이상이어야 합니다.': 'Cần ít nhất 1 dòng điều chỉnh.',
  '증감 수량이 0일 수 없습니다.': 'Số lượng tăng giảm phải khác 0.',
  '단말은 호퍼 실측 한 건만 등록할 수 있습니다.': 'Trên máy này, mỗi lần chỉ đăng ký được một kết quả đo lượng còn lại trong phễu.',
  '이 메뉴에서 다루지 않는 품목입니다.': 'Menu này không xử lý mặt hàng này.',
  '한 전표의 라인이 두 공장에 걸칠 수 없습니다.': 'Các dòng của một phiếu phải thuộc cùng một nhà máy.',
  '사용 중지된 위치에는 재고를 늘릴 수 없습니다.': 'Không thể tăng tồn kho ở vị trí đã ngừng dùng.',
  '이 LOT 의 품목이 아닙니다.': 'Không phải mặt hàng của LOT này.',
  '이 위치의 재고 차원이 없어 조정할 수 없습니다.': 'Không có dòng tồn kho ở vị trí này nên không điều chỉnh được.',
  '재고 차원이 둘 이상이라 어느 것을 조정할지 정할 수 없습니다.': 'Có từ hai dòng tồn kho trở lên nên không xác định được dòng cần điều chỉnh.',
  '이 위치에 그 품목의 재고가 없어 어느 상태로 넣을지 정할 수 없습니다.':
    'Mặt hàng này không có tồn kho ở vị trí này nên không xác định được trạng thái khi thêm vào.',
  '예약·피킹·보류된 수량보다 적게 남길 수 없습니다.': 'Không thể để lại ít hơn số lượng đã đặt trước, đã lấy hàng và đang tạm giữ.',
  '이 품목은 음수 재고를 허용하지 않습니다.': 'Mặt hàng này không cho phép tồn kho âm.',
  '예약·피킹·보류된 수량이 있어 음수 재고로 갈 수 없습니다.': 'Có số lượng đã đặt trước, đã lấy hàng hoặc đang tạm giữ nên không thể để tồn kho âm.',

  // 실사 차이 조정 — 바깥 문장의 {2} 에 바로 아래 두 문장 중 하나가 들어간다
  '없는 실사입니다.': 'Đợt kiểm kê không tồn tại.',
  '없는 실사 라인입니다.': 'Dòng kiểm kê không tồn tại.',
  '이 조정이 가리키는 실사의 라인이 아닙니다.': 'Không phải dòng của đợt kiểm kê mà phiếu điều chỉnh này chọn.',
  '이미 조정 전표 {0}에 담긴 실사 차이입니다. ({1})': 'Chênh lệch kiểm kê này đã có trong phiếu điều chỉnh {0}. ({1})',
  '이미 조정 전표 {0}로 반영된 실사 차이입니다. 다시 센 뒤에 조정하세요. ({1})':
    'Chênh lệch kiểm kê này đã được áp dụng bằng phiếu điều chỉnh {0}. Hãy đếm lại rồi điều chỉnh. ({1})',
  '실사할 때의 장부가 {0} → {1}(으)로 바뀌어 반영하지 않았습니다. 다시 반영해 주세요. ({2})':
    'Tồn kho sổ sách tại thời điểm kiểm kê đã đổi từ {0} thành {1} nên chưa áp dụng. Hãy áp dụng lại. ({2})',
  '실사할 때의 장부가 {0} → {1}(으)로 바뀌어 {2} ({3})': 'Tồn kho sổ sách tại thời điểm kiểm kê đã đổi từ {0} thành {1}. {2} ({3})',
  '실사한 뒤 실물이 움직였는지 알 수 없는 기록이 있습니다. 이 위치를 다시 세어 저장하세요. ({0})':
    'Có ghi chép sau khi kiểm kê không xác định được hàng thực tế có di chuyển hay không. Hãy đếm lại vị trí này rồi lưu. ({0})',
  '실사할 때 이미 나가 있던 물건을 뒤늦게 출고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. ({0})':
    'Có thể hàng đã ra khỏi vị trí trước khi kiểm kê nhưng sau đó mới làm xuất kho. Hãy đếm lại vị trí này rồi lưu. ({0})',
  '실사할 때 이미 들어와 있던 물건을 뒤늦게 입고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. ({0})':
    'Có thể hàng đã có ở vị trí trước khi kiểm kê nhưng sau đó mới làm nhập kho. Hãy đếm lại vị trí này rồi lưu. ({0})',
  '피킹만 하고 출고 확정하지 않은 수량 {0}이 있습니다. 출고를 확정한 뒤 다시 시도하세요. ({1})':
    'Còn {0} đã lấy hàng nhưng chưa xác nhận xuất kho. Hãy xác nhận xuất kho rồi thử lại. ({1})',
  '결재받은 전표를 취소했습니다. {0}': 'Đã hủy phiếu đã được duyệt. {0}',
  '결재받은 수량과 맞지 않습니다. 새 전표로 다시 결재를 올리세요.': 'Không khớp với số lượng đã được duyệt. Hãy trình duyệt lại bằng phiếu mới.',
  '실사 수량 {0}과 같아져 조정할 차이가 없어졌습니다.': 'Tồn kho đã bằng số lượng kiểm kê {0} nên không còn chênh lệch để điều chỉnh.',
  '실사 차이를 {0}(으)로 다시 맞췄습니다. 조정 창을 다시 열어 확인한 뒤 반영하세요.':
    'Chênh lệch kiểm kê đã được tính lại thành {0}. Hãy mở lại cửa sổ điều chỉnh, kiểm tra rồi áp dụng.',
  '조정 전표 {0}의 상태가 바뀌어 실사 수량을 바꿀 수 없습니다. 다시 조회한 뒤 저장하세요.':
    'Trạng thái của phiếu điều chỉnh {0} đã thay đổi nên không đổi được số lượng kiểm kê. Hãy tra cứu lại rồi lưu.',

  // 실사
  '없는 재고 실사입니다.': 'Đợt kiểm kê không tồn tại.',
  '진행 중인 실사만 입력할 수 있습니다.': 'Chỉ nhập được cho đợt kiểm kê đang thực hiện.',
  '실사 창고에 속한 위치가 아닙니다.': 'Vị trí này không thuộc kho đang kiểm kê.',
  '요청 위치와 같아야 합니다.': 'Phải trùng với vị trí của yêu cầu.',
  '이 실사와 위치에 속한 라인이 아닙니다.': 'Không phải dòng của đợt kiểm kê và vị trí này.',
  '기존 라인의 위치·품목·LOT·단위는 바꿀 수 없습니다.': 'Không đổi được vị trí, mặt hàng, LOT và đơn vị của dòng đã có.',
  '같은 실사 차원이 중복됐습니다.': 'Có hai dòng kiểm kê trùng vị trí, mặt hàng, LOT và đơn vị.',
  '같은 실사 라인 ID가 중복됐습니다.': 'Cùng một dòng kiểm kê được gửi hai lần.',
  '음수 장부 라인은 질의 276 회신 전까지 추가할 수 없습니다.': 'Chưa thêm được dòng có số lượng sổ sách âm (mục 276).',
  '품목에 속한 LOT이 아닙니다.': 'LOT này không thuộc mặt hàng đó.',
  '수량은 0 이상, 소수 6자리·정수 14자리 이하여야 합니다.': 'Số lượng phải từ 0 trở lên, phần nguyên tối đa 14 chữ số và phần thập phân tối đa 6 chữ số.',
  '이 품목 단위({0})는 소수 {1}자리까지 입력할 수 있습니다.': 'Đơn vị của mặt hàng này ({0}) nhập được tối đa {1} chữ số thập phân.',
  '장부와 실물 수량이 다르면 차이 사유가 필요합니다.': 'Số lượng sổ sách và số lượng thực tế khác nhau thì cần lý do chênh lệch.',
  '차이가 없으면 차이 사유를 보내지 않습니다.': 'Không có chênh lệch thì không gửi lý do chênh lệch.',
  '차이 조정이 등록된 줄은 실사 수량을 바꿀 수 없습니다. 수량이 틀렸으면 재고조정에서 바로잡으세요. ({0})':
    'Dòng đã đăng ký điều chỉnh chênh lệch thì không đổi được số lượng kiểm kê. Nếu số lượng sai, hãy sửa ở «Điều chỉnh tồn kho». ({0})',
  '차이 조정이 등록된 줄은 차이 사유를 바꿀 수 없습니다. 사유는 재고조정에서 바로잡으세요. ({0})':
    'Dòng đã đăng ký điều chỉnh chênh lệch thì không đổi được lý do chênh lệch. Hãy sửa lý do ở «Điều chỉnh tồn kho». ({0})',

  // 재고 조회
  '공장·창고·품목·LOT·입하 LOT 중 적어도 하나로 좁혀야 합니다.': 'Hãy lọc theo ít nhất một trong các mục: nhà máy, kho, mặt hàng, LOT, LOT nhập hàng.',
  '이 창고의 입출고 내역을 찾을 수 없습니다. 목록을 다시 조회하세요.': 'Không tìm thấy lịch sử nhập xuất của kho này. Hãy tải lại danh sách.',
  '기간은 시작일부터 최대 31일까지 고를 수 있습니다.': 'Chỉ chọn được khoảng thời gian tối đa 31 ngày kể từ ngày bắt đầu.',
  '기간 조건은 공장이나 창고를 함께 보내야 합니다.': 'Khi lọc theo khoảng thời gian, hãy chọn cả nhà máy hoặc kho.',
};
