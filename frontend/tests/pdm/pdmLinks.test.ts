import { describe, expect, it } from 'vitest';
import { bomUrl, documentUrl, ecnUrl, ecoUrl, ecrUrl, partUrl } from '../../src/features/pdm/common/pdmLinks';

describe('PDM 주소', () => {
  it.each([
    [partUrl('s', 'p'), '/pdm/parts?scope=s&part=p'],
    [partUrl('s', 'p', 'r'), '/pdm/parts?scope=s&part=p&revision=r'],
    [bomUrl('s', 'b', null), '/pdm/bom?scope=s&bom=b'],
    [bomUrl('s', 'b', 'r'), '/pdm/bom?scope=s&bom=b&bomRev=r'],
    [documentUrl('s', 'd', null), '/pdm/documents?scope=s&doc=d'],
    [documentUrl('s', 'd', 'r'), '/pdm/documents?scope=s&doc=d&docRev=r'],
    [ecrUrl('s', 'e'), '/pdm/ecr?scope=s&ecr=e'],
    [ecoUrl('s', 'e'), '/pdm/eco?scope=s&eco=e'],
    [ecoUrl('s'), '/pdm/eco?scope=s'],
    [ecnUrl('s', 'e'), '/pdm/ecn?scope=s&ecn=e'],
    [partUrl('범위 1', 'a&b', 'c=d'), '/pdm/parts?scope=%EB%B2%94%EC%9C%84%201&part=a%26b&revision=c%3Dd'],
  ])('%s', (actual, expected) => expect(actual).toBe(expected));
});
