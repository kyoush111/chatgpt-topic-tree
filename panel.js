import { DEFAULT_MODEL, MODEL_ORIGIN } from "./classifier.js";
import { LIMITS, RELATION_TYPES } from "./domain.js";
import { extractArchivedConversation } from "./history-import.js";
import { topicGraph } from "./topic-graph.js";

const byId = (id) => document.getElementById(id);
const content = byId("content");
const messageBox = byId("message");
const dialog = byId("settings-dialog");
const settingsError = byId("settings-error");
const settingsForm = byId("settings-form");
const keyInput = byId("api-key");
const modelInput = byId("model");
const parameters = new URLSearchParams(location.search);
const pinnedId = parameters.get("conversation");
const pinnedTab = Number(parameters.get("source"));
const wideMode = /^[a-zA-Z0-9_-]{8,128}$/.test(pinnedId ?? "") && Number.isSafeInteger(pinnedTab) && pinnedTab > 0;
if (wideMode) document.body.classList.add("wide-mode");

let panelWindowId;
let tabId;
let view;
let pageConnected = null;
let viewRequest = 0;
let refreshTimer = 0;
let messageTimer = 0;
let selectedTopic = null;
let section = "topics";
let graphState = { left: null, top: 0, scale: null };
let jumpTicket = 0;
let progressClock = null;
let historyTask = null;
let scanProgress = null;
let importingContext = null;
let verifyingContext = null;
const expanded = new Set();
const originalText = new Map();
let query = "";
const reviewDrafts = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, click, key) {
  const node = el("button", className, text);
  node.type = "button";
  if (key) node.dataset.focusKey = key;
  node.addEventListener("click", click);
  return node;
}

async function call(type, payload = {}) {
  const answer = await chrome.runtime.sendMessage({ type, ...payload });
  if (!answer?.ok) throw new Error(answer?.error || "扩展暂时无法连接，请重试。");
  return answer.data;
}

function liveContext() {
  return { conversationId: view?.conversationId, tabId };
}

function isCurrent(context) {
  return context.tabId === tabId && context.conversationId === view?.conversationId;
}

function callForRound(type, round, context, payload = {}) {
  return call(type, {
    ...context, questionId: round.questionId, revision: round.revision, ...payload,
  });
}

function showMessage(text, isError = false, persistent = false) {
  clearTimeout(messageTimer);
  messageBox.hidden = !text;
  messageBox.classList.toggle("error", isError);
  messageBox.textContent = text;
  if (text && !isError && !persistent) messageTimer = setTimeout(() => showMessage(""), 4_500);
}

function showError(error, context = liveContext()) {
  if (isCurrent(context)) showMessage(error.message || "操作未完成，请重试。", true);
}

function resetTopicView() {
  query = "";
  selectedTopic = null;
  section = "topics";
  graphState = { left: null, top: 0, scale: null };
  jumpTicket += 1;
  scanProgress = null;
  for (const state of [expanded, originalText, reviewDrafts]) state.clear();
  showMessage("");
}

async function refresh() {
  const ticket = ++viewRequest;
  const [tab] = wideMode ? [{ id: tabId ?? pinnedTab }] : await chrome.tabs.query({ active: true, windowId: panelWindowId });
  const next = await call("getView", { tabId: tab?.id, pinnedId: wideMode ? pinnedId : null });
  if (ticket !== viewRequest) return;
  const nextTabId = wideMode ? next.sourceTabId : tab?.id;
  if (next.conversationId !== view?.conversationId) resetTopicView();
  if (next.conversationId !== view?.conversationId || nextTabId !== tabId) pageConnected = null;
  view = next;
  tabId = nextTabId;
  render();

  if (view.conversationId && pageConnected !== true && Number.isInteger(tabId)) {
    const context = liveContext();
    const reply = await chrome.tabs.sendMessage(tabId, { type: "topicTreePing" }).catch(() => null);
    if (ticket !== viewRequest || !isCurrent(context)) return;
    pageConnected = reply?.conversationId === context.conversationId;
    render();
  }
}

function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = 0;
    void refresh().catch((error) => {
      content.setAttribute("aria-busy", "false");
      showError(error);
    });
  }, 90);
}

function notice(title, description, action) {
  const node = el("div", "notice");
  node.append(el("h2", "", title), el("p", "", description));
  if (action) node.append(action);
  return node;
}

async function setTracking(enabled, control) {
  const context = liveContext();
  control.disabled = true;
  showMessage("");
  try {
    const start = enabled && !view.rounds.length && !view.coverage && view.historyMode === "chronological";
    const state = await call("setCapture", { ...context, enabled });
    if (start && state.historyMode === "chronological" && state.enabled && isCurrent(context)) await organizeWeb();
    scheduleRefresh();
  } catch (error) {
    showError(error, context);
  } finally {
    control.disabled = false;
  }
}

function trackingButton(enabled) {
  const label = !enabled ? "暂停整理" : view.rounds.length ? "恢复整理" : "启用整理";
  const control = button(label, enabled ? "primary" : "secondary small", () => {
    void setTracking(enabled, control);
  }, "tracking");
  if (enabled || wideMode) control.disabled = !pageConnected;
  return control;
}

