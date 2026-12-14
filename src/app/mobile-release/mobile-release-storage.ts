import { ServiceUnavailableException } from '@nestjs/common';
import formats from 'ajv-formats';
import { createReadStream, type ReadStream } from 'node:fs';
import { open, readFile, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { components } from '../../contracts/app';

type MobileRelease = components['schemas']['MobileRelease'];

export interface MobileReleaseManifest extends MobileRelease {
  fileName: string;
}

const APK_FILE_NAME = /^omf-mes-mobile-\d+\.apk$/;
const SHA256 = /^[0-9a-f]{64}$/;
const { validate: isDateTime } = formats.get('date-time') as {
  validate: (value: string) => boolean;
};

export function mobileReleaseRoot(): string {
  const root = process.env.MOBILE_RELEASE_STORAGE_ROOT;
  if (!root || !isAbsolute(root))
    throw new ServiceUnavailableException('모바일 릴리스 저장 경로가 설정되지 않았습니다.');
  return root;
}

function isMobileReleaseManifest(value: unknown): value is MobileReleaseManifest {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 8) return false;

  const { versionCode, versionName, sha256, sizeBytes, required, minRequiredVersionCode, publishedAt, fileName } =
    value as Record<string, unknown>;
  return (
    typeof versionCode === 'number' &&
    Number.isInteger(versionCode) &&
    versionCode >= 1 &&
    typeof versionName === 'string' &&
    typeof sha256 === 'string' &&
    SHA256.test(sha256) &&
    typeof sizeBytes === 'number' &&
    Number.isInteger(sizeBytes) &&
    sizeBytes >= 1 &&
    typeof required === 'boolean' &&
    typeof minRequiredVersionCode === 'number' &&
    Number.isInteger(minRequiredVersionCode) &&
    minRequiredVersionCode >= 0 &&
    typeof publishedAt === 'string' &&
    isDateTime(publishedAt) &&
    typeof fileName === 'string' &&
    APK_FILE_NAME.test(fileName)
  );
}

export async function readLatestManifest(root = mobileReleaseRoot()): Promise<MobileReleaseManifest | null> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ServiceUnavailableException('모바일 릴리스 정보를 읽을 수 없습니다.');
  }

  if (!isMobileReleaseManifest(value))
    throw new ServiceUnavailableException('모바일 릴리스 정보 형식이 잘못되었습니다.');

  const stats = await stat(join(root, value.fileName)).catch(() => undefined);
  if (!stats?.isFile() || stats.size !== value.sizeBytes)
    throw new ServiceUnavailableException('모바일 릴리스 APK를 읽을 수 없습니다.');
  return value;
}

export async function openReleaseApk(
  manifest: MobileReleaseManifest,
  root = mobileReleaseRoot(),
): Promise<{ stream: ReadStream; sizeBytes: number }> {
  const { fileName } = manifest;
  if (!APK_FILE_NAME.test(fileName)) throw new ServiceUnavailableException('모바일 릴리스 파일 이름이 잘못되었습니다.');

  const path = join(root, fileName);
  let file: FileHandle | undefined;
  try {
    file = await open(path, 'r');
    const stats = await file.stat();
    if (!stats.isFile() || stats.size !== manifest.sizeBytes)
      throw new ServiceUnavailableException('모바일 릴리스 APK를 읽을 수 없습니다.');
    // 크기와 스트림을 같은 열린 파일에서 얻어 배포 중 파일 이름이 바뀌어도 응답을 유지한다.
    return {
      stream: createReadStream(path, { fd: file, autoClose: true }),
      sizeBytes: stats.size,
    };
  } catch {
    await file?.close().catch(() => undefined);
    throw new ServiceUnavailableException('모바일 릴리스 APK를 읽을 수 없습니다.');
  }
}
