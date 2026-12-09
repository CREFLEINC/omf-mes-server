import { ContractException } from '../common/errors';
import { OPERATION_PERMISSIONS } from '../common/permissions/operation-permissions';
import { PERMISSIONS } from '../common/permissions/permissions';
import { SCREEN_NAME_VI } from './terminal-screen-names-vi';
import { wrongTerminalType } from './terminal-type-denied';

const messageOf = (error: ContractException) => error.errors[0].message;

describe('wrongTerminalType — 맞지 않는 단말 유형의 401 은 원인과 맞는 화면을 알린다', () => {
  it('PDA 전용 경로를 POP 으로 부르면 PDA 화면 이름과 코드를 짚는다 — 상태는 401 그대로', () => {
    const error = wrongTerminalType('GET /inventory/counts', ['MOBILE'], 'POP', 'ko');

    expect(error.getStatus()).toBe(401);
    expect(messageOf(error)).toBe('이 기능은 PDA(모바일 단말)에서만 쓸 수 있습니다(지금 단말: POP 단말) — PDA(모바일 단말) 실물 카운트(M-01-11)에서 하세요.');
  });

  it('POP 전용 경로를 PDA 로 부르면 POP 화면을 짚는다', () => {
    expect(messageOf(wrongTerminalType('POST /production/work-sessions', ['POP'], 'MOBILE', 'ko')))
      .toMatch(/^이 기능은 POP 단말에서만 쓸 수 있습니다\(지금 단말: PDA\(모바일 단말\)\) — POP 단말 .+\(P-\d{2}-\d{2}\)에서 하세요\.$/);
  });

  it('US2-8 — 닫은 공정 인계 등록은 없어진 PDA 화면(M-02-01) 대신 POP 자재 투입을 안내한다(피처 016) — 상태는 401 그대로', () => {
    const error = wrongTerminalType('POST /production/operation-handovers', ['MOBILE'], 'POP', 'ko');

    expect(error.getStatus()).toBe(401);
    expect(messageOf(error)).toBe('공정 인계는 반제품 투입으로 바뀌었습니다 — POP 단말 자재 투입 스캔·오투입 검증(P-02-03)에서 반제품 LOT 을 스캔해 투입하세요.');
    expect(messageOf(error)).not.toContain('M-02-01');
  });

  it('베트남어 요청이면 단말 메뉴의 베트남어 화면 이름으로 안내한다 · 메뉴에 없는 화면은 번호만 · 닫은 경로도 베트남어다', () => {
    expect(messageOf(wrongTerminalType('GET /inventory/counts', ['MOBILE'], 'POP', 'vi'))).toBe(
      'Chức năng này chỉ dùng được trên máy quét (PDA). Máy hiện tại là máy POP. Hãy thực hiện ở «Kiểm kê tồn kho» (M-01-11) trên máy quét (PDA).',
    );
    expect(messageOf(wrongTerminalType('POST /production/operation-handovers', ['MOBILE'], 'POP', 'vi'))).toBe(
      'Chuyển công đoạn đã đổi thành đưa bán thành phẩm vào. Hãy quét LOT bán thành phẩm ở «Đưa vật tư vào» (P-02-03) trên máy POP để đưa vào.',
    );
    expect(messageOf(wrongTerminalType('GET /nowhere', ['POP', 'MOBILE'], 'TRACKING_SYSTEM', 'vi'))).toBe(
      'Chức năng này chỉ dùng được trên máy POP hoặc máy quét (PDA). Máy hiện tại là liên kết hệ thống truy xuất. Hãy thực hiện trên máy POP hoặc máy quét (PDA).',
    );
    const unnamed = Object.keys(OPERATION_PERMISSIONS).find((key) => OPERATION_PERMISSIONS[key].find((code) => code.startsWith('P-')) === 'P-02-15');
    expect(unnamed).toBeDefined();
    expect(messageOf(wrongTerminalType(unnamed ?? '', ['POP'], 'MOBILE', 'vi'))).toMatch(/Hãy thực hiện ở màn hình P-02-15 trên máy POP\.$/);
  });

  it('베트남어 안내는 어느 단말 화면을 짚어도 한글 · 줄표가 없고, 베트남어 이름은 있는 단말 화면 번호에만 적는다', () => {
    const screens = new Set(PERMISSIONS.map((permission) => permission.code).filter((code) => /^[PM]-/.test(code)));
    const messages = Object.entries(OPERATION_PERMISSIONS).flatMap(([key, codes]) => [
      ...(codes.some((code) => code.startsWith('P-')) ? [messageOf(wrongTerminalType(key, ['POP'], 'MOBILE', 'vi'))] : []),
      ...(codes.some((code) => code.startsWith('M-')) ? [messageOf(wrongTerminalType(key, ['MOBILE'], 'POP', 'vi'))] : []),
    ]);

    expect(messages.length).toBeGreaterThan(100);
    expect(messages.filter((message) => /[가-힣—–「」]/.test(message))).toEqual([]);
    expect(Object.keys(SCREEN_NAME_VI).filter((code) => !screens.has(code))).toEqual([]);
  });

  it('맞는 단말의 화면을 권한 표에서 못 찾으면 단말 유형만 알린다', () => {
    expect(messageOf(wrongTerminalType('GET /nowhere', ['MOBILE'], 'POP', 'ko')))
      .toBe('이 기능은 PDA(모바일 단말)에서만 쓸 수 있습니다(지금 단말: POP 단말) — PDA(모바일 단말)에서 하세요.');
  });
});
