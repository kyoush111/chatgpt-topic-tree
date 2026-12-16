import { hasId } from "./domain.js";
import { activeBranch, archiveFromMessages } from "./history-import.js";

const origins = new Set(["https://chatgpt.com", "https://chat.openai.com"]);

function fail(message) {
  throw new Error(message);
}

function sameMessage(left, right) {
  return left.id === right.id && JSON.stringify(left) === JSON.stringify(right);
}

function flatMessage(value) {
  const item = value?.message ?? value;
  if (!hasId(item?.id)) fail("历史页出现缺失的消息标识。");
  const role = item.author?.role;
  const hidden = Boolean(item.metadata?.is_visually_hidden_from_conversation);
  const userSystem = Boolean(item.metadata?.is_user_system_message);
  const text = (role === "user" || role === "assistant") && !hidden && !userSystem &&
    (!item.recipient || item.recipient === "all") && item.channel !== "analysis";
  const raw = item.content;
  return {
    id: item.id, author: { role }, recipient: item.recipient, channel: item.channel,
    metadata: { is_visually_hidden_from_conversation: hidden, is_user_system_message: userSystem },
    content: { content_type: raw?.content_type,
      parts: text && Array.isArray(raw?.parts) ? raw.parts.filter((part) => typeof part === "string") : undefined,
      text: text && typeof raw?.text === "string" ? raw.text : undefined },
  };
}

function addOlder(reversed, positions, older) {
  const next = positions.get(older.at(-1).id);
  const overlap = next === undefined ? 0 : reversed.length - next;
  const remaining = older.length - overlap;
  if (remaining < 0) fail("相邻历史页的消息顺序异常。");
  for (let i = 0; i < overlap; i += 1) {
    if (!sameMessage(older[remaining + i], reversed[reversed.length - 1 - i])) {
      fail("相邻历史页的消息对不上，请重新核验。");
    }
  }
  for (let i = remaining - 1; i >= 0; i -= 1) {
    const message = older[i];
    if (positions.has(message.id)) fail("历史页之间出现了重复或错位的消息，请重新核验。");
    positions.set(message.id, reversed.length);
    reversed.push(message);
  }
}

function sameHead(left, right) {
  return left && left.current === right.current && left.updated === right.updated &&
    JSON.stringify(left.page) === JSON.stringify(right.page) &&
    left.messages.length === right.messages.length && left.messages.every((item, index) => sameMessage(item, right.messages[index]));
}

export function createWebHistory(conversationId, saved = []) {
  let newest = null;
  let mapping = null;
  let olderPages = new Map();
  const previous = new Map(saved.map(({ cursor, entry }) => [cursor, entry]));
  let stored = new Set(previous.keys());
  let reset = false;
  let connected = [];
  let nextCursor = null;
  let hint = "网页还没有返回可核验的对话记录。请等页面加载后重试。";
  let pageCount = 0;

  function assemble() {
    if (mapping) return mapping;
    if (!newest) return null;
    let { page } = newest;
    const reversed = [...newest.messages].reverse();
    const positions = new Map(reversed.map(({ id }, index) => [id, index]));
    connected = [{ cursor: "", entry: newest }];
    nextCursor = null;
    const visited = new Set();
    pageCount = 1;
    while (page.has_previous_page) {
      const cursor = page.start_cursor;
      if (typeof cursor !== "string" || !cursor || visited.has(cursor)) fail("历史分页缺少有效的上一页标识。");
      visited.add(cursor);
      const older = olderPages.get(cursor);
      if (!older) {
        nextCursor = cursor;
        return null;
      }
      if (older.current && newest.current && older.current !== newest.current) {
        fail("补读时对话分支已切换，请重新核验。");
      }
      addOlder(reversed, positions, older.messages);
      connected.push({ cursor, entry: older });
      page = older.page;
      pageCount += 1;
    }
    if (!positions.has(newest.current)) {
      fail("历史分页缺少当前分支的末条消息。");
    }
    return { ...archiveFromMessages(reversed.reverse(), conversationId, newest.title), pages: pageCount };
  }

  return {
    get hint() { return hint; },
    get pages() { return pageCount; },
    get nextCursor() { return nextCursor; },
    pendingWrites() {
      return { reset, pages: connected.filter(({ cursor }) => !stored.has(cursor)) };
    },
    writesSaved(batch) {
      reset = false;
      for (const { cursor } of batch.pages) stored.add(cursor);
    },
    add(address, data) {
      const url = new URL(address);
      const route = url.pathname.match(/^\/backend-api\/(conversation|conversations)\/([\w-]+)\/?$/u);
      if (!origins.has(url.origin) || !route || route[2] !== conversationId || !data || typeof data !== "object") return null;
      const suppliedId = data.conversation_id ?? data.id;
      if (suppliedId != null && suppliedId !== conversationId) fail("网页返回了另一条对话，样本未保存。");
      if (url.searchParams.has("after")) return null;
      if (data.mapping && route[1] === "conversation" && !url.searchParams.has("before") &&
        !url.searchParams.has("num_turns") && !url.searchParams.has("cursor")) {
        const more = data.page_info?.has_previous_page || data.page_info?.has_next_page || data.has_more;
        if (more || Object.hasOwn(data.mapping, "paginated-root") || !hasId(data.current_node)) {
          hint = "网页只返回了局部消息树，仍缺少完整的历史起点。";
          return null;
        }
        const branch = activeBranch(data);
        if (!branch[0] || branch[0].message !== null || branch.some((node, index) =>
          index > 0 && !node.message)) fail("网页消息树缺少可核验的根节点或中间消息。");
        mapping = { ...archiveFromMessages(branch.map(({ message }) => message), conversationId, data.title), pages: 1 };
        return mapping;
      }

      const page = data.page_info;
      if (!Array.isArray(data.messages) || !data.messages.length ||
        typeof page?.has_previous_page !== "boolean" || typeof page.has_next_page !== "boolean") return null;
      const messages = data.messages.map(flatMessage);
      if (new Set(messages.map(({ id }) => id)).size !== messages.length) fail("历史页出现重复的消息标识。");
      const entry = {
        messages, current: data.current_node, title: data.title, updated: data.update_time ?? null,
        page: { has_previous_page: page.has_previous_page, has_next_page: page.has_next_page, start_cursor: page.start_cursor ?? null },
      };
      const before = url.searchParams.get("before");
      if (before) {
        if (!olderPages.has(before)) olderPages.set(before, entry);
      } else if (!page.has_next_page && hasId(entry.current)) {
        if (!sameHead(newest, entry)) {
          if (!newest && sameHead(previous.get(""), entry)) {
            olderPages = new Map([...previous, ...olderPages]);
          } else {
            if (newest || previous.size) olderPages = new Map();
            stored = new Set();
            reset = true;
          }
          newest = entry;
        }
      }
      hint = "历史还有分页未读到，网页尚未提供从第一条到末条的完整记录。";
      return assemble();
    },
  };
}
