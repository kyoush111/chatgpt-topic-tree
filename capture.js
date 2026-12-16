(() => {
  const { conversationIdForUrl } = globalThis.TopicTreeRoute;
  const legacyMessages = '[data-message-author-role="user"], [data-message-author-role="assistant"]';
  const transcriptRows = 'ol[data-conversation-transcript] > li[data-message-role]';
  const searchKeys = ["data-chatgpt-search-unit-key", "data-content-search-unit-key"];
  const searchMessages = searchKeys.flatMap((key) =>
    ["user", "assistant", "u", "a"].map((role) => `[${key}$=":${role}"]`)).join(", ");
  const messageSelector = [legacyMessages, transcriptRows, searchMessages].join(", ");
  const conversationArea = "main, [role=main], [data-app-action-timeline-scroll], ol[data-conversation-transcript]";
  const pairedTurn = "[data-content-search-turn-key], [data-turn-key]";
  const selectionId = "data-chatgpt-selection-message-id";
  const searchIds = "data-chatgpt-search-message-ids";
  const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id);
  const streaming = '[data-is-streaming="true"], [data-message-status="streaming"], .result-streaming';
  const stopControls = [
    '[data-testid="stop-button"]', '[data-testid="stop-generating-button"]',
    'button[aria-label="Stop generating"]', 'button[aria-label="Stop streaming"]',
    'form[data-chatgpt-composer] button[aria-label="Stop"]',
    'form[data-chatgpt-composer] button[aria-label="停止"]', 'button[aria-label="停止生成"]',
    'button[aria-label="停止响应"]',
  ].join(", ");
  const quietTime = 1_000;
  const sent = new Map();
  let conversationId = null;
  let enabled = false;
  let epoch = 0;
  let routeSettlesAt = 0;
  let staleAnchors = new Set();
  let lastAnchors = [];
  let pendingNavigation = null;
  let routeVersion = 0;
  let lastPrompt = null;
  let stableSince = 0;
  let timer = 0;
  let sending = false;
  let highlighted = null;
  let jumpSequence = 0;
  let searching = false;
  let historyScan = null;
  let webScroll = null;
  let historyMode = "manual";
  let autoHistory = false;
  let lastAutoCheck = -Infinity;

  function isShown(node) {
    if (node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    return node.getClientRects().length > 0 ||
      (getComputedStyle(node).display === "contents" && [...node.children].some(isShown));
  }

  function uniqueId(values) {
    const ids = new Set(values.filter(validId));
    return ids.size === 1 ? [...ids][0] : null;
  }

  function describeMessage(node) {
    if (node.matches(legacyMessages)) {
      const id = node.getAttribute("data-message-id") ??
        node.querySelector("[data-message-id]")?.getAttribute("data-message-id") ??
        node.closest("[data-message-id]")?.getAttribute("data-message-id");
      return { node, layout: "legacy", role: node.getAttribute("data-message-author-role"), id: validId(id) ? id : null };
    }
    if (node.matches(transcriptRows)) {
      return { node, layout: "transcript", role: node.getAttribute("data-message-role"), id: validId(node.id) ? node.id : null };
    }
    const suffix = searchKeys.map((key) => node.getAttribute(key)?.split(":").at(-1))
      .find((role) => ["user", "assistant", "u", "a"].includes(role));
    const role = suffix === "user" || suffix === "u" ? "user" : "assistant";
    const selectionIds = [...node.querySelectorAll(`[${selectionId}]`)]
      .filter(isShown).map((element) => element.getAttribute(selectionId));
    const searchOwner = node.hasAttribute(searchIds) ? node : node.querySelector(`[${searchIds}]`);
    const listedIds = searchOwner?.getAttribute(searchIds)?.trim().split(/\s+/u) ?? [];
    const id = uniqueId(selectionIds) ?? uniqueId(listedIds);
    return { node, layout: "search", role, id };
  }

  function visibleMessages() {
    return [...document.querySelectorAll(messageSelector)]
      .filter((node) => node.closest(conversationArea) &&
        !node.parentElement?.closest(messageSelector) && isShown(node))
      .map(describeMessage)
      .filter(({ role }) => role === "user" || role === "assistant");
  }

  function messageAnchors(messages) {
    return messages.map(({ id }) => id).filter(Boolean);
  }

  function messageBody({ node, layout, role, id }) {
    if (layout === "legacy") return node;
    if (role === "user") {
      return node.querySelector('[data-user-message-bubble], [data-message-content], .whitespace-pre-wrap') ??
        (layout === "transcript" ? node : null);
    }
    const selection = id ? node.querySelector(`[${selectionId}="${CSS.escape(id)}"]`) : null;
    return selection ?? node.querySelector('[data-markdown-text-style], [data-message-content]') ??
      (layout === "transcript" ? node : null);
  }

  function textForMessage(message) {
    const body = messageBody(message);
    if (!body) return "";
    if (message.layout === "transcript" && body === message.node) {
      const controls = "[data-message-attribution], [data-message-actions], [data-message-content-controls], [popover]";
      return [...body.childNodes].map((child) => {
        if (child.nodeType === Node.TEXT_NODE) return child.textContent.trim();
        return child instanceof HTMLElement && !child.matches(controls) && isShown(child) ? child.innerText.trim() : "";
      }).filter(Boolean).join("\n\n");
    }
    return (body.innerText ?? "").trim();
  }

  function turnContainer(node) {
    return node.closest(`${pairedTurn}, [data-turn], [data-testid^="conversation-turn-"], article`) ?? node;
  }

  function groupTurns(messages) {
    const turns = [];
    const paired = new Map();
    let previous = null;
    function makeTurn(container) {
      const index = container.getAttribute("data-testid")?.match(/^conversation-turn-(\d+)$/)?.[1];
      const turn = { container, question: null, questionId: null, answers: new Map(), pageOrder: index ? Number(index) : null };
      turns.push(turn);
      return turn;
    }

    for (const message of messages) {
      const { node, id, role } = message;
      const container = node.closest(pairedTurn);
      let turn;
      if (container) {
        if (!paired.has(container) || (role === "user" && paired.get(container).question)) {
          paired.set(container, makeTurn(container));
        }
        turn = paired.get(container);
        previous = null;
      } else {
        if (role === "user") previous = makeTurn(turnContainer(node));
        turn = previous;
      }
      if (!turn) continue;
      if (role === "user") {
        turn.question = message;
        turn.questionId = id;
      } else if (id) {
        turn.answers.set(id, message);
      }
    }
    if (!paired.size) return turns;

    // Some signed-in timelines render their turn containers in reverse DOM order.
    return turns.map((turn) => {
      const body = turn.question ? messageBody(turn.question) : null;
      const anchor = body?.getClientRects().length ? body : turn.container;
      return { turn, top: anchor.getBoundingClientRect().top };
    }).sort((left, right) => left.top - right.top).map(({ turn }) => turn);
  }

  function readAnswer(message) {
    const { node, layout } = message;
    if (layout === "transcript" && [null, "false"].includes(node.getAttribute("data-message-complete"))) return null;
    const container = turnContainer(node);
    if (container.matches(streaming) || [...container.querySelectorAll(streaming)].some(isShown)) return null;
    if (container.matches('[data-message-status="error"]') ||
      container.querySelector('[data-message-status="error"], [data-testid="stream-error"]')) return null;
    return textForMessage(message);
  }

  function readRound(group) {
    if (!group.questionId || !group.answers.size) return null;
    const question = textForMessage(group.question);
    const answerParts = [];
    let answerId;
    for (const [id, message] of group.answers) {
      const text = readAnswer(message);
      if (text === null) return null;
      if (text) {
        answerId = id;
        answerParts.push(text);
      }
    }
    if (!question || !answerId) return null;
    return {
      question: { id: group.questionId, text: question },
      answer: { id: answerId, text: answerParts.join("\n\n") },
      pageOrder: group.pageOrder,
    };
  }

  function sameRound(left, right) {
    return left?.question.id === right?.question.id && left?.question.text === right?.question.text &&
      left?.answer.id === right?.answer.id && left?.answer.text === right?.answer.text &&
      left?.pageOrder === right?.pageOrder;
  }

  function request(type, detail = {}) {
    return chrome.runtime.sendMessage({ type, conversationId, ...detail }).then((reply) => {
      if (!reply?.ok) throw new Error(reply?.error || "扩展连接暂时不可用。");
      return reply.data;
    });
  }

  function scheduleScan(delay = 180) {
    if (!enabled || timer) return;
    timer = setTimeout(() => {
      timer = 0;
      scan();
    }, delay);
  }

  const observer = new MutationObserver((records) => {
    const hasContentChanges = records.some(({ target, addedNodes }) => {
      const element = target instanceof Element ? target : target.parentElement;
      return element?.closest(`${conversationArea}, form`) || [...addedNodes].some((node) =>
        node instanceof Element && (node.matches(conversationArea) || node.querySelector(conversationArea)));
    });
    if (hasContentChanges) scheduleScan();
  });

  function setState(state) {
    if (state.epoch < epoch) return;
    historyMode = state.historyMode ?? "manual";
    const capturing = Boolean(state.enabled && !state.rebuilding);
    autoHistory = Boolean(capturing && !state.verified && historyMode !== "manual" && state.history?.status !== "partial");
    if (enabled === capturing && state.epoch === epoch) return;
    historyScan?.controller.abort();
    enabled = capturing;
    epoch = state.epoch;
    lastAutoCheck = -Infinity;
    sent.clear();
    lastPrompt = null;
    clearTimeout(timer);
    timer = 0;
    observer.disconnect();
    if (!enabled) {
      historyScan?.controller.abort();
      return;
    }
    const anchors = messageAnchors(visibleMessages());
    if (anchors.length && !anchors.some((id) => staleAnchors.has(id))) lastAnchors = anchors;
    observer.observe(document.body, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: [
        "class", "style", "id", "aria-hidden", "hidden", "data-testid", "data-message-id", "aria-label",
        "data-is-streaming", "data-message-status", "data-message-author-role",
        "data-message-role", "data-message-complete", "data-turn-key", "data-content-search-turn-key",
        "data-virtualized-turn-content", "data-user-message-bubble", "data-markdown-text-style",
        ...searchKeys, searchIds, selectionId,
      ],
    });
    scheduleScan();
  }

  function refreshRoute() {
    const next = conversationIdForUrl(location.href);
    if (next === conversationId) return;
    const version = ++routeVersion;
    if (lastAnchors.length) staleAnchors = new Set(lastAnchors);
    if (pendingNavigation?.from === conversationId && pendingNavigation.to === next) {
      for (const id of pendingNavigation.anchors) staleAnchors.add(id);
    }
    pendingNavigation = null;
    conversationId = next;
    lastAnchors = [];
    routeSettlesAt = performance.now() + 1_100;
    setState({ enabled: false, epoch: epoch + 1 });
    epoch = 0;
    if (!next) return;
    function syncState(attempts) {
      if (routeVersion !== version || conversationIdForUrl(location.href) !== next) return;
      void request("getCaptureState").then((state) => {
        if (routeVersion === version && conversationIdForUrl(location.href) === next) setState(state);
      }).catch(() => {
        if (attempts > 0) setTimeout(() => syncState(attempts - 1), 900);
      });
    }
    syncState(3);
  }

  function scan() {
    refreshRoute();
    if (!conversationId || !enabled || sending || searching || historyScan || webSampleActive()) return;
    const sinceRouteChange = routeSettlesAt - performance.now();
    if (sinceRouteChange > 0) {
      scheduleScan(sinceRouteChange + 20);
      return;
    }
    const nodes = visibleMessages();
    const anchors = messageAnchors(nodes);
    if (autoHistory && historyMode === "chronological") {
      maybeReadHistory(anchors, [...document.querySelectorAll(stopControls)].some(isShown));
      scheduleScan(2_000);
      return;
    }
    if (!anchors.length || anchors.every((id) => staleAnchors.has(id))) return;
    if (!anchors.some((id) => staleAnchors.has(id))) staleAnchors.clear();
    lastAnchors = anchors.filter((id) => !staleAnchors.has(id));

    const groups = groupTurns(nodes);
    const belongsHere = (group) => !staleAnchors.has(group.questionId) &&
      ![...group.answers.keys()].some((id) => staleAnchors.has(id));
    const lastGroup = groups.at(-1);
    const current = lastGroup && belongsHere(lastGroup) ? readRound(lastGroup) : null;
    const isGenerating = [...document.querySelectorAll(stopControls)].some(isShown);
    if (isGenerating || !sameRound(current, lastPrompt)) {
      lastPrompt = current;
      stableSince = performance.now();
    }
    const ready = groups.slice(0, -1).filter(belongsHere).map(readRound).filter(Boolean);
    if (current && !isGenerating) {
      const remaining = quietTime - (performance.now() - stableSince);
      if (remaining > 0) scheduleScan(remaining + 20);
      else ready.push(current);
    }
    const unseen = ready.filter((round) => !sameRound(sent.get(round.question.id), round));
    if (unseen.length) void sendRounds(unseen);
    if (autoHistory) {
      if (!unseen.length && sent.size && (!current || performance.now() - stableSince >= quietTime)) {
        maybeReadHistory(anchors, isGenerating);
      }
      scheduleScan(2_000);
    }
  }

  function webSampleActive(token) {
    try {
      const marker = JSON.parse(sessionStorage.getItem("topic-tree-web-sample"));
      return marker?.id === conversationId && (!token || marker.token === token) && Date.now() < marker.expires;
    } catch {
      return false;
    }
  }

  async function loadWebHistory(task) {
    const scroller = timelineScroller(visibleMessages());
    if (!scroller) return;
    const original = scroller.scrollTop;
    const height = scroller.scrollHeight;
    const reversed = getComputedStyle(scroller).flexDirection === "column-reverse";
    const newest = () => reversed ? 0 : Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    function interrupt() { task.interrupted = true; }
    addEventListener("wheel", interrupt, { passive: true });
    addEventListener("touchstart", interrupt, { passive: true });
    try {
      scroller.scrollTo({ top: newest(), behavior: "instant" });
      await jumpDelay(350);
      while (!task.interrupted && webScroll === task && webSampleActive(task.token) && scroller.isConnected) {
        const start = task.seekTail ? newest() : reversed ? Math.min(0, scroller.clientHeight - scroller.scrollHeight) : 0;
        scroller.scrollTo({ top: start, behavior: "instant" });
        await jumpDelay(400);
      }
    } finally {
      removeEventListener("wheel", interrupt);
      removeEventListener("touchstart", interrupt);
      if (!task.interrupted && scroller.isConnected) {
        scroller.scrollTo({ top: original + (reversed ? 0 : Math.max(0, scroller.scrollHeight - height)), behavior: "instant" });
      }
      if (webScroll === task) webScroll = null;
      scheduleScan();
    }
  }

  function maybeReadHistory(anchors, isGenerating) {
    if (isGenerating || !anchors.some((anchor) => !staleAnchors.has(anchor)) || document.visibilityState !== "visible" ||
      performance.now() - lastAutoCheck < 2_000) return;
    lastAutoCheck = performance.now();
    void readHistory({ requestId: crypto.randomUUID(), automatic: true })
      .catch(() => {}).finally(() => { if (autoHistory) scheduleScan(2_000); });
  }

  async function sendRounds(rounds, history = false) {
    sending = true;
    const id = conversationId;
    const token = epoch;
    let nextIndex = 0;
    let inserted = 0;
    try {
      while (nextIndex < rounds.length && enabled && epoch === token && id === conversationId &&
        conversationIdForUrl(location.href) === id) {
        const batch = [];
        let size = 0;
        while (nextIndex < rounds.length && batch.length < 12 && size < 450_000) {
          const round = rounds[nextIndex++];
          size += round.question.text.length + round.answer.text.length;
          batch.push(round);
        }
        const result = await request("captureRounds", {
          epoch: token, title: document.title, rounds: batch, history,
        });
        if (id !== conversationId || token !== epoch) break;
        if (!result.accepted) {
          setState(result.state);
          break;
        }
        inserted += result.inserted ?? 0;
        if (!history) for (const round of batch) sent.set(round.question.id, round);
      }
    } catch {
      if (history) return { inserted, error: true };
      scheduleScan(3_000);
    } finally {
      sending = false;
      scheduleScan();
    }
    return { inserted };
  }

  function sameText(value, signature) {
    const text = value.replace(/\s+/gu, " ").trim();
    return signature && text.length === signature.length &&
      text.startsWith(signature.start) && text.endsWith(signature.end);
  }

  function exactMessage(messages, target) {
    const forQuestion = target.role === "question";
    const direct = messages.find(({ id, role }) => forQuestion
      ? id === target.questionId && role === "user" : id === target.answerId && role === "assistant");
    if (direct) return direct;

    // Confirm a second identifier or the original position before using a text match.
    const matches = [];
    for (const group of groupTurns(messages)) {
      if (!group.question || !group.answers.size) continue;
      const sameQuestion = group.questionId === target.questionId;
      const sameAnswer = group.answers.has(target.answerId);
      const originalOrder = Number.isInteger(target.pageOrder) && group.pageOrder === target.pageOrder;
      if (!sameQuestion && !sameAnswer && !originalOrder) continue;
      const round = readRound(group);
      if (!round || !sameText(round.question.text, target.question) || !sameText(round.answer.text, target.answer)) continue;
      matches.push(forQuestion ? group.question : group.answers.get(round.answer.id));
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function focusMessage(match) {
    const element = match && [messageBody(match), match.node].find((node) =>
      node?.getClientRects().length && isShown(node));
    if (!element) return false;
    const scroller = timelineScroller([match]);
    const height = scroller?.clientHeight || innerHeight;
    const block = element.getBoundingClientRect().height > height * 0.8 ? "start" : "center";
    element.scrollIntoView({ block, behavior: "instant" });
    if (!element.isConnected || !element.getClientRects().length) return false;
    const target = element.getBoundingClientRect();
    const box = scroller && scroller !== document.scrollingElement ? scroller.getBoundingClientRect() : null;
    if (target.bottom <= Math.max(0, box?.top ?? 0) ||
       target.top >= Math.min(innerHeight, box?.bottom ?? innerHeight)) return false;
    if (highlighted) highlighted.classList.remove("topic-tree-message-highlight");
    highlighted = element;
    element.classList.add("topic-tree-message-highlight");
    setTimeout(() => {
      if (highlighted === element) {
        element.classList.remove("topic-tree-message-highlight");
        highlighted = null;
      }
    }, 2_600);
    return true;
  }

  function timelineScroller(messages) {
    for (let node = messages.at(-1)?.node; node; node = node.parentElement) {
      if (node.clientHeight && ["auto", "scroll", "overlay"].includes(getComputedStyle(node).overflowY) &&
        (node.scrollHeight > node.clientHeight || node.matches("[data-app-action-timeline-scroll]"))) return node;
    }
    return [...document.querySelectorAll("[data-app-action-timeline-scroll]")].find((node) =>
      node.clientHeight && isShown(node)) ?? document.scrollingElement;
  }

  const jumpDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function jumpTo(target) {
    if (!target || !validId(target.questionId) || !validId(target.answerId)) return { status: "unavailable" };
    const ticket = ++jumpSequence;
    historyScan?.controller.abort();
    const id = conversationId;
    let interrupted = false;
    const stopOnUserScroll = () => { interrupted = true; };
    const stillHere = () => ticket === jumpSequence && conversationIdForUrl(location.href) === id;
    searching = true;
    addEventListener("wheel", stopOnUserScroll, { passive: true });
    addEventListener("touchstart", stopOnUserScroll, { passive: true });
    let scroller;
    let initialOffset;
    let found = false;
    try {
      const initial = visibleMessages().filter(({ id: messageId }) => !staleAnchors.has(messageId));
      found = focusMessage(exactMessage(initial, target));
      if (found) return { status: "found" };
      scroller = timelineScroller(initial);
      if (!scroller) return { status: "unavailable" };
      initialOffset = scroller.scrollTop;
      const deadline = performance.now() + 66_000;
      const pageOrders = groupTurns(initial).map(({ pageOrder }) => pageOrder).filter(Number.isInteger);
      const newer = pageOrders.length && Number.isInteger(target.pageOrder) &&
        target.pageOrder > Math.max(...pageOrders);
      const first = newer ? 1 : -1;
      for (const direction of [first, -first]) {
        if (!stillHere() || interrupted) break;
        if (direction !== first) {
          scroller.scrollTop = initialOffset;
          await jumpDelay(140);
        }
        let lastProgress = performance.now();
        let lastExtent = scroller.scrollHeight;
        let lastAnchors = "";
        while (stillHere() && !interrupted && scroller.isConnected && performance.now() < deadline) {
          const messages = visibleMessages().filter(({ id: messageId }) => !staleAnchors.has(messageId));
          found = focusMessage(exactMessage(messages, target));
          if (found) return { status: "found" };

          const extent = scroller.scrollHeight;
          const anchors = messageAnchors(messages).join("|");
          const offset = scroller.scrollTop;
          scroller.scrollBy({ top: direction * Math.max(80, scroller.clientHeight * 0.8), behavior: "instant" });
          const moved = Math.abs(scroller.scrollTop - offset) > 0.5;
          if (moved || extent !== lastExtent || anchors !== lastAnchors) lastProgress = performance.now();
          if (!moved && performance.now() - lastProgress >= 7_000) break;
          lastExtent = extent;
          lastAnchors = anchors;
          await jumpDelay(moved ? 110 : 220);
        }
      }
      if (!stillHere() || interrupted) return { status: "cancelled" };
      return { status: performance.now() >= deadline ? "timeout" : "unavailable" };
    } finally {
      removeEventListener("wheel", stopOnUserScroll);
      removeEventListener("touchstart", stopOnUserScroll);
      if (ticket === jumpSequence) {
        if (!found && !interrupted && stillHere() && scroller?.isConnected && initialOffset !== undefined) {
          scroller.scrollTop = initialOffset;
        }
        searching = false;
        scheduleScan();
      }
    }
  }

  function mergeHistoryOrder(order, ids) {
    let next = order[0];
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      const id = ids[index];
      if (!order.includes(id)) {
        const before = next ? order.indexOf(next) : -1;
        order.splice(before < 0 ? order.length : before, 0, id);
      }
      next = id;
    }
  }

  function readHistoryRound(group, fragments) {
    const complete = readRound(group);
    const turn = group.container.getAttribute("data-content-search-turn-key") ??
      group.container.getAttribute("data-turn-key");
    if (!validId(turn)) return complete;
    if (!fragments.has(turn)) fragments.set(turn, { question: null, answers: new Map() });
    const fragment = fragments.get(turn);
    if (group.questionId) {
      if (fragment.question && fragment.question.id !== group.questionId) fragment.answers.clear();
      const text = textForMessage(group.question);
      if (text) fragment.question = { id: group.questionId, text };
    }
    for (const [id, message] of group.answers) {
      const text = readAnswer(message);
      if (text === null) return null;
      if (text) fragment.answers.set(id, { id, text });
    }
    if (complete) return complete;
    if (!fragment.question || fragment.answers.size !== 1) return null;
    return { question: fragment.question, answer: fragment.answers.values().next().value, pageOrder: group.pageOrder };
  }

  async function readHistory(message) {
    if (!enabled) return { status: "paused" };
    if (searching || historyScan) return { status: "busy" };
    if ([...document.querySelectorAll(stopControls)].some(isShown)) return { status: "generating" };
    const id = conversationId;
    const token = epoch;
    const controller = new AbortController();
    const task = { controller, requestId: message.requestId };
    historyScan = task;
    const stillHere = () => enabled && epoch === token && conversationIdForUrl(location.href) === id;
    const found = new Map();
    const persisted = new Set();
    const fragments = new Map();
    const order = [];
    let claimed = false;
    let inserted = 0;
    let movedByUser = false;
    const interrupt = () => {
      movedByUser = true;
      controller.abort();
    };
    addEventListener("wheel", interrupt, { passive: true });
    addEventListener("touchstart", interrupt, { passive: true });
    let scroller;
    let offset;
    let startingHeight;
    let reversed;
    let status = "stalled";
    let reported = -1;
    let checkpoint = null;
    let storageFailed = false;
    async function saveFound() {
      while (sending && stillHere()) await jumpDelay(100);
      if (!stillHere()) return false;
      const batch = order.filter((questionId) => found.has(questionId) && !persisted.has(questionId))
        .map((questionId) => found.get(questionId));
      if (!batch.length) return true;
      const result = await sendRounds(batch, true);
      inserted += result.inserted;
      if (result.error) return false;
      for (const { question } of batch) persisted.add(question.id);
      return true;
    }
    try {
      const claim = await request("claimHistory", { epoch: token, requestId: task.requestId, automatic: message.automatic === true });
      if (claim.status !== "claimed") {
        if (claim.status === "skip") autoHistory = false;
        return { status: claim.status };
      }
      claimed = true;
      if (!stillHere()) return { status: "changed" };
      const known = new Set(claim.knownIds);
      const initial = visibleMessages();
      scroller = timelineScroller(initial);
      if (!scroller) {
        status = "unavailable";
        return { status };
      }
      offset = scroller.scrollTop;
      startingHeight = scroller.scrollHeight;
      reversed = getComputedStyle(scroller).flexDirection === "column-reverse";
      const latest = reversed ? 0 : Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const saved = claim.checkpoint;
      if (saved?.reversed === reversed && Math.abs(saved.height - startingHeight) < scroller.clientHeight * 0.3) {
        scroller.scrollTo({ top: saved.top, behavior: "instant" });
        await jumpDelay(quietTime);
        if (!messageAnchors(visibleMessages()).includes(saved.anchor)) {
          scroller.scrollTo({ top: latest, behavior: "instant" });
        } else {
          // Re-scan overlap on the newer side of the last confirmed viewport.
          scroller.scrollBy({ top: scroller.clientHeight * 0.55, behavior: "instant" });
        }
      } else {
        scroller.scrollTo({ top: latest, behavior: "instant" });
      }
      let lastChange = performance.now();
      let lastSave = lastChange;
      let previousViewport = "";
      const deadline = lastChange + 120_000;
      // Let the current render finish before taking snapshots as older turns mount and unmount.
      await jumpDelay(quietTime);
      while (stillHere() && !controller.signal.aborted && scroller.isConnected) {
        if ([...document.querySelectorAll(stopControls)].some(isShown)) {
          status = "generating";
          break;
        }
        const messages = visibleMessages().filter(({ id: anchor }) => !staleAnchors.has(anchor));
        const groups = groupTurns(messages);
        const ids = [];
        for (const group of groups) {
          if (group.questionId) ids.push(group.questionId);
          if (known.has(group.questionId) || found.has(group.questionId)) continue;
          const round = readHistoryRound(group, fragments);
          if (round) {
            ids.push(round.question.id);
            if (!known.has(round.question.id)) found.set(round.question.id, round);
          }
        }
        mergeHistoryOrder(order, ids);
        const anchor = ids[0] ?? messageAnchors(messages)[0];
        if (anchor) checkpoint = { anchor, top: scroller.scrollTop, height: scroller.scrollHeight, reversed };
        if (reported !== found.size) {
          reported = found.size;
          void chrome.runtime.sendMessage({
            type: "topicTreeHistoryProgress", conversationId: id, requestId: task.requestId, found: reported,
          }).catch(() => {});
        }
        if (performance.now() - lastSave >= 8_000) {
          if (!await saveFound()) {
            storageFailed = true;
            status = "store-error";
            break;
          }
          const result = await request("checkpointHistory", { epoch: token, requestId: task.requestId, order, checkpoint });
          if (!result.saved) return { status: "changed" };
          lastSave = performance.now();
        }
        if (performance.now() >= deadline) { status = "limit"; break; }
        const before = scroller.scrollTop;
        const viewport = `${scroller.scrollHeight}|${messageAnchors(messages).join("|")}|${found.size}`;
        scroller.scrollBy({ top: -Math.max(65, scroller.clientHeight * 0.58), behavior: "instant" });
        const moved = scroller.scrollTop < before - 0.5;
        if (moved || viewport !== previousViewport) lastChange = performance.now();
        previousViewport = viewport;
        const atTop = reversed
          ? scroller.scrollTop <= scroller.clientHeight - scroller.scrollHeight + 2 : scroller.scrollTop <= 2;
        if (!moved && performance.now() - lastChange >= (atTop ? 7_500 : 2_200)) break;
        await jumpDelay(moved ? 160 : 250);
      }
      if (!stillHere()) return { status: "changed" };
      if (controller.signal.aborted) status = "cancelled";
      if (!storageFailed && !await saveFound()) {
        storageFailed = true;
        status = "store-error";
      }
      return { status, inserted };
    } catch (error) {
      status = "unavailable";
      throw error;
    } finally {
      removeEventListener("wheel", interrupt);
      removeEventListener("touchstart", interrupt);
      if (scroller?.isConnected && stillHere() && !searching && !movedByUser && offset !== undefined) {
        const adjustment = reversed ? 0 : Math.max(0, scroller.scrollHeight - startingHeight);
        scroller.scrollTo({ top: offset + adjustment, behavior: "instant" });
      }
      if (claimed && stillHere()) {
        const result = await request("finishHistory", {
          epoch: token, requestId: task.requestId, order, status, inserted,
          checkpoint: storageFailed ? null : checkpoint,
        })
          .catch(() => null);
        if (result?.saved) autoHistory = false;
      }
      if (historyScan === task) historyScan = null;
      scheduleScan();
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    refreshRoute();
    if (message?.type === "topicTreePing") {
      reply({ conversationId });
      return;
    }
    if (message?.conversationId !== conversationId || !conversationId) return;
    if (message.type === "topicTreeWebSampleEvidence") {
      const composer = document.querySelector("#prompt-textarea");
      reply({ conversationId, anchors: messageAnchors(visibleMessages()).filter((id) => !staleAnchors.has(id)),
        generating: [...document.querySelectorAll(stopControls)].some(isShown),
        draft: Boolean((composer?.value ?? composer?.textContent)?.trim()) });
    }
    if (["topicTreeScrollWebSample", "topicTreeSeekWebTail"].includes(message.type) && webSampleActive(message.token)) {
      const seekTail = message.type === "topicTreeSeekWebTail";
      if (!webScroll) {
        const task = { token: message.token, interrupted: false, seekTail };
        webScroll = task;
        void loadWebHistory(task).catch(() => { if (webScroll === task) webScroll = null; });
      } else if (seekTail) webScroll.seekTail = true;
      reply({ started: true });
    }
    if (message.type === "topicTreeStopWebSample") {
      if (webScroll?.token === message.token) webScroll = null;
      scheduleScan();
    }
    if (message.type === "topicTreeCaptureState") {
      setState(message.state);
      reply({ ready: true });
    }
    if (message.type === "topicTreeReadHistory") {
      void readHistory(message).then(reply, () => reply({ status: "unavailable" }));
      return true;
    }
    if (message.type === "topicTreeStopHistory") {
      if (historyScan?.requestId === message.requestId) historyScan.controller.abort();
      reply({ stopped: true });
    }
    if (message.type === "topicTreeJump") {
      void jumpTo(message.target).then(reply, () => reply({ status: "unavailable" }));
      return true;
    }
  });

  addEventListener("popstate", refreshRoute);
  window.navigation?.addEventListener("navigate", ({ destination }) => {
    const from = conversationIdForUrl(location.href);
    const to = conversationIdForUrl(destination.url);
    if (from && from !== to) {
      pendingNavigation = { from, to, anchors: messageAnchors(visibleMessages()) };
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    refreshRoute();
    scheduleScan();
  });
  document.addEventListener("scroll", (event) => {
    if (event.target === document || event.target instanceof Element && event.target.closest(conversationArea)) {
      scheduleScan();
    }
  }, { capture: true, passive: true });
  setInterval(refreshRoute, 700);
  refreshRoute();
})();
