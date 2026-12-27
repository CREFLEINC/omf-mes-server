import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { flagDenied } from '../../../production/terminal-access/terminal-production-scope';
import { localPeriod, periodUnlessPinned } from '../../period/plant-local-period';
import { ContractException } from '../contract.exception';
import { translateMessage } from '../message-locale';

import { COMMON_VI } from './common';

import { MESSAGE_TABLES_VI } from '.';

const SRC = join(__dirname, '../../..');

/** 표 자신과 테스트를 뺀 코드 전체. */
function sourceText(): string {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => /(?<!\.spec|\.d)\.ts$/.test(file) && !file.includes('messages-vi'))
    .map((file) => readFileSync(join(SRC, file), 'utf8'))
    .join('\n');
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 코드에 그 문장이 글자열 하나로 있는가 — 값 자리(`{0}`)는 템플릿의 `${…}` 한 자리와 맞춘다. */
function inSource(source: string, ko: string): boolean {
  const fixed = ko.split(/\{\d+\}/);
  if (fixed.length === 1) return ["'", '`', '"'].some((quote) => source.includes(quote + ko + quote));
  return new RegExp(`\`${fixed.map(escaped).join(String.raw`\$\{(?:[^{}]|\{[^{}]*\})*\}`)}\``).test(source);
}

const slots = (text: string): string[] => [...text.matchAll(/\{(\d+)\}/g)].map((slot) => slot[1]);

