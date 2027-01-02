// 两个页面共用。只在网页会话失效时跳转，乐动力的 401 仍由业务页面处理。原请求不重放。
globalThis.webFetch = async (path, options) => {
  const response = await fetch(path, options);
  if (response.status === 401 && response.headers?.get('X-Badminton-Login') === 'required') {
    globalThis.bookingAgent?.invalidate?.();
    location.replace('/login');
    throw new Error('请重新登录订场助手。');
  }
  return response;
};
if (globalThis.document?.querySelector?.('form[action="/logout"]')) {
  globalThis.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
}

// 两个聊天页共用。浏览器不能读取流时不定义 streamAgent，页面沿用原来的 JSON 请求。
if (typeof TextDecoder === 'function' && typeof AbortController === 'function' &&
    typeof Response === 'function' && 'body' in Response.prototype) {
  /**
   * 发送一次对话，返回服务端的最终结果。onEvent 收到的进度和文字只用于展示。
   * 抛出的错误带 lost 时，表示不知道服务端有没有处理完。带 status 时是服务端明确返回的错误。
   */
  globalThis.streamAgent = async (path, { messages, choice, headers, signal, onEvent }) => {
    const lost = text => Object.assign(new Error(text), { lost: true });
    let response;
    const payload = choice !== undefined ? { messages, choice } : { messages };
    try {
      response = await webFetch(path, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', ...headers },
        body: JSON.stringify(payload),
      });
    } catch {
      throw lost('请求失败，请检查服务和网络后重试。');
    }
    if (!response.ok || !/^text\/event-stream\b/i.test(response.headers.get('content-type') || '')) {
      // 出错时仍是 JSON。还没重启的旧服务会忽略 Accept，直接返回 JSON 结果。
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), { status: response.status });
      if (!body || typeof body !== 'object') throw lost('服务返回的内容无法识别，请刷新页面后重试。');
      return body;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let rest = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
        const blocks = rest.split('\n\n');
        rest = blocks.pop();
        for (const block of blocks) {
          const field = name => block.split('\n').find(line => line.startsWith(name + ': '))?.slice(name.length + 2);
          const event = field('event');
          const data = JSON.parse(field('data'));
          if (event === 'result') return data;
          if (event === 'error') throw Object.assign(new Error(data.error), { status: data.status });
          onEvent(event, data);
        }
      }
    } catch (error) {
      if (error.status) throw error;
    } finally {
      reader.cancel().catch(() => {});
    }
    throw lost('连接中断，没有收到完整回复。');
  };
}
