import { messageLocale, messageTranslator } from './message-locale';

describe('거절 문구의 언어', () => {
  it('Accept-Language 첫 언어가 vi 면 베트남어, 그 밖 · 없음은 한국어다', () => {
    expect(messageLocale('vi')).toBe('vi');
    expect(messageLocale('vi-VN,vi;q=0.9,ko;q=0.8')).toBe('vi');
    expect(messageLocale('ko')).toBe('ko');
    expect(messageLocale('ko-KR,vi;q=0.5')).toBe('ko');
    expect(messageLocale('en-US')).toBe('ko');
    expect(messageLocale(undefined)).toBe('ko');
  });

  const translate = messageTranslator([
    { '반납할 양이 남지 않았습니다': 'Không còn lượng để trả', '작업 시작': 'Bắt đầu công việc' },
    {
      '남은 수량을 넘습니다 (남은 {0})': 'Vượt quá số lượng còn lại (còn {0})',
      '{0} 은 {1} 뒤에 합니다': 'Sau {1} mới làm {0}',
      '{0} 권한이 없습니다': 'Không có quyền {0}',
      'W/O {0} 권한이 없습니다': 'Không có quyền với W/O {0}',
      '시작할 수 없습니다 — {0}': 'Không thể bắt đầu — {0}',
      '{0} 상태입니다. 상태를 확인하세요.': 'Đang ở trạng thái {0}. Hãy kiểm tra.',
      '마감입니다{0}. 다시 마감하세요.': 'Đây là đóng{0}. Hãy đóng lại.',
      '(양품 {0} / 지시 {1})': ' (đạt {0} / lệnh {1})',
    },
  ]);

  it('표에 있는 문장은 베트남어로, 없는 문장은 한국어 그대로 나간다', () => {
    expect(translate('반납할 양이 남지 않았습니다')).toBe('Không còn lượng để trả');
    expect(translate('반납할 양이 남지 않았습니다.')).toBe('반납할 양이 남지 않았습니다.');
  });

  it('값이 끼는 문장은 값을 그대로 옮겨 넣는다 — 순서가 달라도 되고, 끼운 값이 표에 있으면 그것도 바꾼다', () => {
    expect(translate('남은 수량을 넘습니다 (남은 30.5)')).toBe('Vượt quá số lượng còn lại (còn 30.5)');
    expect(translate('포장 은 검사 뒤에 합니다')).toBe('Sau 검사 mới làm 포장');
    expect(translate('작업 시작 권한이 없습니다')).toBe('Không có quyền Bắt đầu công việc');
  });

  it('두 모양에 다 맞으면 더 구체적인 문장을 쓴다', () => {
    expect(translate('W/O 26-001 권한이 없습니다')).toBe('Không có quyền với W/O 26-001');
  });

  it('끼워 넣은 문장도 바꾼다 — 값 자리로 시작하는 문장이 바깥 문장을 가로채지 않는다', () => {
    expect(translate('시작할 수 없습니다 — SUSPENDED 상태입니다. 상태를 확인하세요.'))
      .toBe('Không thể bắt đầu — Đang ở trạng thái SUSPENDED. Hãy kiểm tra.');
    expect(translate('마감입니다(양품 5 / 지시 10). 다시 마감하세요.')).toBe('Đây là đóng (đạt 5 / lệnh 10). Hãy đóng lại.');
  });

  it('값이 비어도 문장 모양이 맞으면 바꾼다', () => {
    expect(translate('마감입니다. 다시 마감하세요.')).toBe('Đây là đóng. Hãy đóng lại.');
  });
});
