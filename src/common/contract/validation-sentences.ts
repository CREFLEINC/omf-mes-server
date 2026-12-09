import type { MessageLocale } from '../errors';

/** 한계값을 하나 받는 keyword. */
export type Bound =
  | 'minimum'
  | 'exclusiveMinimum'
  | 'maximum'
  | 'exclusiveMaximum'
  | 'minLength'
  | 'maxLength'
  | 'minItems'
  | 'maxItems';

/**
 * 계약 검증 문구의 문장 틀 — 언어마다 하나. 응답 필터의 번역 표(`messages-vi`)는 문장을 통째로 찾는데, 이 문구는
 * 칸 이름 · 한계값 · 허용 값을 끼워 만들어 표로 옮길 수 없다. 그래서 요청 언어의 틀로 바로 만든다.
 * `field` 가 없으면 요청 본문 전체를 말한다.
 */
export interface Sentences {
  fallback(field: string | undefined): string;
  required(field: string): string;
  bound: Readonly<Record<Bound, (field: string | undefined, limit: string) => string>>;
  uniqueItems(field: string | undefined): string;
  /** `shown` 이 없으면 허용 값이 null 하나뿐이다. `total` 은 null 을 뺀 허용 값 개수. */
  notAllowed(field: string | undefined, shown: string | undefined, total: number, nullable: boolean): string;
  format(field: string | undefined, format: string): string;
  pattern(field: string | undefined): string;
  unknownKey(key: string): string;
  together(property: string, missing: string): string;
  /** `types` 는 null 을 뺀 type 이름들. */
  type(field: string | undefined, types: readonly string[], nullable: boolean): string;
}

/** 허용 값을 다 늘어놓으면 문구가 화면을 넘는다 — 앞에서 이만큼만 보이고 나머지는 개수로 적는다. */
export const ENUM_SHOWN = 10;

/** `type` 값의 이름과 그 뒤에 붙는 조사. 받침에 따라 갈려 이름마다 적어 둔다. */
const KO_TYPE: Readonly<Record<string, { name: string; ida: string; ro: string }>> = {
  integer: { name: '정수', ida: '여야', ro: '로' },
  number: { name: '숫자', ida: '여야', ro: '로' },
  string: { name: '문자열', ida: '이어야', ro: '로' },
  boolean: { name: '참·거짓(true/false)', ida: '이어야', ro: '으로' },
  array: { name: '목록(배열)', ida: '이어야', ro: '로' },
  object: { name: '객체', ida: '여야', ro: '로' },
};
const subject = (field: string | undefined) => (field ? `${field} 칸은` : '요청 본문은');
const of = (field: string | undefined) => (field ? `${field} 칸의` : '요청 본문의');
const list = (field: string | undefined) => (field ? `${field} 목록은` : '요청 본문은');