function conversationHeader() {
  const bar = el("div", "conversation");
  const title = (view.title || view.tabTitle).replace(/\s*[｜|–—-]\s*ChatGPT$/iu, "").trim() || "当前对话";
  const info = el("div");
  const heading = el("h2", "conversation-name", title);
  heading.title = title;
  info.append(heading);
  bar.append(info);
  const actions = el("div", "conversation-actions");
  if (wideMode && Number.isInteger(tabId)) {
    actions.append(button("返回对话", "secondary small", () => {
      void focusSource(tabId).catch(showError);
    }, "back-to-chat"));
  }
  if (view.enabled) actions.append(trackingButton(false));
  if (actions.childElementCount) bar.append(actions);
  return bar;
}

function historyModeControl() {
  const row = el("div", "history-mode");
  const label = el("label", "", "历史整理方式");
  label.htmlFor = "history-mode";
  const select = selectFrom([
    ["chronological", "核验后从头整理"],
    ["recent", "当前页优先，随后补读"],
    ["manual", "手动补读"],
  ], view.historyMode, async (mode) => {
    const context = liveContext();
    try {
      await call("setHistoryMode", { ...context, mode });
      scheduleRefresh();
    } catch (error) {
      showError(error, context);
    }
  });
  select.id = "history-mode";
  select.dataset.focusKey = "history-mode";
  select.disabled = !Number.isInteger(tabId) || view.rebuilding;
  row.append(label, select);
  return row;
}

function progressCard(counts, activity) {
  const total = view.rounds.length;
  const card = el("section", "progress-card");
  card.setAttribute("aria-label", "整理进度");
  const header = el("div", "progress-head");
  header.append(el("h3", "", "整理进度"));
  if (total) header.append(el("span", "progress-numbers", `已整理 ${counts.filed} / ${total} 轮`));
  card.append(header);
  if (total) {
    const meter = el("progress", "progress-meter");
    meter.max = total;
    meter.value = counts.filed;
    meter.setAttribute("aria-label", "已整理问答");
    card.append(meter);
  }
  const parts = [];
  if (counts.filed) parts.push(`${counts.filed} 轮已整理`);
  if (counts.analyzing) parts.push(`${counts.analyzing} 轮正在分析`);
  if (counts.queued) parts.push(`${counts.queued} 轮排队`);
  if (counts.retrying) parts.push(`${counts.retrying} 轮自动重试`);
  if (counts.review) parts.push(`${counts.review} 轮待确认`);
  if (counts.failed) parts.push(`${counts.failed} 轮处理失败`);
  if (parts.length) card.append(el("p", "progress-breakdown", parts.join(" · ")));

  if (view.coverage) {
    const { messageCount, roundCount, skippedQuestions } = view.coverage;
    const skipped = skippedQuestions ? ` · ${skippedQuestions} 个提问缺少完整文字问答` : "";
    card.append(el("p", "coverage-status",
      `历史分支已核验 · ${messageCount} 条消息 · ${roundCount} 轮文字问答${skipped}`));
    if (view.rebuilding && view.nodes.length) {
      card.append(el("p", "progress-phase", "正在从第一轮重建。新图完成前可继续查看旧图。"));
    }
  } else {
    const amount = total ? `已保存 ${total} 轮 · ` : "";
    card.append(el("p", "coverage-status", `${amount}对话历史尚未核验`));
  }

  const automatic = view.history?.status === "running" && view.history.expires > Date.now() && view.history.tabId === tabId;
  const history = historyTask && isCurrent(historyTask.context) ? historyTask : automatic
    ? { id: view.history.requestId, context: liveContext(), found: scanProgress?.id === view.history.requestId ? scanProgress.found : 0 }
    : null;
  let status;
  if (history) status = `正在补读历史 · 已找到 ${history.found} 轮新问答`;
  else if (!view.enabled) status = "整理已暂停";
  else if (!view.settings.hasKey) status = "等待配置 DeepSeek";
  else if (view.history?.status === "running" && view.history.expires > Date.now()) status = "另一标签页正在补读历史";
  else if (view.rebuilding && counts.failed) status = "从头整理遇到失败，请在「待确认」重试或手动归类。";
  else if (view.historyMode === "chronological" && !view.coverage) {
    status = view.history?.result === "limit" ? "补读已到时间上限，可接着补读或导入完整历史。" :
      "等待网页核验。也可导入完整历史，或切换到当前页优先。";
  }
  else if (activity?.kind === "hierarchy") status = "正在重整话题层级";
  else if (counts.analyzing) status = counts.analyzing === 1 ? "Ollama 筛选与 DeepSeek 归类中" : "正在批量向量化与归类";
  else if (counts.retrying) status = "等待自动重试";
  else if (counts.queued && counts.failed) status = "仍有问答排队。可在「待确认」查看失败原因。";
  else if (counts.queued) status = "等待开始分析";
  else if (view.rebuilding && counts.review) status = "请在「待确认」处理剩余问答，完成后会切换到新图。";
  else if (view.history?.result === "limit" && !view.coverage) status = "本次补读已到时间上限，可接着补读。";
  else if (!total) status = "等待捕获已完成的问答";
  if (status) {
    const phase = el("p", "progress-phase", status);
    if (!history && activity?.startedAt && view.enabled && (counts.analyzing || activity.kind === "hierarchy")) {
      const timer = el("span", "progress-time");
      progressClock = { timer, since: activity.startedAt };
      updateProgressClock();
      phase.append(timer);
    }
    card.append(phase);
  }
  if (view.enabled || total) card.append(historyModeControl());
  if (history || ((view.enabled || view.rebuilding) && Number.isInteger(tabId))) {
    const controls = el("div", "progress-actions");
    if (view.rebuilding) {
      controls.append(button("取消重建", "secondary small", () => void cancelRebuild(), "cancel-history-rebuild"));
    } else {
      const scan = button(history ? "停止补读" : view.history?.checkpoint ? "继续补读" : "补读历史",
        "secondary small", () => {
          if (history) void stopHistory(history);
          else void startHistory();
        }, "scan-history");
      scan.disabled = !history && !pageConnected;
      const importing = importingContext && isCurrent(importingContext);
      const importButton = button(importing ? "正在读取" : "导入完整历史", "secondary small",
        () => pickArchive("importVerifiedHistory"), "import-history");
      importButton.disabled = Boolean(importing);
      controls.append(scan, importButton);
    }
    card.append(controls);
  }
  return card;
}

