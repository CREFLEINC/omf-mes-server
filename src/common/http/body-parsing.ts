import { HttpStatus, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json } from 'express';
import type { NextFunction, Request, Response } from 'express';

import { ContractException } from '../errors';

/**
 * 본문 해석기를 Nest 기본값 그대로 «먼저» 달고, 바로 뒤에 해석 오류를 계약 봉투로 바꾸는 층을 단다.
 *
 * ⛔ Nest 기본 해석기에 맡기면 오류가 두 갈래로 샌다 — 깨진 JSON 은 Nest 가 `BadRequestException(원문)` 으로
 * 바꿔 「Unexpected token …」(보낸 본문 일부가 섞인다)이 그대로 나가고, 크기 초과·charset·압축 오류는
 * HttpException 이 아니라 500 이 된다. Nest 가 오류의 `type` 을 버린 뒤라 응답 필터에서는 가를 수 없다.
 * 여기서 먼저 단 해석기는 이름(jsonParser·urlencodedParser)이 같아 Nest 가 `init` 때 다시 달지 않는다.
 */
export function configureBodyParsing(app: INestApplication): void {
  const express = app as NestExpressApplication;
  express.use(largeJson);
  express.useBodyParser('json');
  express.useBodyParser('urlencoded', { extended: true });
  express.use(bodyParseError);
}

/**
 * 기본 한도(100kb)를 넘는 본문을 받는 경로 — 그 경로만 한도를 올린다.
 * - 재고 직접 등록 엑셀 묶음(omf-all-around#495)은 최대 5,000줄(#509)이다. 줄 비고 500자를 한글로 채우면 약 9MB 라
 *   앞단 nginx 상한(12m) 안에서 10mb.
 * - 봉지 출고와 그 수령은 봉지 LOT 하나가 한 줄(약 100바이트)이라 1,000줄쯤에서 기본 한도를 넘는다 — 봉지 수백 개짜리
 *   줄이 둘만 있어도 넘는다. 1mb(약 9,000줄)는 출고 제한 시간 안에 끝나는 크기다.
 * - 실사 줄 저장은 위치 하나를 통째로 보낸다 — 나눠 보내면 빠진 줄이 미실사로 돌아가 화면이 나눌 수 없다. 위치를
 *   나누지 않은 창고는 한 위치에 LOT 이 천 건을 넘고, 한 줄이 약 150~190바이트라 600줄쯤에서 기본 한도를 넘는다
 *   (omf-mes-client#2815).
 * 먼저 읽은 본문은 뒤의 기본 해석기가 다시 읽지 않는다(body-parser 가 `req._body` 를 본다).
 */
const LARGE_JSON = [
  { path: /\/inventory\/stock-direct-registration-batches(:validate)?$/, parser: json({ limit: '10mb' }) },
  { path: /\/logistics\/(goods-issues|shopfloor-receipts)$/, parser: json({ limit: '1mb' }) },
  { path: /\/inventory\/counts\/[^/]+\/lines$/, parser: json({ limit: '1mb' }) },
];

export function largeJson(request: Request, response: Response, next: NextFunction): void {
  const large = LARGE_JSON.find(({ path }) => path.test(request.path));
  if (large === undefined) next();
  else large.parser(request, response, next);
}

/** body-parser 가 오류에 붙이는 표시. http-errors 꼴이다. */
interface BodyParserError {
  type?: unknown;
  status?: unknown;
  limit?: unknown;
}

export function bodyParseError(error: unknown, _request: Request, _response: Response, next: NextFunction): void {
  const { type, status, limit } = (error ?? {}) as BodyParserError;
  // 해석기 오류가 아니거나 서버 쪽 사정(5xx)이면 손대지 않는다 — 응답 필터가 500 으로 다룬다.
  if (typeof type !== 'string' || typeof status !== 'number' || status >= 500) {
    next(error);
    return;
  }
  // 원문(`error.message`)은 싣지 않는다 — 보낸 본문 일부가 섞인다.
  next(new ContractException(status, [{ scope: 'screen', code: HttpStatus[status] ?? 'ERROR', message: messageFor(type, limit) }]));
}

function messageFor(type: string, limit: unknown): string {
  switch (type) {
    case 'entity.parse.failed':
      return '요청 본문이 JSON 객체 형식이 아닙니다. 올바른 JSON 객체로 보내세요.';
    case 'entity.too.large':
    case 'parameters.too.many': {
      const size = typeof limit === 'number' ? `(최대 ${Math.floor(limit / 1024)}kb)` : '';
      return `요청 본문이 너무 큽니다${size}. 본문을 줄이거나 나눠 보내세요.`;
    }
    case 'charset.unsupported':
      return '요청 본문의 문자 인코딩(charset)을 지원하지 않습니다. UTF-8 로 보내세요.';
    case 'encoding.unsupported':
      return '요청 본문의 압축 방식(Content-Encoding)을 지원하지 않습니다. 압축하지 않거나 gzip·deflate·br 중 하나로 보내세요.';
    default:
      return '요청 본문을 읽지 못했습니다. 본문과 Content-Type·Content-Length 헤더를 확인해 다시 보내세요.';
  }
}
