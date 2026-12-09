import { MESSAGE_TABLES_VI } from './messages-vi';

/**
 * 거절 문구의 언어(사용자 결정 2026-12-10) — 한국어 문장은 던지는 코드에 그대로 두고, 나가는 길(`ErrorResponseFilter`)에서
 * 「한국어 문장 → 베트남어 문장」 표로 바꾼다. 표에 없는 문장은 한국어 그대로 나간다.
 */
export type MessageLocale = 'ko' | 'vi';

/** `Accept-Language` 첫 언어가 vi 일 때만 vi — 그 밖 · 없음은 한국어다. */
export function messageLocale(acceptLanguage: string | undefined): MessageLocale {
  return (acceptLanguage ?? '').trim().toLowerCase().startsWith('vi') ? 'vi' : 'ko';
}

const SLOT = /\{(\d+)\}/g;

interface Shape {
  match: RegExp;
  /** 값 자리 번호 → 정규식 묶음 번호. */
  groupOf: Map<string, number>;
  /** 값 자리를 뺀 글자 수 — 여러 모양에 맞으면 글자가 많은(더 구체적인) 문장을 쓴다. */
  fixedLength: number;
  /**
   * 값 자리로 시작하는 문장은 맨 나중에 본다 — 「작업을 시작할 수 없는 W/O 입니다 — {0}」 에 끼워 넣는 「{0} 상태입니다. …」 가
   * 바깥 문장 전체를 제 값으로 가로채지 않게.
   */
  startsWithSlot: boolean;
  vi: string;
}

/** 값 자리(`{0}`)가 있는 문장 — 코드의 `${…}` 자리에 무엇이 들어와도 맞도록 문장 모양으로 찾는다. */
function shapeOf(ko: string, vi: string): Shape {
  const fixed = ko.split(/\{\d+\}/);
  const groupOf = new Map([...ko.matchAll(SLOT)].map((slot, index) => [slot[1], index + 1]));
  const escaped = fixed.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // 값은 빌 수도 있다(「미달 마감입니다${basis}.」 의 근거가 없을 때).
  return { match: new RegExp(`^${escaped.join('(.*?)')}$`, 's'), groupOf, fixedLength: fixed.join('').length, startsWithSlot: fixed[0] === '', vi };
}

/** 표들로 「한국어 문장 → 베트남어 문장」 바꾸개를 만든다. 끼운 값도 표에 있으면(「작업 시작」 같은 한국어 이름) 함께 바꾼다. */
export function messageTranslator(tables: readonly Readonly<Record<string, string>>[]): (message: string) => string {
  const exact = new Map<string, string>();
  const shapes: Shape[] = [];
  for (const [ko, vi] of tables.flatMap((table) => Object.entries(table))) {
    if (!/\{\d+\}/.test(ko)) exact.set(ko, vi);
    // 값 자리뿐인 문장은 모든 문장에 맞아 끝없이 되풀이된다 — 표에 있어도 쓰지 않는다.
    else if (ko.replace(SLOT, '') !== '') shapes.push(shapeOf(ko, vi));
  }
  shapes.sort((a, b) => Number(a.startsWithSlot) - Number(b.startsWithSlot) || b.fixedLength - a.fixedLength);

  const translate = (message: string): string => {
    const whole = exact.get(message);
    if (whole !== undefined) return whole;
    for (const shape of shapes) {
      const found = shape.match.exec(message);
      if (found === null) continue;
      return shape.vi.replace(SLOT, (_, slot: string) => {
        const group = shape.groupOf.get(slot);
        return group === undefined ? '' : translate(found[group]);
      });
    }
    return message;
  };
  return translate;
}

const toVietnamese = messageTranslator(MESSAGE_TABLES_VI);

export function translateMessage(message: string, locale: MessageLocale): string {
  return locale === 'vi' ? toVietnamese(message) : message;
}