import { libraryEntries } from "./store.js";
byId("library").onclick = async () => {
  const list = byId("book-list"), input = byId("filter-books");
  list.textContent = "正在读取本地记录…";
  input.value = "";
  byId("books").showModal();
  try {
    const entries = await libraryEntries();
    input.oninput = () => {
      list.replaceChildren();
      const word = input.value.trim().toLowerCase();
      for (const {id,title,topics} of entries) {
        const match = topics.find(t => t.toLowerCase().includes(word));
        if (!title.toLowerCase().includes(word) && !match) continue;
        const entry = button(title, "book", async () => {
          const url = "https://chatgpt.com/c/" + id;
          const [existing] = await chrome.tabs.query({url:url+"*"});
          if (existing && new URL(existing.url).pathname === "/c/"+id) await focusSource(existing.id);
          else await chrome.tabs.create({url});
          byId("books").close();
        });
        entry.append(el("small","muted",topics.length+" 个话题 · "+(match || topics[0] || "尚未归档")));
        list.append(entry);
      }
      if (!list.childElementCount) list.textContent = entries.length ? "没有匹配的对话" : "整理过的对话会保存在这里。";
    };
    input.oninput(); input.focus();
  } catch(e) {list.textContent=e.message;}
};
async function organizeWeb() {
  const context = liveContext();
  verifyingContext = context; showMessage(""); render();
  try {
    if (wideMode) await focusSource(context.tabId);
    const sample = await call("webOrganize",context);
    if (isCurrent(context)) showMessage("已核验 "+sample.roundCount+" 轮，正在按顺序整理。");
  } catch(e) {showError(e,context);}
  finally {
    if (verifyingContext === context) verifyingContext = null;
    scheduleRefresh();
  }
}
function webControl() {
  const busy = view.webProgress || (verifyingContext && isCurrent(verifyingContext));
  const box = el("div","web");
  if (busy) {
    const p = view.webProgress;
    box.append(el("span","",p?.issue || (p?.checkingTail ? "正在核对末条消息…" : "正在核验网页历史 · 已读取 "+(p?.pages || 0)+" 页")));
  } else {
    const start = button(view.webCheckpoint ? "继续核验并整理" : view.coverage ? "重新核验并重建" : "从网页核验并整理", "secondary small", () => {
      if (view.nodes.length && !confirm("将从第一轮重新调用模型，完成后替换当前树和手工归类，可能产生费用。继续吗？")) return;
      void organizeWeb();
    },"web-start");
    start.disabled = !pageConnected;
    box.append(start);
    if (view.webCheckpoint) box.append(el("small","muted","已保存 "+view.webCheckpoint+" 页"));
  }
  return box;
}
function studyBar() {
  const box = el("section","study-wrap"), row = el("div","study"), results = el("div","results");
  const input = el("input"); input.type="search"; input.placeholder="搜索话题、提问预览和摘要";
  input.setAttribute("aria-label",input.placeholder); input.dataset.focusKey="study-search"; input.value=query;
  const rounds = view.displayRounds ?? view.rounds;
  const topics = new Map(view.nodes.map(n=>[n.id,n]));
  const draw = () => {
    query=input.value; results.replaceChildren();
    const term=query.trim().toLowerCase(); if (!term) return;
    for(const n of topics.values()) {
      if ([n.title,...n.summary].join(" ").toLowerCase().includes(term))
        results.append(button(n.title,"book",()=>{query="";section="topics";revealTopic(n.id,true);}));
    }
    rounds.forEach((r,i)=>{
      if(!topics.has(r.topicId) || !(r.questionPreview+" "+r.summary).toLowerCase().includes(term))return;
      const item=el("div","round");
      item.append(el("small","muted","第 "+(i+1)+" 轮 · "+topics.get(r.topicId).title),el("p","question",r.questionPreview));
      roundBody(r,item);results.append(item);
    });
    if(!results.childElementCount) results.textContent="没有匹配项，请换个关键词。";
  };
  input.oninput=draw;draw();
  row.append(input,button("导出笔记","secondary small",()=>{
    const title=view.title || view.tabTitle || "对话笔记";
    const lines=["# "+title,"","https://chatgpt.com/c/"+view.conversationId,"","以下为当前已归档话题、摘要与提问预览。"];
    const seen=new Set();
    function visit(n,depth) {
      if(seen.has(n.id))return;seen.add(n.id);
      lines.push("","#".repeat(Math.min(6,depth+2))+" "+n.title,"",...n.summary,"");
      rounds.forEach((r,i)=>{if(r.topicId===n.id)lines.push("- 第 "+(i+1)+" 轮　"+r.questionPreview+(r.summary?" — "+r.summary:""));});
      for(const c of topics.values())if(c.parentId===n.id)visit(c,depth+1);
    }
    for(const n of topics.values())if(!topics.has(n.parentId))visit(n,0);
    for(const n of topics.values())visit(n,0);
    const a=el("a");a.href=URL.createObjectURL(new Blob([lines.join("\n")],{type:"text/markdown;charset=utf-8"}));
    a.download=title.replace(/[^\p{L}\p{N}_-]/gu,"_").slice(0,60)+"-话题笔记.md";a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  },"notes"));
  box.append(row,results);return box;
}

