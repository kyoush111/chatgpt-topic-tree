import "./shared-route.js";
import { allTopicsProvider } from "./candidates.js";
import { classifyBatch, classifyTurn, organizeTopics, MODEL_ORIGIN } from "./classifier.js";
import { hasId } from "./domain.js";
import { acceptWebIssue, acceptWebPayload, collectWebSample, webSampleProgress } from "./web-sample-session.js";
import {
  embedRound, embeddingDecision, embeddingHierarchy, EMBEDDING_ORIGIN, EXPERIMENT_MODES, installedEmbedding, rankTopics,
} from "./embedding.js";
import {
  cancelVerifiedRebuild, captureRounds, claimHistory, completeJob, enabledConversationIds, experimentList,
  experimentReport, fileRoundManually, finishExperiment,
  getCaptureState, getEmbeddingSettings, getJumpTarget, getOriginal, getView, getWebCheckpointCount, getWebSample, importVerifiedHistory, nextJob,
  requestHierarchy, retryRound, recordExperimentAttempt, saveEmbeddingSettings, saveHistory, setCaptureEnabled,
  setHistoryMode, startExperiment, updateSettings,
} from "./store.js";

const { conversationIdForUrl } = globalThis.TopicTreeRoute;
const panelUrl = chrome.runtime.getURL("panel.html");
const resumeAlarm = "resume-queued-topic-analysis";
const candidateProvider = allTopicsProvider;
const running = new Map();
const rerun = new Set();
const wakeTimers = new Map();
const activity = new Map();

function notify(conversationId = null) {
  void chrome.runtime.sendMessage({ type: "topicTreeViewChanged", conversationId }).catch(() => {});
}

function kick(conversationId) {
  if (running.has(conversationId)) {
    rerun.add(conversationId);
    return;
  }
  cancelWake(conversationId);
  const controller = new AbortController();
  running.set(conversationId, controller);
  void processQueue(conversationId, controller.signal)
    .catch((error) => console.warn("Topic Tree queue:", error.name))
    .finally(() => {
      running.delete(conversationId);
      if (rerun.delete(conversationId)) kick(conversationId);
    });
}

async function protectQueue(when = Date.now() + 60_000) {
  const alarm = await chrome.alarms.get(resumeAlarm);
  if (!alarm || when < alarm.scheduledTime) {
    await chrome.alarms.create(resumeAlarm, { when });
  }
}

function cancelWake(id) {
  clearTimeout(wakeTimers.get(id));
  wakeTimers.delete(id);
}

async function wakeLater(id, time) {
  const delay = Math.max(0, time - Date.now());
  wakeTimers.set(id, setTimeout(() => kick(id), Math.min(delay, 2_147_000_000)));
  await protectQueue(Math.max(time, Date.now() + 30_000));
}

async function processQueue(id, signal) {
  let verifiedEmbedding = false;
  while (!signal.aborted) {
    const job = await nextJob(id);
    if (!job || signal.aborted) return;
    if (job.wakeAt) {
      await wakeLater(id, job.wakeAt);
      return;
    }
    if (job.kind === "finish-experiment") {
      await finishExperiment(id, job.status);
      notify(job.experimentSource);
      return;
    }
    await protectQueue();
    if (signal.aborted) return;

    activity.set(id, {
      kind: job.kind, startedAt: Date.now(),
      questionIds: job.kind === "round" ? job.entries.map(({ round }) => round.questionId) : [],
      method: job.experiment?.method,
    });
    const sourceId = job.experimentSource ?? id;
    const attempt = job.experimentSource ? {
      id: crypto.randomUUID(), runId: id, startedAt: Date.now(),
      phase: job.kind === "round" ? "classification" : "hierarchy",
      roundId: job.round?.questionId ?? null, repair: job.round?.failure?.code === "format",
    } : null;
    const observe = attempt ? {
      async start(request) {
        attempt.request = request;
        if (!await recordExperimentAttempt(id, job, attempt, true)) {
          delete attempt.request;
          throw new Error("采集已结束。");
        }
      },
      async respond(response) {
        attempt.response = response;
        await recordExperimentAttempt(id, job, attempt);
      },
    } : undefined;
    const embeddingObserver = job.experiment?.embedding ? {
      async start(request) {
        attempt.embedding = { request };
        if (!await recordExperimentAttempt(id, job, attempt, true)) {
          delete attempt.embedding;
          throw new Error("采集已结束。");
        }
      },
      async respond(response) {
        attempt.embedding.response = response;
        await recordExperimentAttempt(id, job, attempt);
      },
    } : undefined;
    notify(sourceId);
    try {
      let outcome;
      try {
        const mode = job.experiment?.method;
        if (mode !== "embedding-only" && !(await chrome.permissions.contains({ origins: [MODEL_ORIGIN] }))) {
          throw Object.assign(new Error("请在模型设置中重新允许访问 DeepSeek。"), { code: "settings" });
        }
        const embedding = job.experiment?.embedding;
        if (embedding && !verifiedEmbedding) {
          const installed = await embeddingConnection(embedding.model, signal);
          if (installed.digest !== embedding.digest) {
            throw Object.assign(new Error("Ollama 模型版本发生变化，请用同一个模型重新采集。"), { code: "settings" });
          }
          verifiedEmbedding = true;
        }
        if (job.kind === "hierarchy" && mode === "embedding-only") {
          outcome = { hierarchy: embeddingHierarchy(job.profiles, embedding.parentThreshold) };
        } else if (job.kind === "hierarchy") {
          outcome = { hierarchy: await organizeTopics({
            topics: job.tree.nodes.filter((node) => node.active),
            title: job.title, questions: job.questions, relations: job.tree.relations,
            settings: job.settings, signal, observe,
          }) };
        } else {
          outcome = await analyzeRound(job, signal, observe, embeddingObserver, attempt);
        }
      } catch (error) {
        outcome = { failure: {
          code: signal.aborted ? "interrupted" : error.code ?? "input",
          message: error.message || "本轮分析未完成，可手动归类。",
          retryAfter: error.retryAfter,
        } };
      }
      if ((!signal.aborted || attempt) && await completeJob(id, job, outcome, attempt) &&
        job.kind === "round" && job.rebuilding) {
        const state = await getCaptureState(id);
        if (!state.rebuilding) void updateCaptureTabs(id, state).catch(() => {});
      }
    } finally {
      activity.delete(id);
      notify(sourceId);
    }
  }
}

