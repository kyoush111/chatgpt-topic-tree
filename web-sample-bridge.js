(() => {
  const key = "topic-tree-web-sample";
  function marker() {
    try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === "topicTreeArmWebSample") {
      try {
        sessionStorage.setItem(key, JSON.stringify({ id: message.conversationId, token: message.token, expires: message.expires }));
        reply({ armed: true });
      } catch { reply({ armed: false }); }
    }
    if (message?.type === "topicTreeStopWebSample" && marker()?.token === message.token) {
      sessionStorage.removeItem(key);
      window.postMessage({ type: "topicTreeEndWebObservation", token: message.token }, location.origin);
    }
  });

  addEventListener("message", (event) => {
    const input = event.data;
    if (event.source !== window || event.origin !== location.origin ||
      !["topicTreeWebPayload", "topicTreeWebIssue"].includes(input?.type)) return;
    const task = marker();
    if (!task || task.token !== input.token || task.expires <= Date.now()) return;
    const context = { conversationId: task.id, token: input.token };
    if (input.type === "topicTreeWebIssue") {
      void chrome.runtime.sendMessage({ ...context, type: "webSampleIssue",
        cursor: input.cursor, code: input.code, status: input.status, retryAfterMs: input.retryAfterMs }).catch(() => {});
      return;
    }
    void chrome.runtime.sendMessage({ ...context, type: "webSamplePayload",
      address: input.address, payload: input.payload, guided: Boolean(input.number) }).then((reply) => {
      if (input.number) window.postMessage({ type: "topicTreeWebPageAck", token: input.token,
        number: input.number, guidance: reply?.ok ? reply.data : null }, location.origin);
    }).catch(() => {});
  });
})();
