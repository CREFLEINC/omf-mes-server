import { ServiceUnavailableException } from '@nestjs/common';
import formats from 'ajv-formats';
import { createReadStream, type ReadStream } from 'node:fs';
import { open, readFile, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { components } from '../../contracts/app';

type PopRelease = components['schemas']['PopRelease'];

export interface PopReleaseManifest extends PopRelease {
  fileName: string;
}

const BUILD_ID = /^[0-9A-Za-z._-]{1,64}$/;
const INSTALLER_FILE_NAME = /^omf-mes-pop-[0-9A-Za-z._-]{1,64}\.exe$/;
const SHA256 = /^[0-9a-f]{64}$/;
const { validate: isDateTime } = formats.get('date-time') as {
  validate: (value: string) => boolean;
};

export function popReleaseRoot(): string {
  const root = process.env.POP_RELEASE_STORAGE_ROOT;
  if (!root || !isAbsolute(root))
    throw new ServiceUnavailableException('POP 릴리스 저장 경로가 설정되지 않았습니다.');
  return root;
}

function isPopReleaseManifest(value: unknown): value is PopReleaseManifest {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 6) return false;

  const { buildId, versionName, sha256, sizeBytes, publishedAt, fileName } = value as Record<string, unknown>;
  return (
    typeof buildId === 'string' &&
    BUILD_ID.test(buildId) &&
    typeof versionName === 'string' &&
    typeof sha256 === 'string' &&
    SHA256.test(sha256) &&
    typeof sizeBytes === 'number' &&
    Number.isInteger(sizeBytes) &&
    sizeBytes >= 1 &&
    typeof publishedAt === 'string' &&
    isDateTime(publishedAt) &&
    typeof fileName === 'string' &&
    INSTALLER_FILE_NAME.test(fileName)
  );
}

export async function readLatestPopManifest(root = popReleaseRoot()): Promise<PopReleaseManifest | null> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ServiceUnavailableException('POP 릴리스 정보를 읽을 수 없습니다.');
  }

  if (!isPopReleaseManifest(value)) throw new ServiceUnavailableException('POP 릴리스 정보 형식이 잘못되었습니다.');

  const stats = await stat(join(root, value.fileName)).catch(() => undefined);
  if (!stats?.isFile() || stats.size !== value.sizeBytes)
    throw new ServiceUnavailableException('POP 설치 파일을 읽을 수 없습니다.');
  return value;
}

export async function openPopInstaller(
  manifest: PopReleaseManifest,
  root = popReleaseRoot(),
): Promise<{ stream: ReadStream; sizeBytes: number }> {
  const { fileName } = manifest;
  if (!INSTALLER_FILE_NAME.test(fileName)) throw new ServiceUnavailableException('POP 설치 파일 이름이 잘못되었습니다.');

  const path = join(root, fileName);
  let file: FileHandle | undefined;
  try {
    file = await open(path, 'r');
    const stats = await file.stat();
    if (!stats.isFile() || stats.size !== manifest.sizeBytes)
      throw new ServiceUnavailableException('POP 설치 파일을 읽을 수 없습니다.');
    // 크기와 스트림을 같은 열린 파일에서 얻어 올리는 중에 파일 이름이 바뀌어도 응답을 유지한다.
    return {
      stream: createReadStream(path, { fd: file, autoClose: true }),
      sizeBytes: stats.size,
    };
  } catch {
    await file?.close().catch(() => undefined);
    throw new ServiceUnavailableException('POP 설치 파일을 읽을 수 없습니다.');
  }
}