async function analyzeRound(job, signal, observe, embeddingObserver, attempt) {
  const mode = job.experiment?.method;
  const embedding = job.experiment?.embedding;
  const vector = embedding ? await embedRound(job.raw, embedding, signal, embeddingObserver) : null;
  const ranking = vector ? rankTopics(vector, job.profiles) : null;
  if (ranking) {
    attempt.embedding.ranking = ranking.map(({ id, score }) => ({ id, score }));
  }
  if (mode === "embedding-only") {
    return { vector, decision: embeddingDecision(ranking, embedding.assignThreshold, job.round.sequence) };
  }
  const available = await candidateProvider.getCandidates({
    raw: job.raw, topics: job.tree.nodes, relations: job.tree.relations,
  });
  const byId = ranking ? new Map(available.map((topic) => [topic.id, topic])) : null;
  const selected = ranking ? new Set(ranking.slice(0, embedding.topK).map(({ id }) => id)) : null;
  const candidates = selected ? [...selected].map((id) => byId.get(id)).filter(Boolean).map((topic) => ({
    ...topic, parentId: selected.has(topic.parentId) ? topic.parentId : null,
    relations: topic.relations.filter(({ targetId }) => selected.has(targetId)),
  })) : available;
  signal.throwIfAborted();
  const parameters = { candidates, settings: job.settings, signal };
  const outcome = job.entries.length > 1
    ? await classifyBatch({ ...parameters, entries: job.entries })
    : await classifyTurn({
      ...parameters, raw: job.raw, previous: job.previous, observe, repair: job.round.failure?.code === "format",
    });
  outcome.stats.candidateProvider = job.experiment?.candidateProvider ?? candidateProvider.name;
  return { ...outcome, vector };
}

async function embeddingConnection(model, signal = AbortSignal.timeout(35_000)) {
  if (!(await chrome.permissions.contains({ origins: [EMBEDDING_ORIGIN] }))) {
    throw Object.assign(new Error("请在 Ollama 设置中点击「测试 Ollama 连接」，允许扩展访问本机。"), { code: "settings" });
  }
  return installedEmbedding(model, signal);
}

async function resumeQueues() {
  for (const id of await enabledConversationIds()) kick(id);
}

function configurePanel() {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  configurePanel();
  void resumeQueues().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  configurePanel();
  void resumeQueues().catch(() => {});
});
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === resumeAlarm) void resumeQueues().catch(() => {});
});

async function updateCaptureTabs(id, state) {
  const tabs = await chrome.tabs.query({ url: ["https://chatgpt.com/*", "https://chat.openai.com/*"] });
  for (const tab of tabs) {
    if (conversationIdForUrl(tab.url) === id) {
      void chrome.tabs.sendMessage(tab.id, { type: "topicTreeCaptureState", conversationId: id, state })
        .catch(() => {});
    }
  }
}

async function getTab(tabId) {
  return Number.isInteger(tabId) ? chrome.tabs.get(tabId).catch(() => null) : null;
}