function pickArchive(command, method) {
  const context = liveContext();
  const input = el("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.multiple = true;
  input.addEventListener("change", () => void importArchive([...input.files], context, command, method), { once: true });
  input.click();
}

async function importArchive(files, context, command, method) {
  if (!files.length || !isCurrent(context)) return;
  importingContext = context;
  render();
  try {
    let archive = null;
    for (const file of files) {
      if (!isCurrent(context)) return;
      let data;
      try {
        data = JSON.parse((await file.text()).replace(/^\uFEFF/u, ""));
      } catch {
        throw new Error("无法读取这个 JSON。请解压 ChatGPT 导出包，再选择 conversations 开头的 JSON 文件。");
      }
      archive = extractArchivedConversation(data, context.conversationId);
      if (archive) break;
    }
    if (!archive) throw new Error("所选文件中没有当前对话。请打开对应的 ChatGPT 对话并选择包含它的导出文件。");
    if (!isCurrent(context)) return;
    const data = await call(command, { ...context, archive, method });
    if (isCurrent(context)) {
      showMessage("已核验导出分支，正在从第一轮整理。");
    }
  } catch (error) {
    showError(error, context);
  } finally {
    if (importingContext === context) importingContext = null;
    if (isCurrent(context)) scheduleRefresh();
  }
}

async function cancelRebuild() {
  const context = liveContext();
  try {
    await call("cancelVerifiedRebuild", context);
    if (isCurrent(context)) showMessage("已取消这次从头整理。");
    scheduleRefresh();
  } catch (error) {
    showError(error, context);
  }
}

async function stopHistory(task) {
  try {
    await chrome.tabs.sendMessage(task.context.tabId, {
      type: "topicTreeStopHistory", conversationId: task.context.conversationId, requestId: task.id,
    });
  } catch (error) {
    showError(error, task.context);
  }
}

async function startHistory() {
  const context = liveContext();
  if (historyTask && isCurrent(historyTask.context)) return;
  const task = { id: crypto.randomUUID(), context, found: 0 };
  historyTask = task;
  showMessage("");
  render();
  try {
    if (wideMode) await focusSource(context.tabId);
    const result = await chrome.tabs.sendMessage(context.tabId, {
      type: "topicTreeReadHistory", conversationId: context.conversationId,
      requestId: task.id,
    });
    if (!isCurrent(context) || historyTask !== task || result?.status === "changed") return;
    const inserted = result?.inserted ?? 0;
    const added = inserted ? `已补入 ${inserted} 轮问答。` : "";
    const messages = {
      stalled: added + "页面暂时没有加载更多历史。可用 ChatGPT 导出的文件核验完整历史。",
      cancelled: added || "已停止补读。",
      limit: added + "已达到本次补读时间上限。",
      generating: added + "请等 ChatGPT 回答完成后再补读。",
      paused: "请先启用整理。",
      busy: "原对话正在补读或定位消息，请稍后再试。",
      unavailable: "暂时无法读取 ChatGPT 的历史区域，可刷新原对话后再试。",
      "store-error": added + "部分历史未能保存，可再次补读。",
    };
    showMessage(messages[result?.status] || messages.unavailable, ["store-error", "unavailable"].includes(result?.status));
  } catch (error) {
    if (historyTask === task) showError(error, context);
  } finally {
    if (historyTask === task) historyTask = null;
    if (isCurrent(context)) {
      render();
      scheduleRefresh();
    }
  }
}

function updateProgressClock() {
  if (progressClock) progressClock.timer.textContent =
    ` · ${Math.max(0, Math.floor((Date.now() - progressClock.since) / 1_000))} 秒`;
}

async function focusSource(id) {
  const tab = await chrome.tabs.update(id, { active: true });
  if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
}

async function openWide() {
  const context = liveContext();
  if (!context.conversationId || !Number.isInteger(context.tabId)) return;
  const query = new URLSearchParams({
    source: String(context.tabId), conversation: context.conversationId, topic: selectedTopic ?? "",
  });
  try {
    await chrome.tabs.create({ url: `${chrome.runtime.getURL("panel.html")}?${query}`, windowId: panelWindowId });
  } catch (error) {
    showError(error, context);
  }
}

function makeTabs(count) {
  const nav = el("nav", "tabs");
  nav.setAttribute("aria-label", "整理视图");
  for (const [name, label] of [["topics", "话题"], ["review", count ? `待确认 ${count}` : "待确认"]]) {
    const control = button(label, "", () => {
      section = name;
      showMessage("");
      render();
    }, `tab-${name}`);
    control.setAttribute("aria-pressed", String(section === name));
    nav.append(control);
  }
  return nav;
}

function revealTopic(nodeId, throughRelation = false) {
  selectedTopic = nodeId;
  if (throughRelation) graphState.center = true;
  render();
  if (throughRelation) {
    const heading = byId("selected-topic-title");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "nearest" });
  }
}