describe('베트남어 문구 표', () => {
  const entries = MESSAGE_TABLES_VI.flatMap((table) => Object.entries(table));

  it('표의 한국어 문장이 모두 코드에 그대로 있다 — 코드 문장이 바뀌면 번역이 조용히 빠지지 않게', () => {
    const source = sourceText();
    expect(entries.map(([ko]) => ko).filter((ko) => !inSource(source, ko))).toEqual([]);
  });

  it('베트남어 문장은 한국어 문장에 있는 값 자리만 쓰고, 같은 한국어 문장을 두 표에 적지 않는다', () => {
    expect(entries.filter(([ko, vi]) => slots(vi).some((slot) => !slots(ko).includes(slot))).map(([ko]) => ko)).toEqual([]);
    expect(entries.length).toBe(new Set(entries.map(([ko]) => ko)).size);
  });

  it('베트남어 문장은 화면의 문장부호를 따른다 — 줄표로 잇거나 낫표로 싸지 않고, 관리웹은 Web quản trị 로 적고, 재공은 WIP 로 두지 않는다', () => {
    const values = MESSAGE_TABLES_VI.flatMap((table) => Object.values(table));

    expect(values.filter((vi) => /[—–「」]|web quản lý|\bWIP\b/i.test(vi))).toEqual([]);
  });

  it('표의 문장은 값을 채워도 모두 제 번역으로 나간다 — 짧은 틀(`{0} ({1})`)이 다른 문장을 가로채지 않는다', () => {
    const filled = (text: string): string => text.replace(/\{(\d+)\}/g, 'v$1');

    expect(entries.map(([ko]) => ko).filter((ko, index) => translateMessage(filled(ko), 'vi') !== filled(entries[index][1]))).toEqual([]);
  });

  it('끼워 만든 거절 문구가 통째로 베트남어가 된다 — 표의 문장끼리 서로 가로채지 않는다', () => {
    const TAIL = '그 단말에서 작업을 종료하거나 관리웹에서 작업 세션을 강제 종료한 뒤 다시 마감하세요.';
    const composed = [
      flagDenied('작업 시작').errors[0].message,
      '작업을 시작할 수 없는 W/O 입니다 — 마감된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.',
      '작업을 시작할 수 없는 W/O 입니다 — SUSPENDED 상태입니다. W/O 상태를 확인하세요.',
      '진행 중이거나 중단된 W/O 만 마감됩니다 — 배포 상태입니다. 작업을 시작한 적 없는 W/O 는 마감하지 않고 취소합니다.',
      '미달 마감입니다(양품 5 / 지시 10). 잔량 처분(이월 또는 소멸)을 골라 다시 마감하세요.',
      '정상 마감에는 사유를 넣지 않습니다. 사유를 비우고 다시 마감하세요.',
      `열린 작업 세션이 있어 마감할 수 없습니다(단말 POP-01·Nguyen 외 2건). ${TAIL}`,
      '이 LOT은 이미 다음 공정 투입되어 수량을 정정할 수 없습니다. 다음 공정 투입을 취소한 뒤 정정해 주세요.',
      'MES 에 이미 있는 시리얼입니다: SN-1, SN-2 외 3개',
      '입하 전 대기 자재 관리 LOT 만 나눌 수 있습니다.',
      '공급사 코드에는 구분자·빈 값·비ASCII·제어문자를 쓸 수 없습니다.',
      '기준정보에 출하검사(OQC) 공정이 이 공장에 없습니다. 관리자에게 공정 등록을 요청하세요.',
      '지금 LOT 상태에서는 이 보류를 걸 수 없습니다. (LOT 11, 12)',
      '불합격 수량이 합격판정개수(2)를 넘어 자동 판정은 불합격입니다. 다른 판정으로 확정하려면 변경 사유가 필요합니다.',
      '라인 1·3 의 피킹이 끝나지 않았습니다. 피킹을 마친 뒤 생략을 실행하세요.',
      '부적합에 특채가 있어 확정을 취소할 수 없습니다 — L-1, L-2',
      '확정된 출하라 취소를 요청할 수 없습니다 — 확정 취소 경로가 없습니다.',
      '이 지시서의 출고 창고에 없는 LOT 입니다. LOT 이 있는 창고: 없음',
      'LOT L-9: 남은 피킹분이 없습니다(아직 피킹하지 않았거나 이미 출하에 썼습니다). 모바일 출하 피킹(M-04-01)에서 이 LOT 을 먼저 피킹하거나, 피킹된 LOT 으로 배분을 바꾸세요.',
      '2026-12-16 15:25에 토큰을 다시 받아 이 기기의 등록이 풀렸습니다(POP-ASM-001). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.',
      '없는 설비(#24)로 조회했습니다. 이 단말의 설비는 IM-28(E-01-2605-002)입니다. POP 을 다시 시작하세요.',
      '이미 입하된 LOT 입니다. (LOT L-1)',
      '같은 공급사·품목에 입하 중인 입하 LOT 이 있습니다 — 먼저 마감하세요 (IL-9)',
      '최종 마감된 입하 LOT 입니다 — 바꿀 수 없습니다. (L-1, L-2)',
      '입하 중인 입하 LOT 만 공급사 LOT 번호를 바꿀 수 있습니다.',
      '입하 중인 입하 LOT 만 해제할 수 있습니다.',
      '실사할 때의 장부가 10 → 7(으)로 바뀌어 실사 수량 7과 같아져 조정할 차이가 없어졌습니다. (0401-A · L-1)',
      '실사할 때의 장부가 10 → 7(으)로 바뀌어 실사 차이를 -2(으)로 다시 맞췄습니다. 조정 창을 다시 열어 확인한 뒤 반영하세요. (0401-A)',
      '실사한 뒤 실물이 움직였는지 알 수 없는 기록이 있습니다. 이 위치를 다시 세어 저장하세요. (0401-A · L-1)',
      '실사할 때 이미 나가 있던 물건을 뒤늦게 출고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. (0401-A · L-1)',
      '실사할 때 이미 들어와 있던 물건을 뒤늦게 입고 처리했을 수 있습니다. 이 위치를 다시 세어 저장하세요. (0401-A · L-1)',
      '피킹만 하고 출고 확정하지 않은 수량 3이 있습니다. 출고를 확정한 뒤 다시 시도하세요. (0401-A · L-1)',
      '결재받은 전표를 취소했습니다. 실사할 때의 장부가 10 → 9(으)로 바뀌어 결재받은 수량과 맞지 않습니다. 새 전표로 다시 결재를 올리세요. (0401-A · L-1)',
      ...['보류', '대기', '불량', '폐기', '재고 없음'].map((reason) => `피킹할 수 없는 LOT 입니다(${reason}).`),
      '정상이 아닌 LOT 은 생산 투입 출고할 수 없습니다(현재 상태: 검사 대기).',
      '이 LOT은 이미 다른 LOT 을 채우는 데 사용되어 수량을 정정할 수 없습니다. 제품을 받은 LOT 의 OQC 판정을 취소한 뒤 정정해 주세요.',
      '이 LOT은 이미 OQC 에서 불량이 분리되어 수량을 정정할 수 없습니다. OQC 판정을 취소한 뒤 정정해 주세요.',
    ];

    const translated = composed.map((message) => translateMessage(message, 'vi'));

    expect(translated.filter((message) => /[가-힣]/.test(message))).toEqual([]);
    expect(translated[2]).toBe('Không thể bắt đầu W/O này. W/O đang ở trạng thái SUSPENDED. Hãy kiểm tra trạng thái W/O.');
    expect(translated[4]).toContain('Lần đóng này thiếu (đạt 5 / số lượng lệnh 10).');
    expect(translated[6]).toContain('(máy POP-01·Nguyen và 2 phiên khác)');
    expect(translated[8]).toBe('Serial đã có trong MES: SN-1, SN-2 và 3 serial khác');
    expect(translated[9]).toBe('Chỉ chia được LOT quản lý vật tư đang chờ trước khi nhập hàng.');
    expect(translated[11]).toBe('Dữ liệu gốc không có công đoạn kiểm tra xuất hàng (OQC) trong nhà máy này. Hãy yêu cầu quản trị viên đăng ký công đoạn.');
    expect(translated[13]).toBe(
      'Số lượng không đạt vượt số chấp nhận (2) nên đánh giá tự động là Không đạt. Muốn xác nhận với đánh giá khác thì cần lý do thay đổi.',
    );
    expect(translated[14]).toBe('Dòng 1·3 chưa lấy hàng xong. Hãy lấy hàng xong rồi thực hiện bỏ qua kiểm tra.');
    expect(translated[16]).toBe('Lô xuất hàng đã xác nhận nên không thể yêu cầu hủy. Không có cách hủy xác nhận.');
    expect(translated[19]).toBe('Token đã được cấp lại lúc 2026-12-16 15:25 nên máy này đã bị hủy đăng ký (POP-ASM-001). Hãy lấy token mới trên Web quản trị rồi đăng ký máy lại.');
    expect(translated[17]).toBe('LOT này không có ở kho xuất của lệnh xuất hàng này. Kho đang có LOT: không có');
    expect(translated[21]).toBe('LOT này đã nhập hàng rồi. (LOT L-1)');
    expect(translated[24]).toBe('Chỉ đổi số LOT nhà cung cấp được khi LOT nhập hàng ở trạng thái «Đang nhập hàng».');
    expect(translated[26]).toBe(
      'Tồn kho sổ sách tại thời điểm kiểm kê đã đổi từ 10 thành 7. Tồn kho đã bằng số lượng kiểm kê 7 nên không còn chênh lệch để điều chỉnh. (0401-A · L-1)',
    );
    expect(translated[33]).toBe('LOT này không lấy được (tạm giữ).');
  });

  it('조회 기간 안내는 날짜 이름과 번호 목록까지 베트남어가 된다', () => {
    const TODAY = '2026-12-10';
    const fields = { from: 'shipDateFrom', to: 'shipDateTo', label: '출하일' };
    const rejected = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return translateMessage((error as ContractException).errors[0].message, 'vi');
      }
      throw new Error('거절되지 않았다');
    };
    const pins = Object.keys(COMMON_VI).filter((key) => key.includes('(lotNo)'));
    const translated = [
      rejected(() => localPeriod('2026-02-01', '2026-01-01', fields, TODAY)),
      rejected(() => localPeriod('2025-01-01', undefined, fields, TODAY)),
      rejected(() => localPeriod('2025-01-01', TODAY, fields, TODAY)),
      translateMessage('상대(partnerId)·입하일 시작(dateFrom)·종료(dateTo)는 함께 넣어야 합니다. dateTo 을 넣어 다시 찾으세요.', 'vi'),
      ...['입고일', '입하일', '생산일', '투입일'].map((label) => rejected(() => localPeriod(undefined, undefined, { ...fields, label }, TODAY))),
      ...pins.map((pin) => rejected(() => periodUnlessPinned(undefined, undefined, fields, false, pin, TODAY))),
    ];

    expect(pins).toHaveLength(5);
    expect(translated.filter((message) => /[가-힣]/.test(message))).toEqual([]);
    expect(translated[0]).toBe(
      'Ở mục «Ngày xuất hàng», ngày kết thúc (2026-01-01) sớm hơn ngày bắt đầu (2026-02-01). Hãy sửa ngày kết thúc từ ngày bắt đầu trở đi rồi tra cứu lại.',
    );
    expect(translated[1]).toBe(
      'Khoảng thời gian ở mục «Ngày xuất hàng» dài 709 ngày. Hãy rút ngắn còn tối đa 366 ngày rồi tra cứu lại. Nếu không nhập ngày kết thúc thì tính đến hôm nay.',
    );
    expect(translated).toContain(
      'Chưa có khoảng thời gian tra cứu. Hãy nhập ngày bắt đầu ở mục «Ngày xuất hàng» (shipDateFrom) hoặc một trong các mục sau rồi tra cứu lại: ' +
        'số LOT (lotNo), số phiếu xuất hàng (shipmentNo), số W/O (workOrderNo). Khoảng thời gian tối đa là 366 ngày.',
    );
  });
});
