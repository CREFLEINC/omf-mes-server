import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { Editability, ReferenceQuery, filter, referenceWhere } from '../../common/master';

// 현장 작업자 디렉터리는 한 공장 최대 500명을 한 장으로 읽는다.
const WORKER_DIRECTORY_MAX_SIZE = 500;

/** 계약 `Worker` 와 동형. */
interface WorkerView {
  workerId: number;
  workerNo: string;
  workerName: string;
  nameKo: string | null;
  nameVi: string | null;
  businessUnitId: number;
  plantId: number;
  departmentId: number | null;
  appUserId: number | null;
  statusCode: string;
  isActive: boolean;
}

type WorkerRow = Prisma.workerGetPayload<object>;

/**
 * ⛔ 계약이 못박았다 — 「기본 정보(코드·이름 원본)는 쓰기 경로가 없다. 전부 ERP 수신본이다
 * (W-06-06 §5-4). `editability.reason` 은 **항상** `RECEIVED_FROM_ERP` 로 고정한다.」
 *
 * 그래서 여기서는 참조를 세지 않는다. 세어봐야 판정이 바뀌지 않고, 「0이면 열린다」는
 * 잘못된 기대를 화면에 심는다.
 */
const WORKER_EDITABILITY: Editability = {
  codeEditable: false,
  reason: 'RECEIVED_FROM_ERP',
  referenceCount: null,
};

@Injectable()
export class WorkerService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    query: ReferenceQuery & {
      workerNo?: string;
      departmentId?: number;
      plantId?: number;
      businessUnitId?: number;
    },
  ): Promise<PagedResponse<WorkerView>> {
    const page = pageRequest(query, WORKER_DIRECTORY_MAX_SIZE);
    const where = referenceWhere(
      query,
      { code: 'worker_no', name: 'worker_name' },
      {
        ...filter('department_id', query.departmentId),
        ...filter('plant_id', query.plantId),
        ...filter('business_unit_id', query.businessUnitId),
        // `q` 는 부분 일치지만 `workerNo` 는 사번 자체다 — 정확히 맞는 것만 준다.
        ...(query.workerNo === undefined ? {} : { worker_no: query.workerNo }),
      },
    );
    const [rows, total] = await Promise.all([
      this.prisma.worker.findMany({
        where,
        orderBy: { worker_no: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.worker.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }

  async get(
    workerId: number,
  ): Promise<{ worker: WorkerView; editability: Editability; versionNo: number }> {
    const row = await this.prisma.worker.findUnique({ where: { worker_id: workerId } });
    if (!row) throw new NotFoundException('없는 작업자입니다.');
    return { worker: view(row), editability: WORKER_EDITABILITY, versionNo: row.version_no };
  }

  /**
   * 다국어 명칭만 고친다 — 원본 명칭(`worker_name`)은 건드리지 않는다.
   * QA #33·#34 가 「다국어 명칭 = MES 확장 속성」으로 확정했다(2026-08-30 되살림).
   */
  async updateNameTranslation(
    workerId: number,
    version: number,
    input: { nameKo?: string | null; nameVi?: string | null },
  ): Promise<{ worker: WorkerView; versionNo: number }> {
    const updated = await this.prisma.worker.updateMany({
      where: { worker_id: workerId, version_no: version },
      data: {
        ...(input.nameKo === undefined ? {} : { name_ko: input.nameKo }),
        ...(input.nameVi === undefined ? {} : { name_vi: input.nameVi }),
        version_no: { increment: 1 },
      },
    });
    await this.assertExists(workerId, updated.count);
    const { worker, versionNo } = await this.get(workerId);
    return { worker, versionNo };
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(workerId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.worker.findUnique({
      where: { worker_id: workerId },
      select: { worker_id: true },
    });
    if (!exists) throw new NotFoundException('없는 작업자입니다.');
    assertUpdated(0);
  }
}

function view(row: WorkerRow): WorkerView {
  return {
    workerId: Number(row.worker_id),
    workerNo: row.worker_no,
    workerName: row.worker_name,
    nameKo: row.name_ko,
    nameVi: row.name_vi,
    businessUnitId: Number(row.business_unit_id),
    plantId: Number(row.plant_id),
    departmentId: row.department_id === null ? null : Number(row.department_id),
    appUserId: row.app_user_id === null ? null : Number(row.app_user_id),
    statusCode: row.status_code,
    isActive: row.is_active,
  };
}