const KO: Sentences = {
  fallback: (field) => `${of(field)} 값이 계약과 맞지 않습니다. 보낸 값을 확인해 다시 보내세요.`,
  required: (field) => `${field} 칸이 빠졌습니다. 값을 채워 보내세요.`,
  bound: {
    minimum: (field, limit) => `${subject(field)} ${limit} 이상이어야 합니다. 값을 확인해 고치세요.`,
    exclusiveMinimum: (field, limit) => `${subject(field)} ${limit} 초과여야 합니다. 값을 확인해 고치세요.`,
    maximum: (field, limit) => `${subject(field)} ${limit} 이하여야 합니다. 값을 확인해 고치세요.`,
    exclusiveMaximum: (field, limit) => `${subject(field)} ${limit} 미만이어야 합니다. 값을 확인해 고치세요.`,
    minLength: (field, limit) => `${subject(field)} ${limit}자 이상이어야 합니다. 값을 채워 보내세요.`,
    maxLength: (field, limit) => `${subject(field)} ${limit}자 이하여야 합니다. ${limit}자 이내로 줄여 보내세요.`,
    minItems: (field, limit) => `${list(field)} ${limit}개 이상이어야 합니다. 목록 개수를 맞춰 보내세요.`,
    maxItems: (field, limit) => `${list(field)} ${limit}개 이하여야 합니다. 목록 개수를 맞춰 보내세요.`,
  },
  uniqueItems: (field) => `${list(field)} 중복된 항목을 한 번만 보내세요.`,
  notAllowed: (field, shown, total, nullable) => {
    if (shown === undefined) return `${of(field)} 값이 허용 값이 아닙니다. null로 보내세요.`;
    const rest = total > ENUM_SHOWN ? ` 등 ${total}개` : '';
    const action = nullable ? '중에서 고르거나, 값이 없으면 null로 보내세요.' : '중에서 고르세요.';
    return `${of(field)} 값이 허용 값이 아닙니다. ${shown}${rest} ${action}`;
  },
  format: (field, format) => {
    switch (format) {
      case 'date-time':
        return `${subject(field)} 날짜·시각 형식이어야 합니다. 2026-10-23T09:00:00+07:00 처럼 시간대까지 붙여 보내세요.`;
      case 'date':
        return `${subject(field)} 날짜 형식이어야 합니다. 2026-10-23 처럼 YYYY-MM-DD 로 보내세요.`;
      case 'uuid':
        return `${subject(field)} UUID 형식이어야 합니다. 발급받은 UUID 를 그대로 보내세요.`;
      // `INT64_FORMAT` 은 배정도로 판정해 2^63-1 같은 끝값도 거절한다 — 정확한 경계를 적으면 틀린 안내가 된다.
      case 'int64':
        return `${subject(field)} 너무 크거나 작은 정수입니다. 대략 ±9.22×10^18 미만의 정수로 보내세요.`;
      default:
        return `${subject(field)} ${format} 형식이어야 합니다. 계약(API 문서)의 형식대로 보내세요.`;
    }
  },
  pattern: (field) => `${of(field)} 형식이 맞지 않습니다. 계약(API 문서)의 형식대로 보내세요.`,
  unknownKey: (key) => `${key} 칸은 이 요청에서 받지 않습니다. 그 칸을 빼고 보내세요.`,
  together: (property, missing) => `${property} 칸은 ${missing} 칸과 함께 보내야 합니다. 두 칸을 같이 채워 보내세요.`,
  type: (field, types, nullable) => {
    if (types.length === 0) return `${subject(field)} null이어야 합니다. null로 보내세요.`;
    const words = types.map((name) => (Object.hasOwn(KO_TYPE, name) ? KO_TYPE[name] : { name, ida: '이어야', ro: '로' }));
    const names = words.map((word) => word.name).join(' 또는 ');
    const last = words[words.length - 1];
    if (nullable) {
      return `${subject(field)} ${names} 또는 null이어야 합니다. ${names}${last.ro} 보내거나, 값이 없으면 null로 보내세요.`;
    }
    // 본문 전체가 틀렸으면 고칠 칸이 없다 — 보낼 JSON 의 모양을 짚는다.
    const how = field ? `${names}${last.ro}` : `JSON ${names}${last.ro}`;
    return `${subject(field)} ${names}${last.ida} 합니다. ${how} 보내세요.`;
  },
};

/** 칸은 화면 오류 표시와 같은 `trường`, 계약은 개발 · 지원이 찾는 `tài liệu API` 로 적는다. */
const VI_TYPE: Readonly<Record<string, string>> = {
  integer: 'số nguyên',
  number: 'số',
  string: 'chuỗi ký tự',
  boolean: 'đúng/sai (true/false)',
  array: 'danh sách (mảng)',
  object: 'đối tượng',
};
const viSubject = (field: string | undefined) => (field ? `Trường ${field}` : 'Nội dung yêu cầu');
const viOf = (field: string | undefined) => (field ? `trường ${field}` : 'nội dung yêu cầu');
const viList = (field: string | undefined) => (field ? `Danh sách ${field}` : 'Nội dung yêu cầu');