async function reorganize() {
  const context = liveContext();
  try {
    await call("organize", context);
    if (isCurrent(context)) scheduleRefresh();
  } catch (error) {
    showError(error, context);
  }
}

function roundKey(round) {
  return `${round.questionId}-${round.revision}`;
}

async function loadOriginal(round, context) {
  const key = roundKey(round);
  if (originalText.has(key)) return;
  originalText.set(key, null);
  render();
  try {
    const original = await callForRound("readOriginal", round, context);
    if (isCurrent(context)) originalText.set(key, original);
  } catch (error) {
    if (isCurrent(context)) originalText.delete(key);
    showError(error, context);
  }
  if (isCurrent(context)) render();
}

async function jump(round, type) {
  const context = liveContext();
  const ticket = ++jumpTicket;
  const isLatest = () => ticket === jumpTicket && isCurrent(context);
  showMessage("正在加载对话历史并定位原消息…", false, true);
  try {
    const target = await callForRound("jump", round, context, { role: type });
    if (!isLatest()) return;
    if (wideMode) await focusSource(context.tabId);
    const result = await chrome.tabs.sendMessage(context.tabId, {
      type: "topicTreeJump", conversationId: context.conversationId, target,
    }).catch(() => { throw new Error("ChatGPT 页面连接已断开。刷新页面后再定位。"); });
    if (!isLatest()) return;
    if (result?.status === "found") showMessage(type === "question" ? "已定位到原提问。" : "已定位到原回答。");
    else if (result?.status === "cancelled") showMessage("");
    else if (result?.status === "timeout") showMessage("ChatGPT 加载历史超时。可以再次定位。", true);
    else showMessage("已查找当前分支的历史。请确认原回答是否在另一个分支或版本。", true);
  } catch (error) {
    if (isLatest()) showError(error, context);
  }
}

function roundBody(round, container) {
  const key = roundKey(round);
  const actions = el("div", "round-actions");
  const disclosure = button(expanded.has(key) ? "收起原文" : "查看原文", "text-button small", () => {
    if (expanded.has(key)) expanded.delete(key);
    else {
      expanded.add(key);
      void loadOriginal(round, liveContext());
    }
    render();
  }, `${key}-original`);
  disclosure.setAttribute("aria-expanded", String(expanded.has(key)));
  actions.append(
    button("定位提问", "text-button small", () => void jump(round, "question"), `${key}-question`),
    button("定位回答", "text-button small", () => void jump(round, "answer"), `${key}-answer`),
    disclosure,
  );
  container.append(actions);
  if (!expanded.has(key)) return;
  const raw = originalText.get(key);
  if (!raw) {
    container.append(el("p", "muted", originalText.has(key) ? "正在打开原文…" : "原文暂未读取，可收起后再试。"));
    return;
  }
  const list = el("dl", "original");
  list.append(el("dt", "", "提问"), el("dd", "", raw.question), el("dt", "", "回答"), el("dd", "", raw.answer));
  container.append(list);
}

function showRelations(topic, container) {
  const entries = view.relations.filter((relation) => relation.from === topic.id || relation.to === topic.id);
  if (!entries.length) return;
  const nodes = new Map(view.nodes.map((node) => [node.id, node]));
  const list = el("ul", "relations");
  for (const relation of entries) {
    const outgoing = relation.from === topic.id;
    const target = nodes.get(outgoing ? relation.to : relation.from);
    if (!target) continue;
    const kind = relation.type === "prerequisite"
      ? (outgoing ? "后续话题" : "前置话题")
      : RELATION_TYPES[relation.type];
    const edge = button("", "relation", () => revealTopic(target.id, true), `relation-${target.id}-${kind}`);
    edge.append(el("span", "relation-type", kind), el("span", "", target.title));
    const item = el("li");
    item.append(edge, el("p", "relation-reason", relation.reason));
    list.append(item);
  }
  container.append(el("h3", "", "跨话题关系"), list);
}