async function contentRequest(message, sender) {
  const id = conversationIdForUrl(sender.tab?.url ?? sender.url);
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 ||
    !id || id !== message.conversationId) throw new Error("对话页面已切换。");
  if (message.type === "webSamplePayload") {
    const before = webSampleProgress(sender.tab.id, id);
    const guidance = await acceptWebPayload(id, message, sender);
    const after = webSampleProgress(sender.tab.id, id);
    if (before?.pages !== after?.pages || before?.checkingTail !== after?.checkingTail) notify(id);
    return guidance;
  }
  if (message.type === "webSampleIssue") {
    acceptWebIssue(id, message, sender);
    notify(id);
    return { received: true };
  }
  if (message.type === "getCaptureState") {
    const state = await getCaptureState(id);
    if (state.enabled) kick(id);
    return state;
  }
  if (["claimHistory", "checkpointHistory", "finishHistory"].includes(message.type)) {
    const owner = { tabId: sender.tab.id, documentId: sender.documentId ?? "" };
    if (message.type === "claimHistory") {
      const claim = await claimHistory(id, message, owner);
      if (claim.status === "claimed") notify(id);
      return claim;
    }
    const final = message.type === "finishHistory";
    const saved = await saveHistory(id, { ...message, status: final ? message.status || "unavailable" : null }, owner);
    if (saved && final) {
      notify(id);
      kick(id);
    }
    return { saved };
  }
  const captured = await captureRounds(id, message.epoch, message.title, message.rounds, message.history === true);
  if (captured.changed) {
    notify(id);
    kick(id);
  }
  return captured;
}

const panelCommands = new Set([
  "getView", "saveSettings", "setCapture", "setHistoryMode", "jump", "readOriginal", "retry", "review", "organize",
  "importVerifiedHistory", "cancelVerifiedRebuild",
  "startExperiment", "stopExperiment", "experimentReport", "verifyWebSample", "webOrganize",
  "getEmbeddingSettings", "saveEmbeddingSettings", "testEmbedding",
]);
const contentCommands = new Set([
  "getCaptureState", "captureRounds", "claimHistory", "checkpointHistory", "finishHistory", "webSamplePayload", "webSampleIssue",
]);

