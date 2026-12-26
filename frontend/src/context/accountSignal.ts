const CHANNEL = 'plm_studio_account_change';

/**
 * 같은 브라우저의 다른 탭에 로그인 상태가 바뀌었을 수 있다고 알린다. 누구인지를 비롯해 아무 내용도 담지 않는다.
 * 쓸 수 없는 브라우저에서는 아무 일도 하지 않으므로, 받는 쪽은 신호가 없다고 계정이 그대로라고 보지 않는다.
 */
export function announceAccountChange(): void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(null);
    channel.close();
  } catch {
    // 알리지 못해도 로그인과 로그아웃은 끝난 일이다.
  }
}

export function onAccountChange(listener: () => void): () => void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = listener;
    return () => channel.close();
  } catch {
    return () => {};
  }
}