function topicDetail(topic) {
  const detail = el("section", "detail");
  const title = el("h2", "", topic.title);
  title.id = "selected-topic-title";
  title.tabIndex = -1;
  detail.setAttribute("aria-labelledby", title.id);
  const summary = el("ul", "topic-summary");
  summary.append(...topic.summary.map((sentence) => el("li", "", sentence)));
  const ancestry = [];
  const byTopic = new Map(view.nodes.map((node) => [node.id, node]));
  for (let parent = byTopic.get(topic.parentId); parent; parent = byTopic.get(parent.parentId)) ancestry.unshift(parent);
  if (ancestry.length) {
    const path = el("nav", "topic-path");
    path.setAttribute("aria-label", "上位话题");
    for (const ancestor of ancestry) {
      const link = button(ancestor.title, "topic-path-link", () => revealTopic(ancestor.id, true));
      path.append(link, el("span", "", "›"));
    }
    detail.append(path);
  }
  detail.append(title, summary);
  showRelations(topic, detail);

  const related = (view.displayRounds ?? view.rounds).filter((round) => round.status === "filed" && round.topicId === topic.id);
  if (related.length) {
    const list = el("ul", "rounds");
    for (const round of related) {
      const item = el("li", "round");
      item.append(el("p", "question", round.questionPreview));
      roundBody(round, item);
      list.append(item);
    }
    detail.append(el("h3", "", "问答"), list);
  }
  return detail;
}

function labeledControl(label, control, id, focusKey) {
  const heading = el("label", "", label);
  heading.htmlFor = id;
  control.id = id;
  control.dataset.focusKey = focusKey;
  return [heading, control];
}

function selectFrom(options, value, onChange) {
  const select = el("select");
  for (const [optionValue, label] of options) {
    const option = el("option", "", label);
    option.value = optionValue;
    select.append(option);
  }
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

function reviewForm(round, draft, host) {
  const key = roundKey(round);
  const form = el("form", "review-form");
  const choices = [...view.choices];
  const suggested = new Set(round.review?.candidateIds ?? []);
  choices.sort((left, right) => Number(suggested.has(right.id)) - Number(suggested.has(left.id)));
  const modes = choices.length ? [["assign", "归入已有话题"], ["create", "新建话题"]] : [["create", "新建话题"]];
  if (!choices.length) draft.mode = "create";
  const mode = selectFrom(modes, draft.mode, (value) => { draft.mode = value; render(); });
  form.append(...labeledControl("处理方式", mode, `mode-${key}`, `mode-${key}`));

  if (draft.mode === "assign") {
    if (!choices.some(({ id }) => id === draft.topicId)) draft.topicId = choices[0]?.id ?? "";
    const options = choices.map(({ id, title }) => [id, title + (suggested.has(id) ? "（候选）" : "")]);
    const select = selectFrom(options, draft.topicId, (value) => { draft.topicId = value; });
    form.append(...labeledControl("归入话题", select, `assign-${key}`, `assign-${key}`));
  } else {
    const input = el("input");
    input.required = true;
    input.maxLength = LIMITS.title;
    input.value = draft.title;
    input.addEventListener("input", () => { draft.title = input.value; });
    const parents = [["", "顶层话题"], ...choices.map(({ id, title }) => [id, title])];
    const parent = selectFrom(parents, draft.parentId, (value) => { draft.parentId = value; });
    form.append(
      ...labeledControl("新话题名称", input, `title-${key}`, `title-${key}`),
      ...labeledControl("父话题", parent, `parent-${key}`, `parent-${key}`),
    );
  }

  const save = el("button", "primary small", "确认归类");
  save.type = "submit";
  save.dataset.focusKey = `${key}-save`;
  const actions = el("div", "review-actions");
  actions.append(save, button("取消", "text-button small", () => {
    reviewDrafts.delete(key);
    render();
  }, `${key}-cancel`));
  form.append(actions);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const context = liveContext();
    save.disabled = true;
    const decision = draft.mode === "assign" ? { action: "assign", topicId: draft.topicId } : {
      action: "create", title: draft.title, parentId: draft.parentId || null, scope: "",
    };
    try {
      await callForRound("review", round, context, { decision });
      if (isCurrent(context)) {
        reviewDrafts.delete(key);
        showMessage("话题归类已保存。");
        scheduleRefresh();
      }
    } catch (error) {
      showError(error, context);
    } finally {
      save.disabled = false;
    }
  });
  host.append(form);
}

