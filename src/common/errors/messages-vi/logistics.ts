/**
 * 창고 현장(PDA)의 거절 문구 — 입하 · 입고 · 적치 · 위치/재고 이동 · 피킹 · 출고 · 생산창고 입고.
 * 낱말은 화면 용어집을 따른다(`common.ts` 머리말) — 입하 마감 chốt nhập hàng · 최종 마감 chốt cuối · 적치 cất hàng · 적치 대기 자리 khu chờ cất ·
 * 맨 아래 위치 vị trí cấp cuối · 피킹/집기 lấy hàng · 생산 창고 W/O 출고 「지시서」 phiếu · 반출 xuất đi · 도착 đến nơi · 선별 phân loại.
 */
export const LOGISTICS_VI: Readonly<Record<string, string>> = {
  // 까닭 문장 뒤에 LOT 번호를 붙이는 틀
  '{0} (LOT {1})': '{0} (LOT {1})',
  '{0} ({1})': '{0} ({1})',

  // 입하 LOT — 받기 · 해제 · 마감 · 마감 취소
  '없는 입하 LOT 입니다.': 'LOT nhập hàng không tồn tại.',
  '같은 입하 LOT 을 두 번 실었습니다.': 'Một LOT nhập hàng bị gửi hai lần.',
  '같은 LOT 을 한 요청에 두 번 실었습니다.': 'Cùng một LOT được gửi hai lần trong một yêu cầu.',
  '같은 LOT 을 두 번 실었습니다.': 'Cùng một LOT được gửi hai lần.',
  '사전부착 LOT 번호 형식이 올바르지 않습니다.': 'Số LOT dán sẵn không đúng định dạng.',
  '사전부착 LOT 번호의 제품코드가 MES 에 없습니다.': 'Mã hàng trong số LOT dán sẵn không có trong MES.',
  '사전부착 LOT 번호의 공급사코드가 MES 에 없습니다.': 'Mã nhà cung cấp trong số LOT dán sẵn không có trong MES.',
  '사전부착 LOT 번호의 수량이 0 입니다.': 'Số lượng trong số LOT dán sẵn là 0.',
  '이미 입하된 LOT 입니다.': 'LOT này đã nhập hàng rồi.',
  '폐기된 LOT 입니다.': 'LOT này đã hủy.',
  '자재 관리 LOT 이 아닙니다.': 'Không phải LOT quản lý vật tư.',
  '이 LOT 의 P/O 는 이미 다 입하됐습니다.': 'P/O của LOT này đã nhập đủ.',
  '공장이 다른 LOT 이 섞여 있습니다.': 'Các LOT không cùng một nhà máy.',
  '공장을 정할 수 없습니다 — plantId 를 보내세요.': 'Không xác định được nhà máy. Hãy gửi plantId.',
  '같은 공급사·품목의 입하 LOT 을 여는 중입니다. 다시 스캔하세요.': 'Đang mở LOT nhập hàng cho cùng nhà cung cấp và mặt hàng. Hãy quét lại.',
  '자재 관리 LOT 을 고르세요.': 'Hãy chọn LOT quản lý vật tư.',
  '이 입하 LOT 의 자재 관리 LOT 이 아닌 것이 섞여 있습니다.': 'Có LOT quản lý vật tư không thuộc LOT nhập hàng này.',
  '입하 중인 입하 LOT 만 {0} 수 있습니다.': 'Chỉ {0} được khi LOT nhập hàng ở trạng thái «Đang nhập hàng».',
  '공급사 LOT 번호를 바꿀': 'đổi số LOT nhà cung cấp',
  '해제할': 'gỡ LOT',
  '입하 중인 입하 LOT 만 마감할 수 있습니다.': 'Chỉ chốt được LOT nhập hàng ở trạng thái «Đang nhập hàng».',
  '자재 관리 LOT 이 없는 입하 LOT 은 마감할 수 없습니다.': 'LOT nhập hàng chưa có LOT quản lý vật tư nào thì không chốt được.',
  '마감된 입하 LOT 만 마감을 취소할 수 있습니다.': 'Chỉ hủy chốt được LOT nhập hàng đã chốt.',
  'IQC 결과가 기록돼 마감을 취소할 수 없습니다.': 'Đã có kết quả IQC nên không thể hủy chốt.',
  '입고된 자재 관리 LOT 이 있어 마감을 취소할 수 없습니다.': 'Có LOT quản lý vật tư đã nhập kho nên không thể hủy chốt.',
  '이전 데이터 입하 LOT 은 마감을 취소할 수 없습니다.': 'LOT nhập hàng của dữ liệu cũ thì không thể hủy chốt.',
  '같은 공급사·품목에 입하 중인 입하 LOT 이 있습니다 — 먼저 마감하세요': 'Đang có LOT nhập hàng chưa chốt của cùng nhà cung cấp và mặt hàng. Hãy chốt LOT đó trước',
  '최종 마감된 입하 LOT 입니다.': 'LOT nhập hàng này đã chốt cuối.',
  'P/O 없음 수량이 {0} 으로 바뀌었습니다. 수량을 다시 보고 확인하세요.': 'Số lượng không có P/O đã đổi thành {0}. Hãy xem lại số lượng rồi xác nhận.',
  '최종 마감된 입하 LOT 입니다 — 바꿀 수 없습니다.': 'LOT nhập hàng này đã chốt cuối nên không thay đổi được.',

  // 입고
  '없는 입고 전표입니다.': 'Phiếu nhập kho không tồn tại.',
  '입고번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số phiếu nhập kho. Hãy thử lại.',
  '입고 라인이 1건 이상이어야 합니다.': 'Cần ít nhất 1 dòng nhập kho.',
  '원천 문서 유형과 식별자는 짝입니다.': 'Loại chứng từ gốc và mã định danh phải đi cùng nhau.',
  '이 공장의 창고가 아닙니다.': 'Kho này không thuộc nhà máy này.',
  '이 창고의 쓸 수 있는 위치가 아닙니다.': 'Không phải vị trí dùng được của kho này.',
  '제품 입고가 아니면 필수입니다.': 'Bắt buộc nhập nếu không phải nhập kho thành phẩm.',
  '폐기된 LOT 은 입고할 수 없습니다.': 'LOT đã hủy thì không nhập kho được.',
  '불량 LOT 은 불량창고로만 입고할 수 있습니다.': 'LOT lỗi chỉ nhập được vào kho hàng lỗi.',
  'IQC 수입검사 합격 전인 LOT 은 입고할 수 없습니다.': 'LOT chưa đạt kiểm tra đầu vào (IQC) thì không nhập kho được.',
  '이 LOT 은 {0} 까지 입고할 수 있습니다(선별로 떼어 낸 불량분·이미 입고한 수량 제외).':
    'LOT này nhập kho được tối đa {0} (đã trừ phần lỗi tách ra khi phân loại và số đã nhập kho).',
  '입하 마감 전인 입하 LOT({0})의 자재 관리 LOT 은 입고할 수 없습니다 — 먼저 입하 마감하세요.':
    'LOT nhập hàng {0} chưa chốt nên không nhập kho được LOT quản lý vật tư của nó. Hãy chốt nhập hàng trước.',
  '구매 입하 자재는 PDA 적치로 입고합니다.': 'Vật tư mua vào được nhập kho bằng «Cất hàng» trên PDA.',
  '재공창고에는 입고할 수 없습니다 — 재공 재고는 생산 실적이 잡습니다.':
    'Không thể nhập kho vào kho bán thành phẩm. Tồn kho bán thành phẩm được ghi theo kết quả sản xuất.',
  '이 LOT 은 재공에 {0} 남아 있습니다 — 그보다 많이 입고할 수 없습니다.': 'LOT này còn {0} bán thành phẩm. Không thể nhập kho nhiều hơn số đó.',
  '이 LOT 의 재공 재고가 품질 상태별로 나뉘어 있습니다 — {0} 이하로 나눠 입고해 주세요.':
    'Tồn kho bán thành phẩm của LOT này đang chia theo trạng thái chất lượng. Hãy chia ra nhập kho, mỗi lần tối đa {0}.',
  '재생재 등록번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số đăng ký vật tư tái chế. Hãy thử lại.',

  // 적치
  '지정 위치입니다.': 'Đây là vị trí chỉ định.',
  '지정된 위치가 아닙니다. 정말 적치합니까?': 'Đây không phải vị trí chỉ định. Vẫn cất hàng vào đây?',
  '찾을 수 없는 위치입니다.': 'Không tìm thấy vị trí.',
  '찾을 수 없는 위치입니다(사용하지 않는 위치).': 'Không tìm thấy vị trí (vị trí đã ngừng dùng).',
  '다른 공장 위치입니다.': 'Vị trí này thuộc nhà máy khác.',
  '적치 대기 자리에는 둘 수 없습니다.': 'Không thể cất vào khu chờ cất.',
  '구역·랙이 아니라 맨 아래 위치를 스캔하세요.': 'Hãy quét vị trí cấp cuối, không phải khu vực hay giá.',
  '불량 LOT 은 불량창고에만 둘 수 있습니다.': 'LOT lỗi chỉ được để ở kho hàng lỗi.',
  '불량 LOT 은 불량창고·재작업창고로만 옮길 수 있습니다. ({0})': 'LOT lỗi chỉ chuyển được vào kho hàng lỗi hoặc kho sửa lại. ({0})',
  '정상 LOT 은 불량창고에 둘 수 없습니다.': 'LOT bình thường không được để ở kho hàng lỗi.',
  '이 기기에 지정되지 않은 창고의 위치입니다.': 'Vị trí này thuộc kho chưa được gán cho máy này.',
  '입하 마감 전인 LOT 입니다.': 'LOT này chưa chốt nhập hàng.',
  'IQC 판정 전(검사 대기·보류)인 LOT 입니다.': 'LOT này chưa có đánh giá IQC (chờ kiểm tra hoặc tạm giữ).',
  '이미 적치된 LOT 입니다.': 'LOT này đã được cất rồi.',
  '적치 지시가 있는 LOT 입니다 — 적치 지시로 완료합니다.': 'LOT này có lệnh cất hàng. Hãy hoàn tất bằng lệnh đó.',
  '처분된 LOT 입니다.': 'LOT này đã có quyết định xử lý.',
  '다른 공장 LOT 입니다.': 'LOT này thuộc nhà máy khác.',
  '구매 입하 LOT 이 아닙니다.': 'Không phải LOT nhập hàng mua vào.',
  '취소된 입하의 LOT 입니다.': 'LOT này thuộc phiếu nhập hàng đã hủy.',
  '없는 적치 지시입니다.': 'Lệnh cất hàng không tồn tại.',
  '취소된 입고의 적치 지시입니다.': 'Lệnh cất hàng này thuộc phiếu nhập kho đã hủy.',
  '보유 수량보다 많이 옮길 수 없습니다.': 'Không thể chuyển nhiều hơn số lượng hiện có.',
  '이 창고의 사용 가능한 위치가 아닙니다.': 'Không phải vị trí dùng được của kho này.',
  '사유 코드와 비고 중 하나는 있어야 합니다.': 'Cần nhập mã lý do hoặc ghi chú.',
  '공장 오늘({0})부터 {1}일 전까지만 볼 수 있습니다.': 'Chỉ xem được từ {1} ngày trước đến hôm nay theo giờ nhà máy ({0}).',

  // 위치 이동 · 재고 이동
  '이동 번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số phiếu chuyển. Hãy thử lại.',
  '이동번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số phiếu chuyển kho. Hãy thử lại.',
  '아직 도착하지 않은 이동 중인 재고입니다. 먼저 도착 처리하세요.': 'Hàng đang trên đường chuyển, chưa đến nơi. Hãy xác nhận đến nơi trước.',
  '이 위치의 LOT 재고가 상태별로 나뉘어 있어 어느 것을 옮길지 정할 수 없습니다.':
    'Tồn kho của LOT ở vị trí này đang chia theo trạng thái nên không xác định được phần cần chuyển.',
  '옮길 수 있는 수량(예약·피킹·보류를 뺀 수량)보다 많습니다.': 'Nhiều hơn số lượng chuyển được (đã trừ phần đặt trước, đã lấy hàng và tạm giữ).',
  '출발과 도착 위치가 같습니다.': 'Vị trí đi và vị trí đến giống nhau.',
  '출발 위치와 도착 위치가 같을 수 없습니다.': 'Vị trí đi và vị trí đến phải khác nhau.',
  '출발 창고와 도착 창고가 같을 수 없습니다.': 'Kho đi và kho đến phải khác nhau.',
  '없는 재고 이동입니다.': 'Phiếu chuyển kho không tồn tại.',
  '이 LOT 은 재고가 두 가지 상태로 나뉘어 있어 일부만 옮길 수 없습니다. 옮길 수 있는 수량 전부를 한 줄로 옮기세요.':
    'Tồn kho của LOT này đang chia thành hai trạng thái nên không chuyển được một phần. Hãy chuyển toàn bộ số lượng chuyển được trong một dòng.',
  '이 LOT 은 재고가 두 가지 상태로 나뉘어 있어 일부만 낼 수 없습니다. 낼 수 있는 수량 전부를 한 줄로 내세요.':
    'Tồn kho của LOT này đang chia thành hai trạng thái nên không xuất được một phần. Hãy xuất toàn bộ số lượng xuất được trong một dòng.',
  '이동 라인이 1건 이상이어야 합니다.': 'Cần ít nhất 1 dòng chuyển kho.',
  '도착 라인이 1건 이상이어야 합니다.': 'Cần ít nhất 1 dòng đến nơi.',
  '이미 도착 확정한 이동입니다.': 'Phiếu chuyển kho này đã được xác nhận đến nơi rồi.',

  // 공장간 재고 이동(사용자 결정 2026-12-24) — LOT 을 통째로 보내고 통째로 받는다
  '불량창고·재공창고의 재고는 다른 공장으로 보낼 수 없습니다.': 'Không chuyển được tồn kho của kho hàng lỗi hoặc kho bán thành phẩm sang nhà máy khác.',
  '다른 공장의 불량창고·재공창고로는 보낼 수 없습니다.': 'Không chuyển được vào kho hàng lỗi hoặc kho bán thành phẩm của nhà máy khác.',
  '같은 LOT 을 두 줄에 실었습니다. 다른 공장으로는 LOT 을 통째로 한 줄에 보냅니다.':
    'Cùng một LOT đang nằm ở hai dòng. Khi chuyển sang nhà máy khác, hãy chuyển nguyên LOT trên một dòng.',
  '보류된 LOT 은 다른 공장으로 보낼 수 없습니다.': 'LOT đang tạm giữ thì không chuyển sang nhà máy khác được.',
  '정상 LOT 만 다른 공장으로 보낼 수 있습니다.': 'Chỉ chuyển được LOT bình thường sang nhà máy khác.',
  '입고 마감이 끝나지 않은 자재는 다른 공장으로 보낼 수 없습니다. 먼저 입고 마감하세요.':
    'Vật tư chưa chốt nhập kho thì không chuyển sang nhà máy khác được. Hãy chốt nhập kho trước.',
  '받는 공장에 같은 번호의 LOT 이 있습니다.': 'Nhà máy nhận đã có LOT cùng số.',
  '받는 공장에 같은 번호의 LOT 이 있습니다. ({0})': 'Nhà máy nhận đã có LOT cùng số. ({0})',
  '다른 공장으로는 LOT 을 통째로 보냅니다. 일부만 보내려면 먼저 LOT 을 나누세요.':
    'Khi chuyển sang nhà máy khác phải chuyển nguyên LOT. Nếu chỉ chuyển một phần, hãy tách LOT trước.',
  '집었거나 묶여 있는 재고는 다른 공장으로 보낼 수 없습니다.': 'Tồn kho đã lấy hàng hoặc đang bị giữ thì không chuyển sang nhà máy khác được.',
  '다른 공장에서 온 LOT 은 전부 받거나 받지 않습니다.': 'LOT chuyển từ nhà máy khác chỉ được nhận toàn bộ hoặc không nhận.',
  '지금 작업 창고의 자재만 다른 공장으로 보낼 수 있습니다.': 'Chỉ chuyển được vật tư thuộc kho làm việc hiện tại sang nhà máy khác.',
  '불량으로 입고한 재고는 불량창고 · 재작업창고로만 옮길 수 있습니다. 다시 쓰려면 재고 재등록으로 처리하세요. ({0})':
    'Tồn kho đã nhập kho là hàng lỗi chỉ chuyển được vào kho hàng lỗi hoặc kho sửa lại. Nếu muốn dùng lại, hãy đăng ký lại tồn kho. ({0})',

  // 수입검사 불합격 뒤 처리(사용자 결정 2026-12-25) — 공급사 반품 · 재작업 재등록
  '반품 처분이 아닌 판정으로는 공급사 반품 출고를 할 수 없습니다.': 'Quyết định xử lý này không phải trả hàng nên không xuất trả nhà cung cấp được.',
  '공장간 이동으로 받은 자재는 보낸 공장으로 반송합니다.': 'Vật tư nhận qua chuyển kho giữa các nhà máy thì trả về nhà máy đã gửi.',
  '반송이 아닌 이동에는 반품 처분을 싣지 않습니다.': 'Phiếu chuyển kho không phải trả về thì không gắn quyết định trả hàng.',
  '반송할 반품 처분을 고르세요.': 'Hãy chọn quyết định trả hàng cần trả về.',
  '공장간 이동 도착 검사의 반품 처분이 아닙니다.': 'Đây không phải quyết định trả hàng của kiểm tra hàng chuyển từ nhà máy khác đến.',
  '반송은 보낸 공장의 불량창고로만 보냅니다.': 'Hàng trả về chỉ gửi đến kho hàng lỗi của nhà máy đã gửi.',
  '이미 반송한 LOT 입니다.': 'LOT này đã được trả về rồi.',
  '반품 처분은 공급사 반품 출고로만 내보냅니다.': 'Quyết định trả hàng chỉ được xuất bằng phiếu xuất trả nhà cung cấp.',
  '이 반품 처분의 LOT 이 아닙니다.': 'LOT này không thuộc quyết định trả hàng này.',
  '반품 처분 수량을 넘습니다(처분 {0} · 이미 낸 양 {1}).': 'Vượt số lượng của quyết định trả hàng (quyết định {0}, đã xuất {1}).',
  '판정 대기 중인 부적합의 LOT 입니다. 먼저 부적합에서 반품 처분을 하세요.':
    'LOT này thuộc mục không phù hợp đang chờ quyết định. Hãy ra quyết định trả hàng ở mục không phù hợp trước.',
  '반품 처분이 있는 LOT 입니다. 그 처분으로 반품 출고하세요.': 'LOT này đã có quyết định trả hàng. Hãy xuất trả theo quyết định đó.',
  '재작업한 LOT 은 재검사에 합격한 뒤에 재등록할 수 있습니다.': 'LOT đã sửa lại chỉ đăng ký lại được sau khi kiểm tra lại đạt.',
  '정상 처분 · 적용된 특채 · 재검 합격한 재작업이 아닌 결정은 재등록할 수 없습니다.':
    'Chỉ đăng ký lại được với quyết định bình thường, đặc cách đã áp dụng hoặc sửa lại đã kiểm tra lại đạt.',
  '이 이동 전표의 라인이 아닙니다.': 'Không phải dòng của phiếu chuyển kho này.',
  '같은 라인을 두 번 실었습니다.': 'Cùng một dòng được gửi hai lần.',
  '반출한 수량 이하만 받을 수 있습니다.': 'Không thể nhận nhiều hơn số lượng đã xuất đi.',
  '운송중 수량보다 많이 받을 수 없습니다.': 'Không thể nhận nhiều hơn số lượng đang vận chuyển.',

  // 피킹
  '없는 피킹 지시입니다.': 'Lệnh lấy hàng không tồn tại.',
  '완료되거나 취소된 피킹 지시는 변경할 수 없습니다.': 'Lệnh lấy hàng đã hoàn tất hoặc đã hủy thì không thay đổi được.',
  '피킹 품목과 같은 품목의 LOT을 스캔하세요.': 'Hãy quét LOT cùng mặt hàng với dòng đang lấy.',
  '다른 LOT은 추가 피킹 수량이 있을 때만 집을 수 있습니다.': 'Chỉ lấy được LOT khác khi có số lượng lấy thêm.',
  '예약된 LOT은 변경할 수 없습니다.': 'LOT đã đặt trước thì không đổi được.',
  '출고에 연결된 미피킹 라인은 LOT을 변경할 수 없습니다.': 'Dòng chưa lấy hàng nhưng đã gắn với phiếu xuất kho thì không đổi được LOT.',
  '피킹 단위가 다른 LOT입니다.': 'Đơn vị của LOT này khác với đơn vị lấy hàng.',
  '이 창고에 스캔한 LOT의 재고가 없습니다.': 'LOT vừa quét không có tồn kho ở kho này.',
  '아직 이동 중인 LOT 입니다. 받은 뒤에 집으세요.': 'LOT này vẫn đang được vận chuyển. Hãy lấy hàng sau khi đã nhận.',
  'LOT의 재고 위치가 여러 곳이라 위치를 정할 수 없습니다.': 'LOT này nằm ở nhiều vị trí nên không xác định được vị trí lấy hàng.',
  '보류 중인 LOT 은 피킹할 수 없습니다.': 'LOT đang tạm giữ thì không lấy được.',
  '피킹이 막힌 LOT 입니다.': 'LOT này đang bị chặn lấy hàng.',
  '0 보다 커야 합니다.': 'Phải lớn hơn 0.',
  '계획 수량 이하여야 합니다.': 'Không được vượt số lượng kế hoạch.',
  '이미 출고된 라인은 다시 피킹할 수 없습니다.': 'Dòng đã xuất kho thì không lấy hàng lại được.',

  // 품목 단위 피킹(M-01-08 · 사용자 결정 2026-12-26)
  '품목 단위 피킹 지시는 자재 LOT 을 스캔해서 집으세요.': 'Với lệnh lấy hàng theo mặt hàng, hãy quét LOT vật tư để lấy.',
  'LOT 스캔으로 집는 품목 단위 피킹 지시가 아닙니다.': 'Đây không phải lệnh lấy hàng theo mặt hàng bằng cách quét LOT.',
  '이 피킹 지시에 필요한 자재가 아닙니다.': 'Vật tư này không cần cho lệnh lấy hàng này.',
  '이 창고의 LOT 이 아닙니다.': 'LOT này không thuộc kho này.',
  '남은 수량({0})보다 많이 집을 수 없습니다.': 'Không thể lấy nhiều hơn số lượng còn lại ({0}).',
  '이 LOT 은 여러 위치에 있습니다. 집는 위치를 고르세요.': 'LOT này nằm ở nhiều vị trí. Hãy chọn vị trí lấy hàng.',
  '이 위치에는 집을 수 있는 이 LOT 의 재고가 없습니다.': 'Vị trí này không có tồn kho lấy được của LOT này.',

  // 생산 창고 W/O 출고 지시서(M-01-16) — 단추 이름은 화면의 것이다
  '생산 창고 W/O 출고 지시서는 LOT 스캔으로 집으세요.': 'Với phiếu xuất kho W/O của kho sản xuất, hãy lấy hàng bằng cách quét LOT.',
  '생산 창고 W/O 출고 지시서는 출고 완료로 출고하세요.': 'Với phiếu xuất kho W/O của kho sản xuất, hãy xuất bằng [Hoàn tất xuất kho].',
  '생산 창고 W/O 출고 지시서가 아닙니다.': 'Không phải phiếu xuất kho W/O của kho sản xuất.',
  '완료되거나 취소된 지시서입니다.': 'Phiếu đã hoàn tất hoặc đã hủy.',
  '이미 출고 완료된 지시서입니다.': 'Phiếu này đã hoàn tất xuất kho.',
  '이 지시서에 필요한 자재가 아닙니다.': 'Vật tư này không cần cho phiếu này.',
  '이 자재는 더 집을 양이 없습니다.': 'Vật tư này không còn lượng cần lấy.',
  '이 생산 창고의 LOT 이 아닙니다.': 'LOT này không thuộc kho sản xuất này.',
  '다른 지시서에서 집은 LOT 입니다({0}).': 'LOT này đã được lấy ở phiếu khác ({0}).',
  '이 지시서에서 집은 LOT 이 아닙니다.': 'LOT này chưa được lấy trong phiếu này.',
  '재생재는 필요량의 {0}%({1})까지만 집을 수 있습니다 — 집은 재생재 {2}, 이 LOT {3}.':
    'Nhựa tái chế chỉ được lấy tối đa {0}% lượng cần ({1}). Đã lấy {2}, LOT này {3}.',
  '피킹할 수 없는 LOT 입니다({0}).': 'LOT này không lấy được ({0}).',
  '보류': 'tạm giữ',
  '대기': 'đang chờ',
  '불량': 'lỗi',
  '폐기': 'đã hủy',
  '재고 없음': 'hết tồn kho',
  '실재고 부족': 'thiếu hàng thực tế',
  '검사 대기': 'chờ kiểm tra',
  '출고 목록이 바뀌었습니다. 바뀐 목록을 확인하세요.': 'Danh sách xuất kho đã thay đổi. Hãy kiểm tra danh sách mới.',
  '보류된 LOT 이 있습니다 — 집기 취소 뒤 다른 LOT 을 집으세요.': 'Có LOT đang tạm giữ. Hãy hủy lấy rồi lấy LOT khác.',
  '피킹을 시작한 지시서는 모든 자재를 피킹해야 출고할 수 있습니다.': 'Phiếu đã bắt đầu lấy hàng thì phải lấy đủ tất cả vật tư mới xuất kho được.',
  '피킹 작업 기록이 없습니다. 실제 출고되는 자재를 확인한 뒤 확인 완료를 누르세요.':
    'Không có dữ liệu lấy hàng. Hãy kiểm tra vật tư thực tế được xuất kho rồi bấm [Đã kiểm tra].',
  '출고할 LOT 이 없습니다 — 이 창고에 쓸 수 있는 재고가 없습니다.': 'Không có LOT để xuất kho. Kho này không có tồn kho dùng được.',

  // 출고 · 출고 요청
  '없는 출고 요청입니다.': 'Yêu cầu xuất kho không tồn tại.',
  '출고번호를 매기지 못했습니다. 다시 시도해 주세요.': 'Không cấp được số phiếu xuất kho. Hãy thử lại.',
  '출고 라인이 1건 이상이어야 합니다.': 'Cần ít nhất 1 dòng xuất kho.',
  '피킹한 자재 출고만 묶음으로 보낼 수 있습니다.': 'Chỉ phiếu xuất vật tư đã lấy hàng mới gửi gộp được.',
  '도착지 유형과 대상은 짝입니다.': 'Loại nơi đến và nơi đến phải đi cùng nhau.',
  '없거나 사용 중지된 도착지입니다.': 'Nơi đến không tồn tại hoặc đã ngừng dùng.',
  '없는 창고입니다.': 'Kho không tồn tại.',
  '없는 원천 문서입니다.': 'Chứng từ gốc không tồn tại.',
  '이 창고의 위치가 아닙니다.': 'Vị trí này không thuộc kho này.',
  '없는 피킹 라인입니다.': 'Dòng lấy hàng không tồn tại.',
  '출고 지시의 피킹 라인이 아닙니다.': 'Không phải dòng lấy hàng của lệnh xuất kho này.',
  '이미 출고한 수량을 제외한 피킹 잔량을 넘습니다. 출고 요청을 다시 확인해 주세요.':
    'Vượt số lượng đã lấy còn lại sau khi trừ số đã xuất kho. Hãy kiểm tra lại yêu cầu xuất kho.',
  '요청 라인 {0} 의 누적 출고가 요청 수량을 넘습니다.': 'Tổng số đã xuất kho của dòng yêu cầu {0} vượt số lượng yêu cầu.',
  '보류된 LOT 은 생산 투입 출고할 수 없습니다.': 'LOT đang tạm giữ thì không xuất kho cho sản xuất được.',
  '정상이 아닌 LOT 은 생산 투입 출고할 수 없습니다(현재 상태: {0}).':
    'LOT không ở trạng thái bình thường thì không xuất kho cho sản xuất được (trạng thái hiện tại: {0}).',
  '{0}씩 나누면 이 출고의 LOT 이 {1}개를 넘습니다. 품목의 대차 적재 수량·소포장을 확인하거나 나눠서 출고하세요.':
    'Nếu chia mỗi LOT {0} thì lần xuất kho này có hơn {1} LOT. Hãy kiểm tra số lượng xếp lên xe đẩy và gói nhỏ của mặt hàng, hoặc chia ra nhiều lần xuất kho.',
  // 피킹 때 나눈 LOT 출고(사용자 결정 2026-12-21 · 2026-12-30)
  '이 출고 목록에 없는 LOT 입니다. 라벨을 다시 확인하세요.':
    'LOT này không có trong danh sách xuất kho này. Hãy kiểm tra lại nhãn.',
  '피킹할 때 나눈 LOT 은 통째로만 출고할 수 있습니다. 출고 수량을 LOT 수량({0})과 같게 하세요.':
    'LOT đã chia khi lấy hàng chỉ xuất kho được nguyên LOT. Hãy để số lượng xuất bằng số lượng của LOT ({0}).',
  '이 자재는 피킹할 때 새 번호로 나눠 두었습니다. 새로 붙인 라벨을 스캔하세요.':
    'Vật tư này đã được chia sang số LOT mới khi lấy hàng. Hãy quét nhãn mới dán.',
  // 소포장 빼기(사용자 결정 2026-12-21) — 잘못 집은 것을 출고 전에 바로잡는다
  '이 줄에서 집은 자재가 아닙니다. 라벨을 다시 확인하세요.': 'Đây không phải vật tư đã lấy ở dòng này. Hãy kiểm tra lại nhãn.',
  '이미 출고한 자재는 뺄 수 없습니다.': 'Vật tư đã xuất kho thì không bỏ ra được.',
  '확정 전 출고에 들어 있는 자재는 뺄 수 없습니다. 그 출고에서 먼저 지우세요.':
    'Vật tư đang nằm trong phiếu xuất kho chưa xác nhận thì không bỏ ra được. Hãy xóa khỏi phiếu xuất kho đó trước.',
  '생산 창고 W/O 출고 지시서는 집기 취소로 빼세요.': 'Với phiếu xuất kho W/O của kho sản xuất, hãy bỏ ra bằng hủy lấy.',
  '피킹할 때 나눈 자재는 수량을 줄일 수 없습니다. 나눈 LOT 을 골라 빼세요.':
    'Vật tư đã chia khi lấy hàng thì không giảm số lượng được. Hãy chọn LOT đã chia để bỏ ra.',
  '{0}씩 나누면 {1}개가 넘습니다. 한 번에 집는 양을 줄여서 여러 번에 집으세요.':
    'Nếu chia mỗi LOT {0} thì sẽ vượt quá {1} LOT. Hãy giảm số lượng lấy mỗi lần và lấy làm nhiều lần.',
  // 선반 재고가 모자랄 때(사용자 결정 2026-12-21) — 원인 문장은 앞 두 문장의 마지막 값 자리에 들어가 따로 번역된다.
  '선반 재고가 모자랍니다. {0} 위치의 LOT {1}에서 {2}만큼 집으려 했지만 남은 양은 {3}입니다. {4}':
    'Tồn kho trên kệ không đủ. Định lấy {2} từ LOT {1} ở vị trí {0} nhưng chỉ còn {3}. {4}',
  '{0} 위치에 LOT {1} 재고가 없습니다. {2}': 'Vị trí {0} không có tồn kho của LOT {1}. {2}',
  '다른 피킹 지시({0})가 먼저 집어 갔습니다.': 'Lệnh lấy hàng khác ({0}) đã lấy trước.',
  '보류가 걸린 양({0})은 집을 수 없습니다.': 'Không lấy được phần đang tạm giữ ({0}).',
  '실재고 부족으로 적힌 양({0})은 집을 수 없습니다.': 'Không lấy được phần đã ghi nhận thiếu hàng thực tế ({0}).',
  '이 LOT은 {0} 위치에도 있습니다. 그 위치를 확인하세요.': 'LOT này còn ở vị trí {0}. Hãy kiểm tra vị trí đó.',
  '다른 피킹이나 보류로 묶인 양은 없습니다. 실물이 더 있으면 재고 조정을 요청하세요.':
    'Không có phần nào bị lệnh lấy hàng khác hay tạm giữ chiếm. Nếu thực tế còn nhiều hơn, hãy yêu cầu điều chỉnh tồn kho.',
  '이미 출고했거나 다른 위치로 옮겼는지 확인하세요.': 'Hãy kiểm tra xem đã xuất kho hay đã chuyển sang vị trí khác chưa.',
  '이 판정은 이미 폐기 요청했습니다. 결재함에서 진행 상황을 확인하세요.': 'Đã yêu cầu hủy hàng cho đánh giá này rồi. Hãy xem tiến trình ở hộp phê duyệt.',
  '이미 폐기를 요청한 품목이 있습니다({0}). 다시 조회해 확인하세요.': 'Có vật tư đã được yêu cầu hủy ({0}). Hãy tải lại để kiểm tra.',

  // 생산창고 입고(M-01-09)
  '없는 출고입니다.': 'Phiếu xuất kho không tồn tại.',
  '시작일과 종료일을 모두 고르세요.': 'Hãy chọn cả ngày bắt đầu và ngày kết thúc.',
  '이미 수령한 출고입니다.': 'Phiếu xuất kho này đã được nhận rồi.',
  '받을 수량이 남지 않은 출고입니다.': 'Phiếu xuất kho này không còn số lượng để nhận.',
  '취소(요청)된 출고입니다.': 'Phiếu xuất kho này đã hủy hoặc đang yêu cầu hủy.',
  '전기되지 않은 출고입니다.': 'Phiếu xuất kho này chưa ghi sổ.',
  '출고 전표의 작업지시와 일치해야 합니다.': 'Phải trùng với lệnh sản xuất của phiếu xuất kho.',
  '작업지시 직접 출고에는 도착 위치가 없습니다.': 'Xuất kho trực tiếp cho lệnh sản xuất thì không có vị trí đến.',
  '도착 위치를 확인하세요.': 'Hãy kiểm tra vị trí đến.',
  '출고의 도착 위치가 아닙니다.': 'Không phải vị trí đến của phiếu xuất kho.',
  'W/O 로 바로 받는 자재는 위치를 지정할 수 없습니다.': 'Vật tư nhận thẳng cho W/O không thể chỉ định vị trí.',
  '받은 수량이 없는 줄에는 위치를 지정할 수 없습니다.': 'Không thể chỉ định vị trí cho dòng chưa nhận số lượng nào.',
  '이 출고는 받으면서 위치를 지정할 수 없습니다. 받은 뒤 적치 메뉴에서 옮기세요.': 'Phiếu xuất này không thể chỉ định vị trí khi nhận. Hãy nhận xong rồi chuyển trong menu Cất hàng.',
  '이 출고가 도착한 창고의 위치가 아닙니다.': 'Vị trí này không thuộc kho mà phiếu xuất được chuyển đến.',
  '어느 자재 창고에도 보낼 수 있는 재고가 없습니다.': 'Không kho vật tư nào còn hàng để gửi.',
  '기본 자재 창고 {0} 에 보낼 수 있는 재고가 없습니다. 다른 창고에서 보내려면 직접 요청에서 출고 자재 창고를 고르세요.':
    'Kho vật tư mặc định {0} không còn hàng để gửi. Muốn gửi từ kho khác, hãy chọn kho vật tư xuất ở phần yêu cầu trực tiếp.',
  '창고 보충 출고가 아니면 W/O 를 보내야 합니다.': 'Nếu không phải xuất kho để bổ sung cho kho thì phải gửi W/O.',
  '공장을 풀 계획이 없습니다(문의 040).': 'W/O này không có kế hoạch sản xuất nên không xác định được nhà máy (mục 040).',
  '출고 라인 전건을 실어야 합니다.': 'Phải gửi tất cả các dòng của phiếu xuất kho.',
  '이 라인의 출고가 아닙니다.': 'Dòng này không thuộc phiếu xuất kho này.',
  '출고 라인과 품목이 다릅니다.': 'Mặt hàng khác với dòng xuất kho.',
  '출고 라인과 LOT 이 다릅니다.': 'LOT khác với dòng xuất kho.',
  '출고 라인과 단위가 다릅니다.': 'Đơn vị khác với dòng xuất kho.',
  '받을 수량이 {0}(으)로 바뀌었습니다. 목록을 새로 고친 뒤 다시 받으세요.': 'Số lượng cần nhận đã đổi thành {0}. Hãy tải lại danh sách rồi nhận lại.',
  '이 자재는 더 받을 수량이 없습니다. 목록을 새로 고친 뒤 다시 받으세요.': 'Vật tư này không còn số lượng để nhận. Hãy tải lại danh sách rồi nhận lại.',
  '나머지를 받을 때는 받은 수량을 하나 이상 입력하세요.': 'Khi nhận phần còn lại, hãy nhập ít nhất một số lượng đã nhận.',
  '같은 라인이 중복됩니다.': 'Cùng một dòng xuất hiện hai lần.',
  '출고 수량은 0 이상이어야 합니다.': 'Số lượng xuất kho phải từ 0 trở lên.',
  '수령 수량은 0 이상이어야 합니다.': 'Số lượng nhận phải từ 0 trở lên.',
  '수령 수량이 출고 수량을 넘었습니다.': 'Số lượng nhận vượt số lượng xuất kho.',
  '차이가 있으면 사유가 필요합니다.': 'Có chênh lệch thì cần lý do.',
  '차이가 없으면 사유를 보낼 수 없습니다.': 'Không có chênh lệch thì không gửi được lý do.',

  // PDA 자재 피킹 출고 취소(M-01-08 · M-01-16 · 결재 없음)
  '지금 작업 창고에서 나간 출고만 취소할 수 있습니다.': 'Chỉ hủy được phiếu xuất kho đã xuất từ kho làm việc hiện tại.',
  // 반품 · 폐기 출고의 PDA 반출 확정(사용자 결정 2026-12-25)
  '지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.': 'Chỉ xuất được phiếu xuất kho của kho làm việc hiện tại.',
  '창고가 지정된 기기에서만 내보낼 출고를 볼 수 있습니다.': 'Chỉ máy đã gán kho mới xem được phiếu xuất kho cần xuất.',
  // 확정 전 공급사 반품 취소(관리웹 · 결재 없음)
  '확정 전 취소는 공급사 반품만 할 수 있습니다.': 'Chỉ hủy trước khi xác nhận được với phiếu trả hàng nhà cung cấp.',
  '공급사 반품 화면 권한으로는 공급사 반품만 확정할 수 있습니다.': 'Với quyền màn hình trả hàng nhà cung cấp, chỉ xác nhận được phiếu trả hàng nhà cung cấp.',
  '취소 결재가 진행 중인 출고입니다.': 'Phiếu xuất kho này đang được phê duyệt hủy.',
  '이미 확정한 반품입니다. 취소 결재를 요청하세요.': 'Phiếu trả hàng này đã xác nhận rồi. Hãy yêu cầu phê duyệt hủy.',
  'PDA 에서만 스캔해 내보낼 수 있습니다. 관리웹에서는 확정을 누르세요.': 'Chỉ quét để xuất được trên PDA. Trên Web quản trị hãy bấm xác nhận.',
  '공급사 반품과 기타출고만 PDA 에서 내보낼 수 있습니다.': 'Trên PDA chỉ xuất được phiếu trả hàng nhà cung cấp và phiếu xuất khác.',
  '승인받지 않은 출고입니다. 관리웹에서 승인을 받은 뒤 내보내세요.': 'Phiếu xuất kho chưa được phê duyệt. Hãy xin phê duyệt trên Web quản trị rồi mới xuất.',
  '스캔하지 않은 LOT 이 있습니다. LOT: {0}': 'Còn LOT chưa quét. LOT: {0}',
  '이 출고에 없는 LOT 을 스캔했습니다. LOT: {0}': 'Đã quét LOT không thuộc phiếu xuất kho này. LOT: {0}',
  // 받기 전 재고 이동 반출 취소(PDA · 사용자 결정 2026-12-25)
  '지금 작업 창고에서 보낸 이동만 취소할 수 있습니다.': 'Chỉ hủy được phiếu chuyển kho đã gửi từ kho làm việc hiện tại.',
  '창고가 지정된 기기에서만 취소할 이동을 볼 수 있습니다.': 'Chỉ máy đã gán kho mới xem được phiếu chuyển kho cần hủy.',
  'PDA 에서만 반출을 취소할 수 있습니다.': 'Chỉ hủy xuất chuyển kho được trên PDA.',
  '공장간 반송은 취소할 수 없습니다.': 'Không thể hủy lượt trả hàng giữa các nhà máy.',
  '이미 취소한 이동입니다.': 'Phiếu chuyển kho này đã hủy rồi.',
  '수령이 완료된 재고 이동은 취소할 수 없습니다. 재고를 되돌리려면 수령 창고에서 다시 이동 처리해 주세요.':
    'Lượt chuyển kho đã nhận xong thì không hủy được. Để hoàn lại tồn kho, hãy chuyển lại từ kho nhận.',
  '분실 · 되돌림으로 처리했거나 결재 중인 이동은 취소할 수 없습니다.': 'Không hủy được phiếu chuyển kho đã xử lý mất hàng · trả lại hoặc đang chờ phê duyệt.',
  '보낸 창고가 취소한 이동입니다. 받을 수 없습니다.': 'Kho gửi đã hủy phiếu chuyển kho này. Không nhận được.',
  '보낸 창고가 취소한 이동입니다.': 'Kho gửi đã hủy phiếu chuyển kho này.',
  // 생산 창고 PDA 자재 요청(사용자 결정 2026-12-25)
  '자재 요청은 관리웹에서 해 주세요.': 'Vui lòng yêu cầu vật tư trên Web quản trị.',
  '자재 창고가 피킹을 시작한 요청은 취소할 수 없습니다.': 'Không thể hủy yêu cầu mà kho vật tư đã bắt đầu soạn hàng.',
  '끝났거나 닫힌 요청은 고칠 수 없습니다.': 'Không thể sửa yêu cầu đã kết thúc hoặc đã đóng.',
  // 생산 창고 PDA 수령 취소(사용자 결정 2026-12-25)
  '지금 작업 창고로 받은 수령만 취소할 수 있습니다.': 'Chỉ hủy được phiếu nhận hàng đã nhận vào kho làm việc hiện tại.',
  '지금 작업 창고로 받은 수령만 볼 수 있습니다.': 'Chỉ xem được phiếu nhận hàng đã nhận vào kho làm việc hiện tại.',
  '지금 작업 창고로 올 출고 요청만 볼 수 있습니다.': 'Chỉ xem được yêu cầu xuất kho sẽ chuyển đến kho làm việc hiện tại.',
  '없는 생산창고 입고입니다.': 'Không tìm thấy phiếu nhận hàng vào kho sản xuất.',
  '이미 취소한 수령입니다.': 'Phiếu nhận hàng này đã bị hủy.',
  '적치를 마친 수령은 취소할 수 없습니다. LOT: {0}': 'Không thể hủy phiếu nhận hàng đã xếp lên kệ. LOT: {0}',
  '투입한 LOT 이 있어 수령을 취소할 수 없습니다. 투입을 먼저 취소하세요. LOT: {0}':
    'Có LOT đã đưa vào sản xuất nên không thể hủy phiếu nhận hàng. Hãy hủy đưa vào sản xuất trước. LOT: {0}',
  '수령 뒤 옮기거나 쓴 LOT 이 있어 취소할 수 없습니다. LOT: {0}': 'Có LOT đã được chuyển hoặc sử dụng sau khi nhận nên không thể hủy. LOT: {0}',
  '이미 요청해서 오고 있는 자재가 있습니다. 오는 수량을 확인하고 다시 요청하세요.': 'Có vật tư đã được yêu cầu và đang trên đường về. Vui lòng kiểm tra số lượng đang về rồi yêu cầu lại.',
  '자재 창고에 보낼 수 있는 남은 수량이 없습니다.': 'Kho vật tư không còn số lượng có thể xuất.',
  '자재 피킹 출고만 여기서 취소할 수 있습니다.': 'Tại đây chỉ hủy được phiếu xuất kho lấy hàng vật tư.',
  '이미 취소된 출고입니다.': 'Phiếu xuất kho này đã hủy rồi.',
  '관리웹에서 취소 결재가 진행 중인 출고입니다.': 'Phiếu xuất kho này đang được phê duyệt hủy trên Web quản trị.',
  '아직 확정되지 않은 출고입니다.': 'Phiếu xuất kho này chưa được xác nhận.',
  '현장에서 수령한 작업지시 출고는 취소할 수 없습니다.': 'Phiếu xuất kho cho lệnh sản xuất đã được nhận tại xưởng thì không hủy được.',
  '생산 창고가 받은 출고입니다. 생산창고 입고(수령)를 먼저 취소하세요.': 'Kho sản xuất đã nhận phiếu xuất kho này. Hãy hủy nhập kho sản xuất (nhận hàng) trước.',
  '이동 중 남은 양을 분실·되돌림 처리했거나 처리 결재 중인 출고는 취소할 수 없습니다.':
    'Phần hàng còn đang trên đường chuyển của phiếu xuất kho này đã được xử lý mất hàng hoặc trả về, hoặc đang chờ phê duyệt, nên không hủy được.',
  '지금은 취소할 수 없는 출고입니다.': 'Hiện không hủy được phiếu xuất kho này.',

  // 포장 단위 조회 · 등록(PDA 피킹)
  '창고가 지정된 PDA 에서만 쓸 수 있습니다.': 'Chỉ dùng được trên PDA đã được gán kho.',
  '이 창고에 없는 LOT 입니다. 라벨을 다시 확인하세요.': 'LOT này không có trong kho này. Hãy kiểm tra lại nhãn.',
  '포장 단위는 자재에만 쓸 수 있습니다.': 'Đơn vị đóng gói chỉ dùng cho vật tư.',
  '소포장 단위를 고르세요.': 'Hãy chọn đơn vị của gói nhỏ.',
  '없는 대차입니다.': 'Xe đẩy không tồn tại.',
  '같은 대차를 두 번 스캔했습니다.': 'Đã quét cùng một xe đẩy hai lần.',
  '대차에 실은 자재입니다. 대차 라벨을 스캔해 출고하세요.': 'Vật tư này đã chất lên xe đẩy. Hãy quét nhãn xe đẩy để xuất kho.',
  '이미 출고한 대차입니다.': 'Xe đẩy này đã xuất kho rồi.',
  '못 쓰는 대차 라벨입니다. 라벨을 떼고 새 라벨을 붙이세요.': 'Nhãn xe đẩy này không còn dùng được. Hãy gỡ ra và dán nhãn mới.',
  '실은 자재가 없는 대차입니다.': 'Xe đẩy không có vật tư.',
  '덜 찬 대차입니다. 자재를 마저 피킹하거나 대차를 마감한 뒤 출고하세요.': 'Xe đẩy chưa đầy. Hãy lấy tiếp vật tư hoặc đóng xe đẩy rồi mới xuất kho.',
  '대차에는 소포장 단위를 넣지 않습니다.': 'Với xe đẩy thì không nhập đơn vị của gói nhỏ.',
  '수량은 소수 6자리까지 넣을 수 있습니다. 다시 확인하세요.': 'Số lượng chỉ nhập được tối đa 6 chữ số thập phân. Hãy kiểm tra lại.',

  // P/O · 위치 조회
  '없는 P/O 입니다.': 'P/O không tồn tại.',
  'progress 는 OPEN 또는 COMPLETED 여야 합니다.': 'progress phải là OPEN hoặc COMPLETED.',
  '창고를 고르세요 — 위치 코드로 한 건을 찾을 때만 창고 없이 받습니다.': 'Hãy chọn kho. Chỉ khi tìm một vị trí theo mã thì mới không cần chọn kho.',
};
