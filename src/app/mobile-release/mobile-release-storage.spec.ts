import { ServiceUnavailableException } from '@nestjs/common';
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { openReleaseApk, readLatestManifest } from './mobile-release-storage';

const manifest = {
  versionCode: 2,
  versionName: '1.1.0',
  sha256: 'ab'.repeat(32),
  sizeBytes: 12,
  required: false,
  minRequiredVersionCode: 1,
  publishedAt: '2026-12-14T00:00:00Z',
  fileName: 'omf-mes-mobile-2.apk',
};

describe('모바일 릴리스 저장소', () => {
  let root: string;
  let latestPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mobile-release-storage-'));
    latestPath = join(root, 'latest.json');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('latest.json 이 없으면 null 을 반환한다', async () => {
    await expect(readLatestManifest(root)).resolves.toBeNull();
  });

  it('칸이 다 있으면 minRequiredVersionCode 를 포함해 그대로 읽는다', async () => {
    await writeFile(latestPath, JSON.stringify(manifest));
    await writeFile(join(root, manifest.fileName), Buffer.alloc(manifest.sizeBytes));

    await expect(readLatestManifest(root)).resolves.toEqual(manifest);
  });

  it('APK 가 없으면 latest 가 503 이다', async () => {
    await writeFile(latestPath, JSON.stringify(manifest));

    await expect(readLatestManifest(root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('APK 크기가 다르면 latest 가 503 이다', async () => {
    await writeFile(latestPath, JSON.stringify(manifest));
    await writeFile(join(root, manifest.fileName), Buffer.alloc(manifest.sizeBytes - 1));

    await expect(readLatestManifest(root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('APK 크기가 다르면 파일을 열 때 503 이다', async () => {
    await writeFile(join(root, manifest.fileName), Buffer.alloc(manifest.sizeBytes - 1));

    const opened = openReleaseApk(manifest, root).then(({ stream }) => {
      stream.destroy();
    });
    await expect(opened).rejects.toThrow(ServiceUnavailableException);
  });

  it('JSON 이 깨지면 503 이다', async () => {
    await writeFile(latestPath, '{');

    await expect(readLatestManifest(root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('fileName 에 경로 구분자가 있으면 503 이다', async () => {
    await writeFile(latestPath, JSON.stringify({ ...manifest, fileName: '../x.apk' }));

    await expect(readLatestManifest(root)).rejects.toThrow(ServiceUnavailableException);
  });

  it('sha256 이 대문자거나 64자가 아니면 503 이다', async () => {
    for (const sha256 of [manifest.sha256.toUpperCase(), manifest.sha256.slice(1)]) {
      await writeFile(latestPath, JSON.stringify({ ...manifest, sha256 }));

      await expect(readLatestManifest(root)).rejects.toThrow(ServiceUnavailableException);
    }
  });

  it('APK 를 연 뒤 latest.json 이 바뀌어도 연 파일을 끝까지 읽는다', async () => {
    const original = Buffer.from('original APK bytes');
    const originalPath = join(root, manifest.fileName);
    await writeFile(latestPath, JSON.stringify({ ...manifest, sizeBytes: original.length }));
    await writeFile(originalPath, original);
    const latest = await readLatestManifest(root);
    if (!latest) throw new Error('릴리스 정보를 읽지 못했습니다.');

    const { stream, sizeBytes } = await openReleaseApk(latest, root);
    try {
      const next = {
        ...manifest,
        versionCode: 3,
        fileName: 'omf-mes-mobile-3.apk',
      };
      const nextPath = join(root, 'next.json');
      await writeFile(join(root, next.fileName), 'new APK');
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