function reviewCard(round) {
  const failed = round.status === "failed";
  const key = roundKey(round);
  const card = el("article", failed ? "review-card failed" : "review-card");
  card.append(el("h2", "", round.questionPreview));
  const reason = round.error || round.review?.reason;
  if (reason) card.append(el("p", "reason", reason));
  roundBody(round, card);
  const actions = el("div", "review-actions");
  if (failed && view.enabled) {
    const retry = button("重试分析", "secondary small", async () => {
      const context = liveContext();
      retry.disabled = true;
      showMessage("");
      try {
        await callForRound("retry", round, context);
        scheduleRefresh();
      } catch (error) {
        showError(error, context);
      } finally {
        retry.disabled = false;
      }
    }, `${key}-retry`);
    actions.append(retry);
  }
  const draft = reviewDrafts.get(key);
  if (!draft) {
    actions.append(button(failed ? "手动归类" : "选择话题", "primary small", () => {
      reviewDrafts.set(key, {
        mode: view.choices.length ? "assign" : "create",
        topicId: round.review?.candidateIds?.[0] ?? "",
        title: round.review?.suggestedTitle ?? "",
        parentId: "",
      });
      render();
      byId(`mode-${key}`)?.focus();
    }, `${key}-review`));
  }
  if (actions.childElementCount) card.append(actions);
  if (draft) reviewForm(round, draft, card);
  return card;
}

function render() {
  content.setAttribute("aria-busy", "false");
  const focused = document.activeElement;
  const focusKey = content.contains(focused) ? focused.dataset?.focusKey : null;
  const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null;
  const nodes = [];
  progressClock = null;
  if (!view?.conversationId) {
    nodes.push(notice("打开一条 ChatGPT 对话", "进入一条已有对话，或在 ChatGPT 发出第一轮问答。"));
  } else {
    const counts = { filed: 0, queued: 0, analyzing: 0, retrying: 0, review: 0, failed: 0 };
    const activity = view.enabled ? view.activity : null;
    const analyzing = new Set(activity?.questionIds ?? []);
    for (const round of view.rounds) {
      const phase = round.status === "queued" && analyzing.has(round.questionId) ? "analyzing" :
        round.status === "queued" && round.retryAt ? "retrying" : round.status;
      counts[phase] += 1;
    }
    nodes.push(conversationHeader());
    
      const compact = view.nodes.length && !view.rebuilding && !view.webProgress && !verifyingContext;
      if (view.enabled && !view.rebuilding && Number.isInteger(tabId) && !compact) nodes.push(webControl());
      if (view.nodes.length) nodes.push(studyBar());
    if (compact) {
        const info = el("details","manage");
        info.open = Boolean(graphState.manage);
        info.ontoggle = () => { if(info.isConnected) graphState.manage = info.open; };
        const label = activity ? "正在整理" : counts.failed ? "有失败问答" : !view.enabled ? "已暂停" : "整理进度";
        info.append(el("summary","",label+" · "+counts.filed+" / "+view.rounds.length+" 轮 · "+view.nodes.length+" 个话题"+(view.coverage?"":" · 未核验")));
        if(view.enabled && Number.isInteger(tabId)) info.append(webControl());
        info.append(progressCard(counts, activity)); nodes.push(info);
      } else if (view.enabled || view.rounds.length) nodes.push(progressCard(counts, activity));
    if (wideMode && !Number.isInteger(tabId)) {
      nodes.push(notice("原对话标签页未打开", "在 Chrome 打开原 ChatGPT 对话后即可回跳原消息。"));
    }
    if (pageConnected === false) {
      nodes.push(notice("页面尚未连接", "刷新当前 ChatGPT 标签页后即可捕获问答或定位原消息。"));
    }
    if (!view.settings.hasKey) {
      nodes.push(notice("连接 DeepSeek", "保存 API 密钥后，可以为当前对话启用整理。",
        button("配置 DeepSeek", "primary", openSettings, "setup-settings")));
    } else if (!view.enabled) {
      nodes.push(notice(view.rounds.length ? "自动整理已暂停" : "整理当前对话",
        "Ollama 在本机筛选话题。默认先核验网页历史，再从第一轮整理。文字问答和话题摘要会发送给 DeepSeek，可能产生 API 费用。",
        trackingButton(true)));
      if (!view.rounds.length) nodes.push(historyModeControl());
    }
    if (view.rounds.length || view.enabled) {
      const review = view.rounds.filter((round) => ["review", "failed"].includes(round.status));
      nodes.push(makeTabs(review.length));
      if (section === "review") {
        nodes.push(...(review.length ? review.map(reviewCard) : [el("p", "empty", "没有待确认的问答。")]));
      } else if (view.nodes.length) {
        const selected = view.nodes.find((topic) => topic.id === selectedTopic) ??
          (wideMode ? view.nodes.find((topic) => topic.id === parameters.get("topic")) : undefined) ??
          view.nodes.find((topic) => topic.parentId === null) ?? view.nodes[0];
        selectedTopic = selected.id;
        const showOrganizer = view.enabled && view.settings.hasKey && view.hierarchyAvailable && !view.rebuilding;
        const hierarchyStatus = showOrganizer && (view.hierarchyError ??
          (!view.hierarchyReady ? "待整理概念层级" : ""));
        nodes.push(topicGraph({
          conversationId:view.conversationId, topics: view.nodes, relations: view.relations, conversationTitle: view.title || view.tabTitle,
          outline: view.outline,
          selected: selected.id, state: graphState, onSelect: revealTopic,
          onOrganize: showOrganizer ? () => void reorganize() : null,
          onWide: wideMode || !Number.isInteger(tabId) ? null : () => void openWide(),
          hierarchyStatus,
        }), topicDetail(selected));
      } else {
        const waitingForArchive = view.enabled && view.historyMode === "chronological" && !view.coverage;
        const empty = waitingForArchive ? "核验历史后，扩展会从第一轮开始整理。" :
          counts.queued || counts.analyzing || counts.retrying ? "正在整理问答，话题会在处理完成后显示。" :
          review.length ? "目前的问答可以在「待确认」中处理。" : "还没从当前页面捕获到完整的文字问答。";
        nodes.push(el("p", "empty", empty));
      }
    }
  }
  const keep = new Set(nodes);
  for (const node of [...content.children]) if (!keep.has(node)) node.remove();
  for (const [index, node] of nodes.entries()) {
    if (content.children[index] !== node) content.insertBefore(node, content.children[index] ?? null);
  }
  if (focusKey) {
    const restored = content.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
    restored?.focus({ preventScroll: true });
    if (selection && restored instanceof HTMLInputElement) restored.setSelectionRange(...selection);
  }
}

