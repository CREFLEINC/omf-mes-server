import { ServiceUnavailableException } from '@nestjs/common';
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { openPopInstaller, readLatestPopManifest } from './pop-release-storage';

const manifest = {
  buildId: 'main-a91cbe2e-261214',
  versionName: '0.1.0',
  sha256: 'ab'.repeat(32),
  sizeBytes: 12,
  publishedAt: '2026-12-15T00:00:00Z',
  fileName: 'omf-mes-pop-main-a91cbe2e-261214.exe',
};

describe('POP 릴리스 저장소', () => {
  let root: string;
  let latestPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'pop-release-storage-'));
    latestPath = join(root, 'latest.json');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeRelease(value: object, installerBytes = manifest.sizeBytes): Promise<void> {
    await writeFile(latestPath, JSON.stringify(value));
    await writeFile(join(root, manifest.fileName), Buffer.alloc(installerBytes));
  }

  it('latest.json 이 없으면 null 을 반환한다', async () => {
    await expect(readLatestPopManifest(root)).resolves.toBeNull();
  });

  it('칸이 다 있으면 그대로 읽는다', async () => {
    await writeRelease(manifest);

    await expect(readLatestPopManifest(root)).resolves.toEqual(manifest);
  });

  it('설치 파일이 없거나 크기가 다르면 503 이다', async () => {
    await writeFile(latestPath, JSON.stringify(manifest));
    await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);

    await writeFile(join(root, manifest.fileName), Buffer.alloc(manifest.sizeBytes - 1));
    await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);
    await expect(openPopInstaller(manifest, root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('JSON 이 깨지거나 칸이 남으면 503 이다', async () => {
    await writeFile(latestPath, '{');
    await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);

    await writeRelease({ ...manifest, required: true });
    await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('fileName 이 설치 파일 이름 꼴이 아니면 파일이 있어도 503 이다', async () => {
    for (const fileName of ['latest.json', 'omf-mes-pop-x.apk', 'other.exe']) {
      await writeFile(join(root, fileName), Buffer.alloc(manifest.sizeBytes));
      await writeFile(latestPath, JSON.stringify({ ...manifest, fileName }));

      await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);
    }
  });

  it('buildId 에 허용하지 않는 글자가 있거나 비면 503 이다', async () => {
    for (const buildId of ['', 'main a91cbe2e', 'main/a91cbe2e', 'x'.repeat(65)]) {
      await writeRelease({ ...manifest, buildId });

      await expect(readLatestPopManifest(root)).rejects.toThrow(ServiceUnavailableException);
    }
  });

  it('설치 파일을 연 뒤 새 판이 올라와도 연 파일을 끝까지 읽는다', async () => {
    const original = Buffer.from('original installer bytes');
    const originalPath = join(root, manifest.fileName);
    await writeFile(latestPath, JSON.stringify({ ...manifest, sizeBytes: original.length }));
    await writeFile(originalPath, original);
    const latest = await readLatestPopManifest(root);
    if (!latest) throw new Error('릴리스 정보를 읽지 못했습니다.');

    const { stream, sizeBytes } = await openPopInstaller(latest, root);
    try {
      const next = { ...manifest, buildId: 'main-b0000000-261215', fileName: 'omf-mes-pop-main-b0000000-261215.exe' };
      const nextPath = join(root, 'next.json');
      await writeFile(join(root, next.fileName), 'new installer');
      await writeFile(nextPath, JSON.stringify(next));
      await rename(nextPath, latestPath);
      await unlink(originalPath);

      expect(sizeBytes).toBe(original.length);
      await expect(buffer(stream)).resolves.toEqual(original);
    } finally {
      stream.destroy();
    }
  });
});