async function panelRequest(message, sender) {
  if (sender.id !== chrome.runtime.id || sender.url?.split("?")[0] !== panelUrl) throw new Error("请求来源无效。");

  if (message.type === "saveSettings") {
    if (!message.removeKey && !(await chrome.permissions.contains({ origins: [MODEL_ORIGIN] }))) {
      throw new Error("需要允许扩展连接 DeepSeek 才能保存。");
    }
    const settings = await updateSettings(message);
    for (const [id, controller] of running) {
      if (activity.get(id)?.method !== "embedding-only") controller.abort();
    }
    notify();
    void resumeQueues().catch(() => {});
    return settings;
  }

  if (message.type === "getEmbeddingSettings") return getEmbeddingSettings();
  if (message.type === "saveEmbeddingSettings") return saveEmbeddingSettings(message.settings);
  if (message.type === "testEmbedding") {
    const settings = await getEmbeddingSettings();
    const model = await embeddingConnection(settings.model);
    const raw = { question: { text: "如何计算矩阵的特征值？" }, answer: { text: "求解特征方程。" } };
    const vector = await embedRound(raw, model, AbortSignal.timeout(30_000));
    return { ...model, dimensions: vector.length };
  }

  let tab = await getTab(message.tabId);
  let id = conversationIdForUrl(tab?.url);
  if (message.type === "getView") {
    if (message.pinnedId && /^[a-zA-Z0-9_-]{8,128}$/.test(message.pinnedId) && message.pinnedId !== id) {
      id = message.pinnedId;
      const candidates = await chrome.tabs.query({ url: ["https://chatgpt.com/*", "https://chat.openai.com/*"] });
      tab = candidates.find((candidate) => conversationIdForUrl(candidate.url) === id) ?? null;
    }
    const [view, experiments, webSample, webCheckpoint] = await Promise.all([
      getView(id), id ? experimentList(id) : [], id ? getWebSample(id) : null, id ? getWebCheckpointCount(id) : 0,
    ]);
    return {
      ...view, experiments, webSample, webCheckpoint, webProgress: id ? webSampleProgress(tab?.id, id) : null,
      conversationId: id, tabTitle: id ? (tab?.title ?? "") : "",
      sourceTabId: id ? tab?.id ?? null : null, activity: activity.get(id) ?? null,
    };
  }
  if (!id || id !== message.conversationId) throw new Error("当前标签页的对话已经切换。");

  if (message.type === "webOrganize") {
    const before = await getCaptureState(id);
    if (!before.enabled || before.rebuilding) throw new Error("请先启用整理并完成当前重建。");
    try {
      const sample = await collectWebSample(tab, id);
      const stored = await getWebSample(id, sample.id);
      if (conversationIdForUrl((await getTab(tab.id))?.url) !== id) throw new Error("已切换对话，未开始重建。");
      const state = await importVerifiedHistory(id, stored.archive, before.epoch);
      running.get(id)?.abort();
      void updateCaptureTabs(id, state).catch(() => {});
      kick(id);
      return sample;
    } finally { notify(id); }
  }
  if (message.type === "verifyWebSample") {
    try {
      return await collectWebSample(tab, id);
    } finally {
      notify(id);
    }
  }

  if (message.type === "startExperiment") {
    const { method } = message;
    if (!Object.hasOwn(EXPERIMENT_MODES, method)) throw new Error("请选择有效的实验模式。");
    if (method !== "embedding-only" && !(await chrome.permissions.contains({ origins: [MODEL_ORIGIN] }))) {
      throw new Error("请先在模型设置中授权访问 DeepSeek。");
    }
    let embedding = null;
    if (method !== "llm-only") {
      const settings = await getEmbeddingSettings();
      embedding = { ...settings, ...await embeddingConnection(settings.model) };
    }
    const stored = message.sampleId ? await getWebSample(id, message.sampleId) : null;
    const runId = await startExperiment(id, stored?.archive ?? message.archive,
      chrome.runtime.getManifest().version, method, embedding, stored?.summary);
    kick(runId);
    notify(id);
    return { runId };
  }
  if (message.type === "stopExperiment" || message.type === "experimentReport") {
    const { runId } = message;
    if (typeof runId !== "string" || !/^experiment:[a-f0-9-]{36}$/u.test(runId)) throw new Error("找不到这次实验。");
    if (message.type === "experimentReport") return experimentReport(id, runId);
    if (await finishExperiment(runId, "stopped", id)) {
      cancelWake(runId);
      running.get(runId)?.abort();
      notify(id);
    }
    return { saved: true };
  }

  if (message.type === "importVerifiedHistory" || message.type === "cancelVerifiedRebuild") {
    const state = message.type === "importVerifiedHistory"
      ? await importVerifiedHistory(id, message.archive) : await cancelVerifiedRebuild(id);
    running.get(id)?.abort();
    notify(id);
    void updateCaptureTabs(id, state).catch(() => {});
    kick(id);
    return { saved: true };
  }

  if (message.type === "setHistoryMode") {
    const state = await setHistoryMode(id, message.mode);
    if (state.enabled) {
      running.get(id)?.abort();
      kick(id);
    }
    notify(id);
    void updateCaptureTabs(id, state).catch(() => {});
    return state;
  }

  if (message.type === "setCapture") {
    if (typeof message.enabled !== "boolean") throw new Error("整理状态无效。");
    if (message.enabled && !(await chrome.permissions.contains({ origins: [MODEL_ORIGIN] }))) {
      throw new Error("请先在模型设置中授权访问 DeepSeek。");
    }
    const state = await setCaptureEnabled(id, message.enabled);
    if (!state.enabled) {
      rerun.delete(id);
      cancelWake(id);
      running.get(id)?.abort();
    } else {
      kick(id);
    }
    notify(id);
    void updateCaptureTabs(id, state).catch(() => {});
    return state;
  }

  if (message.type === "organize") {
    await requestHierarchy(id);
    notify(id);
    kick(id);
    return { saved: true };
  }

  const { questionId, revision } = message;
  if (!hasId(questionId) || !Number.isSafeInteger(revision)) throw new Error("这轮问答已失效。");
  if (message.type === "jump") {
    if (!["question", "answer"].includes(message.role)) throw new Error("消息定位信息无效。");
    return getJumpTarget(id, questionId, revision, message.role);
  }
  if (message.type === "readOriginal") return getOriginal(id, questionId, revision);

  if (message.type === "retry") await retryRound(id, questionId, revision);
  if (message.type === "review") {
    await fileRoundManually(id, questionId, revision, message.decision);
    const state = await getCaptureState(id);
    void updateCaptureTabs(id, state).catch(() => {});
  }
  notify(id);
  kick(id);
  return { saved: true };
}

function replyError(error) {
  if (error?.name === "QuotaExceededError") return "浏览器本地存储空间不足，问答尚未保存。";
  if (error instanceof DOMException) return "暂时无法访问浏览器本地数据，请重试。";
  return error.message || "操作未完成，请重试。";
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = contentCommands.has(message?.type) ? contentRequest : panelCommands.has(message?.type) ? panelRequest : null;
  if (!handler) return false;
  Promise.resolve(handler(message, sender)).then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: replyError(error) }),
  );
  return true;
});
