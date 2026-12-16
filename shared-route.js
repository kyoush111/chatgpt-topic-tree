(() => {
  const chatHosts = new Set(["chatgpt.com", "chat.openai.com"]);

  function conversationIdForUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !chatHosts.has(url.hostname)) return null;
      if (url.searchParams.get("temporary-chat") === "true") return null;
      return url.pathname.match(/^\/(?:g\/[^/]+\/)?c\/([a-zA-Z0-9_-]{8,128})\/?$/)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  globalThis.TopicTreeRoute = Object.freeze({ conversationIdForUrl });
})();
