import { ContractValidator } from '../src/common/contract/contract-validator';

/**
 * 앱을 띄울 때 계약 전건을 미리 컴파일하지 않는다 — 묶음마다 앱을 새로 띄워 그때마다 1초쯤 든다. 검증기는 처음 부른
 * 오퍼레이션을 그 자리에서 컴파일하므로 요청 검사는 그대로고, 전건 컴파일은 단위 시험 `contract-validator.spec.ts` 가 본다.
 */
ContractValidator.prototype.compileAll = () => 0;
