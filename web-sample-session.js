import "./shared-route.js";
import { createWebHistory } from "./web-sample.js";
import { getWebCheckpoint, getWebCheckpointCount, saveWebCheckpoint, saveWebSample } from "./store.js";
const { conversationIdForUrl } = globalThis.TopicTreeRoute;

const tasks = new Map();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentTask(id, message, sender) {
  const task = tasks.get(sender.tab.id);
  return task && task.id === id && task.token === message.token && Date.now() < task.expires ? task : null;
}

export function acceptWebPayload(id, message, sender) {
  const task = currentTask(id, message, sender);
  if (!task) return null;
  const operation = task.writes.then(async () => {
    if (task.finalizing || !currentTask(id, message, sender)) return null;
    try {
      if (typeof message.address !== "string" || new URL(message.address).origin !== task.origin) return null;
      const candidate = task.history.add(message.address, message.payload);
      const batch = task.history.pendingWrites();
      if (batch.reset || batch.pages.length) {
        await saveWebCheckpoint(id, batch);
        task.history.writesSaved(batch);
      }
      if (message.guided && task.history.nextCursor) task.guided = true;
      if (task.issue?.cursor !== task.history.nextCursor) task.issue = null;
      task.result = candidate ?? (batch.reset || task.history.nextCursor ? null : task.result);
      return { nextCursor: task.history.nextCursor };
    } catch (error) {
      task.result = null;
      task.problem = error?.name === "QuotaExceededError" ? "浏览器存储空间不足，无法保存下一页。" : error.message;
      return null;
    }
  });
  task.writes = operation.catch(() => {});
  return operation;
}

export function acceptWebIssue(id, message, sender) {
  const task = currentTask(id, message, sender);
  if (!task || message.cursor !== task.history?.nextCursor) return;
  const status = message.status;
  const seconds = Number.isFinite(message.retryAfterMs) ? Math.ceil(message.retryAfterMs / 1000) : 0;
  const descriptions = {
    timeout: "请求超时。",
    network: "网络请求失败。",
    format: "网页返回的数据不符合分页格式。",
    cursor: "上一页的分页标识缺失或重复。",
    http: status === 429 ? `触发 ChatGPT 限流。${seconds > 0 ? `请等约 ${seconds} 秒后继续。` : "请稍后继续。"}` :
      status === 401 || status === 403 ? `网页返回 HTTP ${status}，请检查 ChatGPT 登录状态后继续。` :
        Number.isInteger(status) && status >= 400 && status <= 599 ? `网页返回 HTTP ${status}。` : null,
  };
  const detail = descriptions[message.code];
  if (typeof detail === "string") task.issue = {
    cursor: message.cursor, message: `第 ${task.history.pages + 1} 页${detail}`,
  };
}

export function webSampleProgress(tabId, id) {
  const task = tasks.get(tabId);
  return task && task.id === id ? {
    pages: task.history?.pages ?? 0, checkingTail: Boolean(task.result), issue: task.issue?.message ?? null,
  } : null;
}

export async function collectWebSample(tab, id) {
  if (tasks.has(tab.id) || [...tasks.values()].some((task) => task.id === id)) {
    throw new Error("这条对话正在核验历史。");
  }
  const task = {
    id, token: crypto.randomUUID(), origin: new URL(tab.url).origin, expires: Date.now() + 65_000,
    history: null, result: null, problem: null, issue: null, writes: Promise.resolve(),
  };
  const detail = { conversationId: id, token: task.token, expires: task.expires };
  const send = (type) => chrome.tabs.sendMessage(tab.id, { ...detail, type }).catch(() => null);
  tasks.set(tab.id, task);
  try {
    task.history = createWebHistory(id, await getWebCheckpoint(id));
    const beforeReload = await send("topicTreeWebSampleEvidence");
    if (beforeReload?.generating) {
      throw new Error("请等当前回答结束，再核验网页历史。");
    }
    if (beforeReload?.draft) throw new Error("输入框里还有未发送的草稿。请先保存草稿，再核验网页历史。");
    if (!(await send("topicTreeArmWebSample"))?.armed) {
      throw new Error("网页采集还未连接。请刷新原对话，再点「核验网页历史」。");
    }
    await chrome.tabs.reload(tab.id);
    const waitForPageUntil = Date.now() + 6_000;
    let scrolling = false;
    let seekingTail = false;
    let matchingSince = null;
    let hint;
    while (Date.now() < task.expires) {
      const evidence = await send("topicTreeWebSampleEvidence");
      if (evidence) {
        if (evidence.conversationId !== id) throw new Error("核验期间切换了对话。");
        if (evidence.generating) throw new Error("核验期间又开始了回答，请完成后重试。");
        if (task.result) {
          const tail = task.result.archive.coverage.lastMessageId;
          if (evidence.anchors.includes(tail) && evidence.anchors.every((anchor) => task.result.ids.has(anchor))) {
            if (!matchingSince || matchingSince.result !== task.result) {
              matchingSince = { result: task.result, at: Date.now() };
            } else if (Date.now() - matchingSince.at >= 700) {
              const matched = task.result;
              await task.writes;
              if (matched !== task.result) continue;
              task.finalizing = true;
              return await saveWebSample(id, matched);
            }
          } else {
            matchingSince = null;
            hint = "网页末条消息与历史记录对不上。请切回想采集的分支后重试。";
            if (!seekingTail) seekingTail = Boolean((await send("topicTreeSeekWebTail"))?.started);
          }
        } else if (!task.result && !task.guided && !scrolling && Date.now() >= waitForPageUntil) {
          scrolling = Boolean((await send("topicTreeScrollWebSample"))?.started);
        }
      } else {
        matchingSince = null;
        const current = await chrome.tabs.get(tab.id).catch(() => null);
        if (!current || (current.url && conversationIdForUrl(current.url) !== id)) {
          throw new Error("核验期间切换或关闭了对话。");
        }
      }
      if (task.problem || task.issue) break;
      await wait(450);
    }
    if (task.result && !hint) hint = "网页缺少可比对的可见消息标识，无法核验当前分支。";
    await task.writes;
    const count = await getWebCheckpointCount(id);
    const stopped = task.problem ?? task.issue?.message ?? hint ?? (task.history.pages ?
      "本次核验达到时间上限，网页历史还未读到第一条。" : task.history.hint);
    const resume = count ? `已保存 ${count} 页。等连接恢复后可点「继续核验网页」。` : "";
    throw new Error(stopped + resume);
  } finally {
    tasks.delete(tab.id);
    await send("topicTreeStopWebSample");
  }
}