const VI: Sentences = {
  fallback: (field) => `Giá trị của ${viOf(field)} không khớp với tài liệu API. Hãy kiểm tra giá trị đã gửi rồi gửi lại.`,
  required: (field) => `Thiếu trường ${field}. Hãy điền giá trị rồi gửi lại.`,
  bound: {
    minimum: (field, limit) => `${viSubject(field)} phải lớn hơn hoặc bằng ${limit}. Hãy kiểm tra và sửa giá trị.`,
    exclusiveMinimum: (field, limit) => `${viSubject(field)} phải lớn hơn ${limit}. Hãy kiểm tra và sửa giá trị.`,
    maximum: (field, limit) => `${viSubject(field)} phải nhỏ hơn hoặc bằng ${limit}. Hãy kiểm tra và sửa giá trị.`,
    exclusiveMaximum: (field, limit) => `${viSubject(field)} phải nhỏ hơn ${limit}. Hãy kiểm tra và sửa giá trị.`,
    minLength: (field, limit) => `${viSubject(field)} phải có ít nhất ${limit} ký tự. Hãy điền giá trị rồi gửi lại.`,
    maxLength: (field, limit) => `${viSubject(field)} chỉ được tối đa ${limit} ký tự. Hãy rút ngắn rồi gửi lại.`,
    minItems: (field, limit) => `${viList(field)} phải có ít nhất ${limit} mục. Hãy gửi đúng số mục.`,
    maxItems: (field, limit) => `${viList(field)} chỉ được tối đa ${limit} mục. Hãy gửi đúng số mục.`,
  },
  uniqueItems: (field) => `${viList(field)} có mục bị trùng. Hãy gửi mỗi mục một lần.`,
  notAllowed: (field, shown, total, nullable) => {
    const head = `Giá trị của ${viOf(field)} không nằm trong các giá trị cho phép.`;
    if (shown === undefined) return `${head} Hãy gửi null.`;
    const rest = total > ENUM_SHOWN ? ` (tổng cộng ${total} giá trị)` : '';
    return nullable
      ? `${head} Hãy chọn một trong các giá trị sau, hoặc gửi null nếu không có giá trị: ${shown}${rest}.`
      : `${head} Hãy chọn một trong các giá trị sau: ${shown}${rest}.`;
  },
  format: (field, format) => {
    switch (format) {
      case 'date-time':
        return `${viSubject(field)} phải theo định dạng ngày giờ. Hãy gửi kèm múi giờ, ví dụ 2026-10-23T09:00:00+07:00.`;
      case 'date':
        return `${viSubject(field)} phải theo định dạng ngày. Hãy gửi theo dạng YYYY-MM-DD, ví dụ 2026-10-23.`;
      case 'uuid':
        return `${viSubject(field)} phải theo định dạng UUID. Hãy gửi nguyên UUID đã được cấp.`;
      case 'int64':
        return `${viSubject(field)} là số nguyên quá lớn hoặc quá nhỏ. Hãy gửi số nguyên có trị tuyệt đối nhỏ hơn khoảng 9.22×10^18.`;
      default:
        return `${viSubject(field)} phải theo định dạng ${format}. Hãy gửi đúng định dạng trong tài liệu API.`;
    }
  },
  pattern: (field) => `Giá trị của ${viOf(field)} sai định dạng. Hãy gửi đúng định dạng trong tài liệu API.`,
  unknownKey: (key) => `Yêu cầu này không nhận trường ${key}. Hãy bỏ trường đó rồi gửi lại.`,
  together: (property, missing) => `Trường ${property} phải được gửi cùng trường ${missing}. Hãy điền cả hai trường rồi gửi lại.`,
  type: (field, types, nullable) => {
    if (types.length === 0) return `${viSubject(field)} phải là null. Hãy gửi null.`;
    const names = types.map((name) => (Object.hasOwn(VI_TYPE, name) ? VI_TYPE[name] : name)).join(' hoặc ');
    if (nullable) return `${viSubject(field)} phải là ${names} hoặc null. Hãy gửi ${names}, hoặc gửi null nếu không có giá trị.`;
    return `${viSubject(field)} phải là ${names}. Hãy gửi ${field ? names : `${names} dạng JSON`}.`;
  },
};

export const SENTENCES: Readonly<Record<MessageLocale, Sentences>> = { ko: KO, vi: VI };