const localOrigin="http://localhost/*";
byId("probe").onclick=async()=>{
  const out=byId("probe-result");
  out.textContent="正在测试本机向量模型…";
  try{
    if(!await chrome.permissions.request({origins:[localOrigin]}))throw new Error("未授权本机连接");
    const result=await call("checkLocal");
    out.textContent="连接成功 · "+result.dimensions+" 维";
  }catch(e){out.textContent=e.message;}
};
function openSettings() {
  byId("origin").value=location.origin;
  byId("top-k").value=view?.settings?.topK??8;
  byId("probe-result").textContent="";
  if (dialog.open) return;
  const settings = view?.settings;
  keyInput.value = "";
  keyInput.placeholder = settings?.hasKey ? "密钥已保存，留空沿用" : "填入 DeepSeek API 密钥";
  modelInput.value = settings?.model ?? DEFAULT_MODEL;
  byId("remove-key").hidden = !settings?.hasKey;
  settingsError.hidden = true;
  dialog.showModal();
}

async function saveSettings(removeKey = false) {
  const save = byId("save-settings");
  const remove = byId("remove-key");
  save.disabled = true;
  remove.disabled = true;
  settingsError.hidden = true;
  try {
    if (!removeKey && !keyInput.value.trim() && !view?.settings.hasKey) {
      throw new Error("请填写 DeepSeek API 密钥。");
    }
    if (!removeKey && !(await chrome.permissions.request({ origins: [MODEL_ORIGIN,localOrigin] }))) {
      throw new Error("请允许扩展连接 DeepSeek 和本机 Ollama。");
    }
    await call("saveSettings", {
      topK:removeKey?8:Number(byId("top-k").value), apiKey: keyInput.value.trim(),
      model: removeKey ? view?.settings.model ?? DEFAULT_MODEL : modelInput.value.trim(),
      removeKey,
    });
    dialog.close();
    keyInput.value = "";
    showMessage(removeKey ? "API 密钥已移除。" : "模型设置已保存。");
    scheduleRefresh();
  } catch (error) {
    settingsError.textContent = error.message || "暂时无法保存模型设置。";
    settingsError.hidden = false;
  } finally {
    save.disabled = false;
    remove.disabled = false;
  }
}

byId("settings-button").addEventListener("click", openSettings);
byId("close-settings").addEventListener("click", () => dialog.close());
byId("remove-key").addEventListener("click", () => void saveSettings(true));
dialog.addEventListener("close", () => { keyInput.value = ""; });
settingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void saveSettings();
});

chrome.tabs.onActivated.addListener(({ windowId }) => {
  if (!wideMode && windowId === panelWindowId) scheduleRefresh();
});
chrome.tabs.onUpdated.addListener((updatedTabId, change) => {
  if ((updatedTabId === tabId || (wideMode && !tabId)) &&
    (change.url || change.status === "complete" || change.title)) {
    if (change.url || change.status === "complete") pageConnected = null;
    scheduleRefresh();
  }
});
chrome.tabs.onRemoved.addListener((closedTabId) => {
  if (closedTabId === tabId) scheduleRefresh();
});
chrome.runtime.onMessage.addListener((event, sender) => {
  if (sender.id === chrome.runtime.id && event?.type === "topicTreeHistoryProgress" &&
    sender.tab?.id === tabId && event.conversationId === view?.conversationId) {
    scanProgress = { id: event.requestId, found: event.found };
    if (historyTask?.id === event.requestId) historyTask.found = event.found;
    render();
  }
  if (sender.id === chrome.runtime.id && event?.type === "topicTreeViewChanged" &&
    (!event.conversationId || event.conversationId === view?.conversationId)) scheduleRefresh();
});
setInterval(updateProgressClock, 1_000);

try {
  panelWindowId = (await chrome.windows.getCurrent()).id;
  await refresh();
} catch (error) {
  content.setAttribute("aria-busy", "false");
  showError(error);
}

