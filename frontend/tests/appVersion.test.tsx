import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf-8');

describe('제품 버전', () => {
  it('Gradle과 package.json, package-lock.json의 버전이 같다', () => {
    const { version } = JSON.parse(read('../package.json'));
    const lock = JSON.parse(read('../package-lock.json'));
    const gradle = [...read('../../build.gradle.kts').matchAll(/^\s*version = "(.+)"$/gm)].map((match) => match[1]);

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(gradle).toEqual([version]);
    expect([lock.version, lock.packages[''].version]).toEqual([version, version]);
  });
});
