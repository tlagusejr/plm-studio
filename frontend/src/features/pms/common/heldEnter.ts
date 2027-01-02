import type React from 'react';

/** Enter를 누르고 있어 되풀이되는 누름. 다른 버튼을 누른 뒤 초점이 옮겨 온 버튼을 이어서 누르지 않게 한다. */
export const ignoreHeldEnter = (e: React.KeyboardEvent) => {
  if (e.key === 'Enter' && e.repeat) e.preventDefault();
};
