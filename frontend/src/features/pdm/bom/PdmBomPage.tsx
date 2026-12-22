import React from 'react';
import { BomView } from '../bom-view';
import { PdmBomBrowser } from './PdmBomBrowser';

/**
 * 실제 D의 `BomView`를 컨테이너에 연결하는 한 줄. 통합 단계에서 D의 `bom-view/index.ts`가
 * `BomView`를 named export로 제공하면 이 화면이 그대로 동작한다. C의 단독 테스트는 이 파일을
 * 불러오지 않고 `PdmBomBrowser`에 테스트 전용 View를 주입한다.
 */
export const PdmBomPage: React.FC = () => <PdmBomBrowser View={BomView} />;

export default PdmBomPage;
