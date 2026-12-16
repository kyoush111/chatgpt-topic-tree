(() => {
  const markerKey = "topic-tree-web-sample";
  let task;
  try { task = JSON.parse(sessionStorage.getItem(markerKey)); } catch { return; }
  if (!task || task.expires <= Date.now() || !location.pathname.split("/").includes(task.id)) return;
  const { id, token, expires } = task;
  const roots = new Set([`/backend-api/conversation/${id}`, `/backend-api/conversations/${id}`]);
  const nativeFetch = window.fetch;
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const requests = new WeakMap();
  const pagination = new AbortController();
  const waiting = new Map();
  let sequence = 0;
  let paging = false;

  function matches(address) {
    try {
      const url = new URL(address, location.href);
      return Date.now() < expires && url.origin === location.origin && roots.has(url.pathname.replace(/\/$/u, ""));
    } catch {
      return false;
    }
  }

  function send(address, payload, acknowledge = false) {
    if (!matches(address)) return null;
    const number = acknowledge ? ++sequence : 0;
    const reply = acknowledge ? new Promise((resolve) => {
      const timeout = setTimeout(() => settle(null), 10_000);
      function settle(data) {
        clearTimeout(timeout);
        waiting.delete(number);
        resolve(data);
      }
      waiting.set(number, settle);
    }) : null;
    window.postMessage({ type: "topicTreeWebPayload", token, address, payload, number }, location.origin);
    return reply;
  }

  function report(cursor, issue) {
    if (Date.now() < expires && !pagination.signal.aborted) {
      window.postMessage({ type: "topicTreeWebIssue", token, cursor, ...issue }, location.origin);
    }
  }

  function retryDelay(reply) {
    const header = reply.headers.get("Retry-After");
    if (!header) return reply.status === 429 ? 2_000 : 500;
    const seconds = Number(header);
    return Number.isFinite(seconds) ? Math.max(0, seconds * 1_000) : Math.max(0, Date.parse(header) - Date.now());
  }

  async function requestPage(template, url, cursor) {
    let issue;
    for (let attempt = 0; attempt < 2 && !pagination.signal.aborted; attempt += 1) {
      let delay = 500;
      const timeout = AbortSignal.timeout(12_000);
      try {
        // Preserve the browser's original same-origin request context.
        const next = new Request(url, template);
        const reply = await nativeFetch.call(window, next, {
          redirect: "error", signal: AbortSignal.any([pagination.signal, timeout]),
        });
        if (reply.ok) {
          if (!matches(reply.url) || new URL(reply.url).searchParams.get("before") !== cursor) return { issue: { code: "format" } };
          try {
            const data = await reply.json();
            if (!Array.isArray(data?.messages) || !data.messages.length) return { issue: { code: "format" } };
            return { address: reply.url, data };
          } catch (error) {
            if (timeout.aborted) throw error;
            return { issue: { code: "format" } };
          }
        }
        delay = retryDelay(reply);
        issue = { code: "http", status: reply.status, retryAfterMs: delay };
        if (reply.status !== 429 && reply.status < 500) break;
      } catch {
        issue = { code: timeout.aborted ? "timeout" : "network" };
      }
      if (attempt || !(delay <= 8_000) || Date.now() + delay >= expires || pagination.signal.aborted) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return { issue };
  }

  async function readEarlierPages(template, address, first) {
    const url = new URL(address);
    if (!template || paging || !url.pathname.startsWith("/backend-api/conversations/") ||
      ["before", "after", "cursor"].some((param) => url.searchParams.get(param)) ||
      !Array.isArray(first?.messages) || first.page_info?.has_next_page !== false ||
      first.page_info?.has_previous_page !== true) {
      send(address, first);
      return;
    }
    paging = true;
    const seen = new Set();
    let next = await send(address, first, true);
    while (next?.nextCursor && matches(url) && !pagination.signal.aborted) {
      const cursor = next.nextCursor;
      if (seen.has(cursor)) {
        report(cursor, { code: "cursor" });
        return;
      }
      seen.add(cursor);
      url.searchParams.set("before", cursor);
      const page = await requestPage(template, url, cursor);
      if (!page.data) {
        if (page.issue) report(cursor, page.issue);
        return;
      }
      next = await send(page.address, page.data, true);
    }
  }

  function watchedFetch(resource, init) {
    const response = nativeFetch.apply(this, arguments);
    const method = init?.method ?? resource?.method ?? "GET";
    const address = resource?.url ?? resource;
    if (String(method).toUpperCase() === "GET" && matches(address)) {
      let template;
      try { template = new Request(resource, init); } catch { /* Passive observation can still proceed. */ }
      void response.then((reply) => {
        if (reply.ok && matches(reply.url)) {
          const url = reply.url;
          void reply.clone().json().then((data) => readEarlierPages(template, url, data)).catch(() => {});
        }
      }).catch(() => {});
    }
    return response;
  }

  function watchedOpen(method, address) {
    requests.delete(this);
    if (typeof method === "string" && method.toUpperCase() === "GET" && matches(address)) requests.set(this, true);
    return nativeOpen.apply(this, arguments);
  }

  function watchedSend() {
    if (requests.has(this)) this.addEventListener("loadend", () => {
      if (this.status < 200 || this.status >= 300 || !matches(this.responseURL)) return;
      try {
        const data = this.responseType === "json" ? this.response :
          this.responseType === "" || this.responseType === "text" ? JSON.parse(this.responseText) : null;
        if (data) send(this.responseURL, data);
      } catch { /* Native app delivery is independent of observation. */ }
    }, { once: true });
    return nativeSend.apply(this, arguments);
  }

  function stop() {
    pagination.abort();
    for (const finish of waiting.values()) finish(null);
    if (window.fetch === watchedFetch) window.fetch = nativeFetch;
    if (XMLHttpRequest.prototype.open === watchedOpen) XMLHttpRequest.prototype.open = nativeOpen;
    if (XMLHttpRequest.prototype.send === watchedSend) XMLHttpRequest.prototype.send = nativeSend;
    removeEventListener("message", onMessage);
    clearTimeout(timer);
  }

  function onMessage(event) {
    if (event.source !== window || event.origin !== location.origin || event.data?.token !== token) return;
    if (event.data.type === "topicTreeEndWebObservation") stop();
    if (event.data.type === "topicTreeWebPageAck") waiting.get(event.data.number)?.(event.data.guidance);
  }

  window.fetch = watchedFetch;
  XMLHttpRequest.prototype.open = watchedOpen;
  XMLHttpRequest.prototype.send = watchedSend;
  addEventListener("message", onMessage);
  const timer = setTimeout(stop, Math.max(0, expires - Date.now()));
})();
