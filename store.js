import { DEFAULT_MODEL } from "./classifier.js";
import { EMBEDDING_DEFAULTS, EMBEDDING_INPUT, normalizeEmbeddingSettings, topicCentroids } from "./embedding.js";
import {
  applyDecision, applyHierarchy, emptyTree, hasId, hierarchyKey, manualDecision, oneLine,
  orderedTurns, preview, refreshTree, sha256, textSignature,
} from "./domain.js";

export const HISTORY_MODES = Object.freeze(["chronological", "recent", "manual"]);
const historyLeaseMs = 180_000;

const dbName = "chatgpt-topic-tree";
let opening;

function database() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 4);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (oldVersion < 1) {
        db.createObjectStore("conversations", { keyPath: "id" });
        db.createObjectStore("trees", { keyPath: "conversationId" });
        db.createObjectStore("settings", { keyPath: "id" });
        const rounds = db.createObjectStore("rounds", { keyPath: ["conversationId", "questionId"] });
        rounds.createIndex("conversation", "conversationId");
        db.createObjectStore("versions", { keyPath: ["conversationId", "questionId", "revision"] });
      }
      if (oldVersion < 2) {
        const conversations = request.transaction.objectStore("conversations");
        conversations.createIndex("experimentSource", "experimentSource");
        conversations.createIndex("experimentStatus", "experimentStatus");
        const attempts = db.createObjectStore("experimentAttempts", { keyPath: ["runId", "id"] });
        attempts.createIndex("run", "runId");
      }
      if (oldVersion < 3) db.createObjectStore("experimentSamples", { keyPath: "conversationId" });
      if (oldVersion < 4) {
        const pages = db.createObjectStore("experimentWebPages", { keyPath: ["conversationId", "cursor"] });
        pages.createIndex("conversation", "conversationId");
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(names, mode, operation) {
  const db = await database();
  const tx = db.transaction(names, mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("本地保存已取消。"));
  });
  done.catch(() => {});
  const stores = Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]));
  try {
    const value = await operation(stores);
    await done;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* The transaction already finished. */ }
    await done.catch(() => {});
    throw error;
  }
}

const read = (names, operation) => transaction(names, "readonly", operation);
const write = (names, operation) => transaction(names, "readwrite", operation);
const allRounds = (store, id) => result(store.index("conversation").getAll(id));
const getVersion = (store, round) => result(store.get([
  round.conversationId, round.questionId, round.revision,
]));
const retryDelays = [1_200, 4_500, 13_000];
const batchSize = 3;
const batchTextBudget = 16_000;

function firstUnprocessed(rounds) {
  return rounds.find((round) => round.status === "queued" ||
    (round.status === "failed" && (!round.failure || round.failure.code === "settings")));
}

function nextFailure(previous, failure, settings) {
  const attempts = (previous?.settingsRevision === settings.revision ? previous.attempts ?? 0 : 0) + 1;
  const delay = ["transient", "format"].includes(failure.code) ? retryDelays[attempts - 1] : undefined;
  return {
    code: failure.code, message: failure.message, attempts, settingsRevision: settings.revision,
    retryAt: delay ? Date.now() + Math.max(delay, failure.retryAfter ?? 0) : null,
  };
}

function roundBlocked(round, settings) {
  return round.status === "failed" && round.failure?.code === "settings" &&
    round.failure.settingsRevision === settings.revision;
}

function analysisChanged(tree) {
  tree.hierarchyAfter = Date.now() + 2_500;
}

function representativeQuestions(rounds) {
  const byTopic = new Map();
  for (const round of rounds) {
    if (round.status !== "filed" || !round.topicId || !round.questionPreview) continue;
    if (!byTopic.has(round.topicId)) byTopic.set(round.topicId, new Set());
    byTopic.get(round.topicId).add(round.questionPreview);
  }
  return Object.fromEntries([...byTopic].map(([topicId, prompts]) => {
    const all = [...prompts];
    return [topicId, all.length <= 3 ? all : [all[0], ...all.slice(-2)]];
  }));
}

function stillQueued(current, snapshot) {
  return current && current.questionId === snapshot.questionId && current.revision === snapshot.revision &&
    current.status === snapshot.status && current.failure?.attempts === snapshot.failure?.attempts;
}

function resolveBatchDecision(decision, aliases) {
  function idFor(id) {
    if (typeof id !== "string" || !id.startsWith("new:")) return id;
    if (!aliases.has(id)) throw new Error("批次引用了本轮尚未创建的话题。");
    return aliases.get(id);
  }
  if (decision.action === "review") return { ...decision, candidateIds: decision.candidateIds.map(idFor) };
  const relations = decision.relations.map((link) => ({ ...link, targetId: idFor(link.targetId) }));
  return decision.action === "create" ? { ...decision, parentId: idFor(decision.parentId), relations }
    : { ...decision, topicId: idFor(decision.topicId), relations };
}

function publicSettings(settings) {
  return { topK: settings?.topK ?? 8, model: settings?.model ?? DEFAULT_MODEL, hasKey: Boolean(settings?.apiKey) };
}

export function updateSettings({ model, apiKey, removeKey = false, topK = 8 }) {
  if (!Number.isInteger(topK) || topK < 1 || topK > 100) throw new Error("候选数应在 1 到 100 之间。");
  if (typeof model !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(model) ||
    typeof apiKey !== "string" || (apiKey && !/^\S{1,800}$/u.test(apiKey))) {
    throw new Error("请检查模型名称和 API 密钥格式。");
  }
  return write(["settings"], async ({ settings }) => {
    const old = await result(settings.get("model"));
    const value = {
      id: "model", model, topK,
      apiKey: removeKey ? "" : apiKey || old?.apiKey || "",
      revision: (old?.revision ?? 0) + 1,
    };
    if (!value.apiKey && !removeKey) throw new Error("请先填写 DeepSeek API 密钥。");
    await result(settings.put(value));
    return publicSettings(value);
  });
}

export async function getCaptureState(id) {
  return read(["conversations"], async ({ conversations }) => {
    const conversation = await result(conversations.get(id));
    return captureState(conversation);
  });
}

function captureState(conversation) {
  const historyMode = conversation ? conversation.historyMode ?? "manual" : "chronological";
  let history = conversation?.history ?? null;
  if (history?.status === "done") history = { ...history, status: "partial" };
  return {
    enabled: Boolean(conversation?.enabled), epoch: conversation?.epoch ?? 0, historyMode, history,
    verified: Boolean(conversation?.coverage), rebuilding: Boolean(conversation?.rebuild),
  };
}

function newConversation(id) {
  return { id, title: "", epoch: 0, nextSequence: 0, graphRevision: 0, enabled: false, historyMode: "chronological" };
}

export function setCaptureEnabled(id, enabled) {
  return write(["conversations", "settings"], async ({ conversations, settings }) => {
    if (enabled && !(await result(settings.get("model")))?.apiKey) {
      throw new Error("请先在设置中保存 DeepSeek API 密钥。");
    }
    const conversation = await result(conversations.get(id)) ?? newConversation(id);
    if (conversation.enabled !== enabled) {
      conversation.enabled = enabled;
      conversation.epoch += 1;
      if (conversation.history?.status === "running") {
        conversation.history = { ...conversation.history, status: "partial", result: "cancelled" };
      }
      await result(conversations.put(conversation));
    }
    return captureState(conversation);
  });
}

export function setHistoryMode(id, mode) {
  if (!HISTORY_MODES.includes(mode)) throw new Error("历史整理方式无效。");
  return write(["conversations"], async ({ conversations }) => {
    const conversation = await result(conversations.get(id)) ?? newConversation(id);

    if (conversation.rebuild) throw new Error("请先完成或取消这次从头整理。");
    if (captureState(conversation).historyMode !== mode) {
      conversation.historyMode = mode;
      if (conversation.history?.status === "running") {
        conversation.history = { ...conversation.history, status: "partial", result: "cancelled" };
      }
      conversation.epoch += 1;
      await result(conversations.put(conversation));
    }
    return captureState(conversation);
  });
}

export function claimHistory(id, { epoch, requestId, automatic }, owner) {
  if (!hasId(requestId)) throw new Error("补读请求无效。");
  return write(["conversations", "rounds"], async ({ conversations, rounds }) => {
    const conversation = await result(conversations.get(id));
    if (!conversation?.enabled || conversation.rebuild || epoch !== conversation.epoch) return { status: "changed" };
    const { historyMode, history } = captureState(conversation);
    if (automatic && (historyMode === "manual" || history?.status === "partial" || conversation.coverage)) {
      return { status: "skip" };
    }
    const now = Date.now();
    // Each tab already serializes its own scans. A tab can reclaim its lease after leaving and returning.
    if (history?.status === "running" && history.expires > now && history.tabId !== owner.tabId) return { status: "busy" };
    const saved = await allRounds(rounds, id);
    if (automatic && historyMode === "recent" && (!saved.length || saved.some(({ status }) => status === "queued"))) {
      return { status: "waiting" };
    }
    conversation.history = {
      status: "running", requestId, ...owner, expires: now + historyLeaseMs, checkpoint: history?.checkpoint ?? null,
    };
    await result(conversations.put(conversation));
    return {
      status: "claimed", knownIds: saved.map(({ questionId }) => questionId),
      checkpoint: conversation.history.checkpoint,
    };
  });
}

function interleaveHistory(rounds, observedIds) {
  const byId = new Map(rounds.map((round) => [round.questionId, round]));
  const observed = [...new Set(observedIds.filter((id) => byId.has(id)))];
  if (!observed.length) return rounds;
  const seen = new Set(observed);
  const following = new Map();
  let next = null;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const round = rounds[i];
    if (seen.has(round.questionId)) next = round.questionId;
    else {
      if (!following.has(next)) following.set(next, []);
      following.get(next).push(round);
    }
  }
  return [...observed.flatMap((id) => [...(following.get(id) ?? []).reverse(), byId.get(id)]),
    ...(following.get(null) ?? []).reverse()];
}

export function saveHistory(id, { epoch, requestId, order, status, inserted, checkpoint }, owner) {
  return write(["conversations", "rounds", "trees"], async ({ conversations, rounds, trees }) => {
    const conversation = await result(conversations.get(id));
    const history = conversation?.history;
    if (!conversation?.enabled || epoch !== conversation.epoch || history?.status !== "running" ||
      history.requestId !== requestId || history.tabId !== owner.tabId || history.documentId !== owner.documentId) return false;
    const saved = orderedTurns(await allRounds(rounds, id));
    const chronological = interleaveHistory(saved, Array.isArray(order) ? order : []);
    const changed = !conversation.coverage &&
      chronological.some((round, index) => round.questionId !== saved[index]?.questionId);
    if (changed) {
      for (const [index, round] of chronological.entries()) {
        round.sequence = index;
        await result(rounds.put(round));
      }
      conversation.nextSequence = chronological.length;
      const tree = await result(trees.get(id));
      if (tree) {
        refreshTree(tree, chronological);
        analysisChanged(tree);
        await result(trees.put(tree));
      }
      conversation.graphRevision += 1;
    }
    const marker = checkpoint && hasId(checkpoint.anchor) && Number.isFinite(checkpoint.top) &&
      Number.isFinite(checkpoint.height) && typeof checkpoint.reversed === "boolean" ? {
        anchor: checkpoint.anchor, top: checkpoint.top, height: checkpoint.height, reversed: checkpoint.reversed,
      } : history.checkpoint ?? null;
    conversation.history = status ? {
      status: "partial", result: status, inserted: Number.isSafeInteger(inserted) ? inserted : 0, checkpoint: marker,
    } : { ...history, checkpoint: marker, expires: Date.now() + historyLeaseMs };
    await result(conversations.put(conversation));
    return true;
  });
}

function validateCaptured(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 16) {
    throw new Error("这一批问答无法保存。");
  }
  const validMessage = (message) => hasId(message?.id) && typeof message.text === "string" &&
    message.text.trim().length > 0;
  return items.map(({ question, answer, pageOrder }) => {
    if (!validMessage(question) || !validMessage(answer) || question.id === answer.id) {
      throw new Error("有一轮问答缺少原消息信息。");
    }
    return {
      question: { id: question.id, text: question.text },
      answer: { id: answer.id, text: answer.text },
      pageOrder: Number.isSafeInteger(pageOrder) && pageOrder >= 0 ? pageOrder : null,
    };
  });
}

async function nextVersion(versions, id, questionId) {
  const keys = IDBKeyRange.bound([id, questionId, 0], [id, questionId, Number.MAX_SAFE_INTEGER]);
  const last = await result(versions.openKeyCursor(keys, "prev"));
  return (last?.primaryKey[2] ?? 0) + 1;
}

function queuedRound(id, item, revision, sequence, verified = false) {
  return {
    conversationId: id, questionId: item.question.id, revision, answerId: item.answer.id,
    pageOrder: item.pageOrder, sequence, questionPreview: preview(item.question.text), verified,
    status: "queued", topicId: null, summary: "", relations: [], review: null, error: null,
  };
}

function verifiedRounds(id, archive) {
  if (archive?.conversationId !== id || !Array.isArray(archive.rounds) || !archive.rounds.length ||
    !hasId(archive.coverage?.firstMessageId) || !hasId(archive.coverage?.lastMessageId) ||
    !Number.isSafeInteger(archive.coverage?.messageCount) || archive.coverage.messageCount < archive.rounds.length * 2 ||
    !Number.isSafeInteger(archive.coverage?.skippedQuestions) || archive.coverage.skippedQuestions < 0) {
    throw new Error("导出的问答缺少核验信息。");
  }
  const incoming = archive.rounds.flatMap((_, index, items) =>
    index % 16 === 0 ? validateCaptured(items.slice(index, index + 16)) : []);
  if (new Set(incoming.map(({ question }) => question.id)).size !== incoming.length) {
    throw new Error("导出文件包含重复的提问标识。");
  }
  return incoming;
}

export function importVerifiedHistory(id, archive, expectedEpoch) {
  const incoming = verifiedRounds(id, archive);
  return write(["conversations", "rounds", "trees", "versions"], async ({ conversations, rounds, trees, versions }) => {
    const conversation = await result(conversations.get(id));
    if (!conversation?.enabled) throw new Error("请先启用当前对话的整理。");
    if (expectedEpoch !== undefined && expectedEpoch !== conversation.epoch) throw new Error("整理状态已改变，未覆盖原图。");
    if (conversation.rebuild) throw new Error("请先完成或取消这次从头整理。");
    const oldRounds = await allRounds(rounds, id);
    const oldTree = await result(trees.get(id)) ?? emptyTree(id);
    conversation.rebuild = {
      rounds: oldRounds, tree: oldTree, nextSequence: conversation.nextSequence,
      title: preview(archive.title || conversation.title, 140),
      coverage: { ...archive.coverage, roundCount: incoming.length },
    };
    if (conversation.history?.status === "running") {
      conversation.history = { ...conversation.history, status: "partial", result: "replaced" };
    }
    conversation.nextSequence = incoming.length;
    conversation.epoch += 1;
    conversation.graphRevision += 1;
    for (const round of oldRounds) await result(rounds.delete([id, round.questionId]));
    for (const [index, item] of incoming.entries()) {
      const questionId = item.question.id;
      const revision = await nextVersion(versions, id, questionId);
      await result(versions.put({ conversationId: id, questionId, revision, question: item.question, answer: item.answer }));
      await result(rounds.put(queuedRound(id, item, revision, index, true)));
    }
    await result(trees.put(emptyTree(id)));
    await result(conversations.put(conversation));
    return captureState(conversation);
  });
}

export function getEmbeddingSettings() {
  return read(["settings"], async ({ settings }) => (await result(settings.get("embedding")))?.config ?? EMBEDDING_DEFAULTS);
}

export function saveEmbeddingSettings(value) {
  const config = normalizeEmbeddingSettings(value);
  return write(["settings"], async ({ settings }) => {
    await result(settings.put({ id: "embedding", config }));
    return config;
  });
}

function datasetId(sourceId, archive, rounds) {
  return sha256(JSON.stringify([sourceId, archive.title, archive.coverage, rounds]));
}

export function getWebCheckpoint(id) {
  return read(["experimentWebPages"], ({ experimentWebPages }) =>
    result(experimentWebPages.index("conversation").getAll(id)));
}

export function getWebCheckpointCount(id) {
  return read(["experimentWebPages"], ({ experimentWebPages }) =>
    result(experimentWebPages.index("conversation").count(id)));
}

async function removeWebCheckpoint(store, id) {
  const keys = await result(store.index("conversation").getAllKeys(id));
  for (const key of keys) await result(store.delete(key));
}

export function saveWebCheckpoint(id, { reset, pages }) {
  return write(["experimentWebPages"], async ({ experimentWebPages }) => {
    if (reset) await removeWebCheckpoint(experimentWebPages, id);
    for (const page of pages) await result(experimentWebPages.put({ conversationId: id, ...page }));
  });
}

export async function saveWebSample(id, { archive, pages }) {
  const rounds = verifiedRounds(id, archive);
  const summary = {
    id: crypto.randomUUID(), dataset: await datasetId(id, archive, rounds), verifiedAt: Date.now(), pages,
    roundCount: rounds.length, messageCount: archive.coverage.messageCount,
    skippedQuestions: archive.coverage.skippedQuestions,
    firstQuestion: preview(rounds[0].question.text, 60), lastQuestion: preview(rounds.at(-1).question.text, 60),
  };
  return write(["experimentSamples", "experimentWebPages"], async ({ experimentSamples, experimentWebPages }) => {
    await result(experimentSamples.put({ conversationId: id, archive, summary }));
    await removeWebCheckpoint(experimentWebPages, id);
    return summary;
  });
}

export function getWebSample(id, sampleId) {
  return read(["experimentSamples"], async ({ experimentSamples }) => {
    const stored = await result(experimentSamples.get(id));
    if (!sampleId) return stored?.summary ?? null;
    if (stored?.summary.id !== sampleId) throw new Error("网页样本已更换，请重新选择并开始采集。");
    return stored;
  });
}

export async function startExperiment(sourceId, archive, extensionVersion, method, embedding, sample = null) {
  const incoming = verifiedRounds(sourceId, archive);
  const dataset = sample?.dataset ?? await datasetId(sourceId, archive, incoming);
  return write(["conversations", "rounds", "versions", "settings"], async (stores) => {
    const settings = method === "embedding-only" ? null : await result(stores.settings.get("model"));
    if (method !== "embedding-only" && !settings?.apiKey) throw new Error("请先在设置中保存 DeepSeek API 密钥。");
    if (await result(stores.conversations.index("experimentStatus").getKey("running"))) {
      throw new Error("已有一条对话正在采集，请等它完成后再开始。");
    }
    const id = "experiment:" + crypto.randomUUID();
    const experiment = {
      method, dataset, extensionVersion, model: settings?.model ?? null, settingsRevision: settings?.revision ?? 0, batchSize: 1,
      sampleSource: sample ? { kind: "web", pages: sample.pages, verifiedAt: sample.verifiedAt } : { kind: "archive" },
      candidateProvider: embedding ? "round-centroid-cosine-v1" : "all-topics",
      embedding: embedding ? { ...embedding, input: EMBEDDING_INPUT,
        hierarchy: method === "embedding-only" ? "cosine-size-ordered-depth-3-v1" : "llm" } : null,
      startedAt: null, finishedAt: null,
      roundCount: incoming.length, messageCount: archive.coverage.messageCount,
      skippedQuestions: archive.coverage.skippedQuestions,
    };
    for (const [index, item] of incoming.entries()) {
      const question = { id: `q-${index + 1}`, text: item.question.text };
      const answer = { id: `a-${index + 1}`, text: item.answer.text };
      const round = queuedRound(id, { question, answer, pageOrder: index }, 1, index, true);
      round.questionChars = Array.from(question.text).length;
      round.answerChars = Array.from(answer.text).length;
      await result(stores.rounds.add(round));
      await result(stores.versions.add({ conversationId: id, questionId: question.id, revision: 1, question, answer }));
    }
    experiment.startedAt = Date.now();
    await result(stores.conversations.add({
      ...newConversation(id), title: preview(archive.title ?? "", 140),
      enabled: true, historyMode: "manual", experimentSource: sourceId, experimentStatus: "running", experiment,
    }));
    return id;
  });
}

export function finishExperiment(id, status, sourceId) {
  return write(["conversations"], async ({ conversations }) => {
    const run = await result(conversations.get(id));
    if (!run?.experiment || (sourceId && run.experimentSource !== sourceId)) throw new Error("找不到这次实验。");
    if (!run.enabled) return false;
    run.enabled = false;
    run.epoch += 1;
    run.experimentStatus = status;
    run.experiment.finishedAt = Date.now();
    await result(conversations.put(run));
    return true;
  });
}

export function recordExperimentAttempt(id, job, attempt, begin = false) {
  return write(["conversations", "experimentAttempts"], async (stores) => {
    if (begin) {
      const run = await result(stores.conversations.get(id));
      if (!run?.enabled || run.epoch !== job.epoch || run.graphRevision !== job.graphRevision) return false;
    }
    await result(stores.experimentAttempts.put(attempt));
    return true;
  });
}

export function experimentList(sourceId) {
  return read(["conversations", "rounds"], async (stores) => {
    const runs = await result(stores.conversations.index("experimentSource").getAll(sourceId));
    const statuses = [];
    for (const run of runs.sort((left, right) => right.experiment.startedAt - left.experiment.startedAt)) {
      const status = { id: run.id, status: run.experimentStatus, ...run.experiment };
      if (status.status === "running") {
        status.processed = (await allRounds(stores.rounds, run.id)).filter((round) => round.status !== "queued").length;
      }
      statuses.push(status);
    }
    return statuses;
  });
}

export function experimentReport(sourceId, id) {
  return read(["conversations", "rounds", "trees", "experimentAttempts"], async (stores) => {
    const run = await result(stores.conversations.get(id));
    if (run?.experimentSource !== sourceId) throw new Error("找不到这次实验。");
    const attempts = await result(stores.experimentAttempts.index("run").getAll(id));
    const rounds = orderedTurns(await allRounds(stores.rounds, id));
    const tree = await result(stores.trees.get(id)) ?? emptyTree(id);
    const { experiment, experimentStatus: status } = run;
    const started = attempts.filter((item) => item.request && item.response?.dispatched !== false);
    const embeddingCalls = attempts.filter((item) => item.embedding?.request && item.embedding.response?.dispatched !== false);
    const fieldSum = (field) => started.reduce((sum, item) => sum + (item.response?.[field] ?? 0), 0);
    return {
      formatVersion: 2, runId: id, ...experiment, status,
      totalMs: (experiment.finishedAt ?? Date.now()) - experiment.startedAt,
      totals: {
        llmRequests: started.length, embeddingRequests: embeddingCalls.length,
        embeddingInputTokens: embeddingCalls.reduce((sum, item) => sum + (item.embedding.response?.inputTokens ?? 0), 0),
        embeddingRequestsMissingUsage: embeddingCalls.filter((item) => item.embedding.response?.inputTokens == null).length,
        requests: started.length, requestsMissingUsage: started.filter((item) => item.response?.inputTokens == null ||
          item.response?.outputTokens == null).length,
        inputTokens: fieldSum("inputTokens"), outputTokens: fieldSum("outputTokens"),
        failed: rounds.filter((round) => round.status === "failed").length,
        review: rounds.filter((round) => round.status === "review").length,
        filed: rounds.filter((round) => round.status === "filed").length,
        queued: rounds.filter((round) => round.status === "queued").length,
      },
      rounds: rounds.map(({ sequence, questionId, questionChars, answerChars, status: roundStatus, topicId, review, failure }) => ({
        number: sequence + 1, id: questionId, questionChars, answerChars, status: roundStatus, topicId,
        review, failure: failure?.code ?? null,
      })),
      graph: { nodes: tree.nodes, relations: tree.relations, outline: tree.outline ?? null,
        hierarchy: tree.hierarchy?.done ? "done" : tree.hierarchy?.failure?.code ?? "not-run" },
      attempts: attempts.sort((left, right) => left.startedAt - right.startedAt)
        .map(({ runId: _runId, ...item }) => item),
    };
  });
}

export function cancelVerifiedRebuild(id) {
  return write(["conversations", "rounds", "trees"], async ({ conversations, rounds, trees }) => {
    const conversation = await result(conversations.get(id));
    if (!conversation?.rebuild) throw new Error("当前没有正在重建的历史图谱。");
    const backup = conversation.rebuild;
    for (const round of await allRounds(rounds, id)) await result(rounds.delete([id, round.questionId]));
    for (const round of backup.rounds) await result(rounds.put(round));
    await result(trees.put(backup.tree));
    conversation.nextSequence = backup.nextSequence;
    delete conversation.rebuild;
    conversation.epoch += 1;
    conversation.graphRevision += 1;
    await result(conversations.put(conversation));
    return captureState(conversation);
  });
}

function publishRebuild(conversation, rounds) {
  const rebuild = conversation.rebuild;
  if (!rebuild || !rounds.length || rounds.some(({ status }) => status !== "filed")) return false;
  conversation.coverage = rebuild.coverage;
  conversation.title = rebuild.title || conversation.title;
  delete conversation.rebuild;
  conversation.epoch += 1;
  return true;
}

export function captureRounds(id, epoch, title, items, history = false) {
  const incoming = validateCaptured(items);
  return write(["conversations", "rounds", "versions", "trees"], async (stores) => {
    const { conversations, rounds, versions, trees } = stores;
    const conversation = await result(conversations.get(id));
    if (!conversation?.enabled || conversation.rebuild || conversation.epoch !== epoch) {
      return { accepted: false, changed: false, inserted: 0, state: captureState(conversation) };
    }

    let changed = false;
    let graphChanged = false;
    let inserted = 0;
    for (const item of incoming) {
      const questionId = item.question.id;
      const old = await result(rounds.get([id, questionId]));
      if (old && (history || old.verified &&
        (old.answerId === item.answer.id || conversation.historyMode === "chronological"))) continue;
      if (old) {
        const oldVersion = await getVersion(versions, old);
        if (oldVersion.question.text === item.question.text && oldVersion.answer.id === item.answer.id &&
          oldVersion.answer.text === item.answer.text) {
          if (item.pageOrder !== null && old.pageOrder !== item.pageOrder) {
            old.pageOrder = item.pageOrder;
            await result(rounds.put(old));
            changed = true;
          }
          continue;
        }
        graphChanged = graphChanged || old.status === "filed";
      }
      const revision = await nextVersion(versions, id, questionId);
      item.pageOrder ??= old?.pageOrder ?? null;
      const round = queuedRound(id, item, revision, old?.sequence ?? conversation.nextSequence++);
      await result(rounds.put(round));
      await result(versions.put({
        conversationId: id, questionId, revision, question: item.question, answer: item.answer,
      }));
      if (!old) inserted += 1;
      changed = true;
    }
    const name = typeof title === "string" ? preview(title, 140) : "";
    if (name && conversation.title !== name) {
      conversation.title = name;
      changed = true;
    }
    if (graphChanged) {
      const tree = await result(trees.get(id)) ?? emptyTree(id);
      refreshTree(tree, await allRounds(rounds, id));
      analysisChanged(tree);
      await result(trees.put(tree));
      conversation.graphRevision += 1;
    }
    if (changed) await result(conversations.put(conversation));
    return { accepted: true, changed, inserted, state: captureState(conversation) };
  });
}

export function enabledConversationIds() {
  return read(["conversations"], async ({ conversations }) =>
    (await result(conversations.getAll())).filter((item) => item.enabled).map((item) => item.id));
}

export function nextJob(id) {
  return read(["conversations", "rounds", "versions", "trees", "settings"], async (stores) => {
    const conversation = await result(stores.conversations.get(id));
    if (!conversation?.enabled) return null;
    const experiment = conversation.experiment;
    const embeddingOnly = experiment?.method === "embedding-only";
    const currentSettings = embeddingOnly ? { revision: 0 } : await result(stores.settings.get("model"));
    const finish = (status) => experiment
      ? { kind: "finish-experiment", status, experimentSource: conversation.experimentSource } : null;
    if (!embeddingOnly && (!currentSettings?.apiKey || (experiment && currentSettings.revision !== experiment.settingsRevision))) {
      return finish("blocked");
    }
    const settings = experiment ? { ...currentSettings, model: experiment.model } : currentSettings;
    const { historyMode, history } = captureState(conversation);
    if ((historyMode === "chronological" && !conversation.coverage && !conversation.rebuild) ||
      (history?.status === "running" && history.expires > Date.now())) return null;
    const rounds = orderedTurns(await allRounds(stores.rounds, id));
    const round = firstUnprocessed(rounds);
    if (round && roundBlocked(round, settings)) return finish("blocked");
    const tree = await result(stores.trees.get(id)) ?? emptyTree(id);
    const context = {
      settings, epoch: conversation.epoch, graphRevision: conversation.graphRevision, tree,
      rebuilding: Boolean(conversation.rebuild), experimentSource: conversation.experimentSource ?? null,
      experiment, profiles: experiment?.embedding ? topicCentroids(rounds) : null,
      indexed: rounds.filter(r=>r.status==="filed" && r.vector && r.vectorDigest),
    };
    if (context.rebuilding && rounds.slice(0, round ? rounds.indexOf(round) : rounds.length)
      .some((item) => item.status === "failed")) return null;
    const now = Date.now();
    if (!round) {
      const key = hierarchyKey(tree);
      if (!key) return finish("completed");
      const hierarchy = tree.hierarchy?.key === key ? tree.hierarchy : null;
      const sameSettings = hierarchy?.failure?.settingsRevision === settings.revision;
      if (hierarchy?.done || (sameSettings && !hierarchy.failure.retryAt)) {
        const status = hierarchy?.failure?.code === "settings" ? "blocked" : "completed";
        return finish(status);
      }
      const wakeAt = Math.max(embeddingOnly ? 0 : tree.hierarchyAfter ?? 0, sameSettings ? hierarchy.failure.retryAt ?? 0 : 0);
      return wakeAt > now ? { wakeAt } : {
        ...context, kind: "hierarchy", key, title: conversation.title,
        questions: representativeQuestions(rounds),
      };
    }
    if (round.failure?.settingsRevision === settings.revision && round.failure.retryAt > now) {
      return { wakeAt: round.failure.retryAt };
    }
    const index = rounds.indexOf(round);
    const preceding = rounds[index - 1];
    const raw = await getVersion(stores.versions, round);
    const previous = preceding ? await getVersion(stores.versions, preceding) : null;
    const entries = [{ round, raw, previous }];
    if (!experiment && round.status === "queued" && !round.failure && !round.solo) {
      let remaining = batchTextBudget - raw.question.text.length - raw.answer.text.length;
      for (const next of rounds.slice(index + 1, index + batchSize)) {
        if (remaining <= 0 || next.status !== "queued" || next.failure || next.solo) break;
        const version = await getVersion(stores.versions, next);
        remaining -= version.question.text.length + version.answer.text.length;
        if (remaining < 0) break;
        entries.push({ round: next, raw: version });
      }
    }
    return {
      ...context, kind: "round", round,
      raw, previous, entries,
    };
  });
}

export function completeJob(id, job, outcome, attempt = null) {
  const names = ["conversations", "rounds", "trees", "settings"];
  if (attempt) names.push("experimentAttempts");
  return write(names, async (stores) => {
    const applied = await applyJob(id, job, outcome, stores);
    if (attempt) {
      const saved = job.kind === "round" ? await result(stores.rounds.get([id, job.round.questionId])) :
        (await result(stores.trees.get(id)))?.hierarchy;
      await result(stores.experimentAttempts.put({
        ...attempt, finishedAt: Date.now(), committed: applied,
        decision: outcome.decision ?? outcome.hierarchy ?? null, failure: outcome.failure?.code ?? null,
        failureMessage: outcome.failure?.message ?? null,
        result: applied && saved ? {
          status: saved.status ?? (saved.done ? "done" : "failed"),
          topicId: saved.topicId ?? null, failure: saved.failure?.code ?? null,
          retryAt: saved.failure?.retryAt ?? null,
        } : null,
      }));
    }
    return applied;
  });
}

async function applyJob(id, job, outcome, stores) {
    const conversation = await result(stores.conversations.get(id));
    const settings = conversation?.experiment?.method === "embedding-only" ? { revision: 0 } :
      await result(stores.settings.get("model"));
    if (!conversation?.enabled || conversation.epoch !== job.epoch ||
      conversation.graphRevision !== job.graphRevision || settings?.revision !== job.settings.revision) {
      return false;
    }
    const rounds = orderedTurns(await allRounds(stores.rounds, id));
    const current = firstUnprocessed(rounds);
    if (job.kind === "hierarchy") {
      if (current) return false;
      const tree = await result(stores.trees.get(id));
      if (!tree || hierarchyKey(tree) !== job.key) return false;
      const failure = outcome.failure ?? (applyHierarchy(tree, outcome.hierarchy) ? null :
        { code: "format", message: "模型给出的上位关系不一致。" });
      if (failure) {
        tree.hierarchy = { key: job.key, failure: nextFailure(
          tree.hierarchy?.key === job.key ? tree.hierarchy.failure : null, failure, settings,
        ) };
      } else {
        refreshTree(tree, rounds);
        tree.hierarchy = { key: job.key, done: true };
        conversation.graphRevision += 1;
        await result(stores.conversations.put(conversation));
      }
      await result(stores.trees.put(tree));
      return true;
    }
    if (!stillQueued(current, job.round) || roundBlocked(current, settings)) return false;

    if (job.entries.length > 1) {
      const index = rounds.indexOf(current);
      const targets = rounds.slice(index, index + job.entries.length);
      if (targets.length !== job.entries.length ||
        targets.some((round, offset) => !stillQueued(round, job.entries[offset].round))) return false;
      if (outcome.failure && !["format", "input"].includes(outcome.failure.code)) {
        current.failure = nextFailure(current.failure, outcome.failure, settings);
        current.status = current.failure.retryAt ? "queued" : "failed";
        current.error = current.status === "failed" ? current.failure.message : null;
        await result(stores.rounds.put(current));
        return true;
      }
      const tree = await result(stores.trees.get(id)) ?? emptyTree(id);
      const aliases = new Map();
      const resolved = [];
      try {
        if (outcome.failure) throw new Error("批次需要改用逐轮分析。");
        for (const [offset, item] of outcome.decisions.entries()) {
          const round = { ...targets[offset] };
          applyDecision(tree, round, resolveBatchDecision(item.decision, aliases));
          if (item.decision.action === "create" && round.status === "filed") aliases.set(item.alias, round.topicId);
          round.failure = null;
          round.stats = { ...outcome.stats, batchIndex: offset };
          if (offset) {
            round.stats.inputTokens = null;
            round.stats.outputTokens = null;
          }
          resolved.push(round);
        }
      } catch {
        current.solo = true;
        await result(stores.rounds.put(current));
        return true;
      }
      for (const [offset, round] of resolved.entries()) {
        round.vector=outcome.vectors[offset]; round.vectorDigest=outcome.digest;
        rounds[index + offset] = round;
        await result(stores.rounds.put(round));
      }
      if (resolved.some((round) => round.status === "filed")) {
        refreshTree(tree, rounds);
        analysisChanged(tree);
        conversation.graphRevision += 1;
        publishRebuild(conversation, rounds);
        await result(stores.trees.put(tree));
        await result(stores.conversations.put(conversation));
      }
      return true;
    }

    if (outcome.failure) {
      current.failure = nextFailure(current.failure, outcome.failure, settings);
      current.status = current.failure.retryAt ? "queued" : "failed";
      current.error = current.status === "failed" ? current.failure.message : null;
      await result(stores.rounds.put(current));
      return true;
    }
    const tree = await result(stores.trees.get(id)) ?? emptyTree(id);
    applyDecision(tree, current, outcome.decision);
    if (outcome.vector) { current.vector = outcome.vector; current.vectorDigest = outcome.digest; }
    current.failure = null;
    current.stats = outcome.stats;
    await result(stores.rounds.put(current));
    if (current.status === "filed") {
      refreshTree(tree, rounds);
      analysisChanged(tree);
      conversation.graphRevision += 1;
      publishRebuild(conversation, rounds);
      await result(stores.trees.put(tree));
      await result(stores.conversations.put(conversation));
    }
    return true;
}

function assertReviewable(round, revision, statuses) {
  if (!round || round.revision !== revision || !statuses.includes(round.status)) {
    throw new Error("这轮问答已经变动，请重新打开后再处理。");
  }
}

export function retryRound(id, questionId, revision) {
  return write(["conversations", "rounds"], async ({ conversations, rounds }) => {
    const conversation = await result(conversations.get(id));
    if (!conversation?.enabled) throw new Error("请先恢复当前对话的自动整理。");
    const round = await result(rounds.get([id, questionId]));
    assertReviewable(round, revision, ["failed"]);
    round.status = "queued";
    round.error = null;
    round.failure = null;
    await result(rounds.put(round));
  });
}

export function fileRoundManually(id, questionId, revision, input) {
  return write(["conversations", "rounds", "trees"], async ({ conversations, rounds, trees }) => {
    const roundList = await allRounds(rounds, id);
    const current = roundList.find((round) => round.questionId === questionId);
    assertReviewable(current, revision, ["review", "failed"]);

    const tree = await result(trees.get(id)) ?? emptyTree(id);
    const conversation = await result(conversations.get(id));
    const decision = manualDecision(input, current);
    applyDecision(tree, current, decision, { manual: true });
    current.failure = null;
    refreshTree(tree, roundList);
    analysisChanged(tree);
    conversation.graphRevision += 1;
    publishRebuild(conversation, roundList);
    await result(rounds.put(current));
    await result(trees.put(tree));
    await result(conversations.put(conversation));
  });
}

async function roundForRevision({ conversations, rounds }, id, questionId, revision) {
  const current = await result(rounds.get([id, questionId]));
  if (current?.revision === revision) return current;
  const conversation = await result(conversations.get(id));
  const saved = conversation?.rebuild?.rounds.find((round) => round.questionId === questionId && round.revision === revision);
  if (!saved) throw new Error("这轮问答已经变动，请刷新查看。");
  return saved;
}

export function getOriginal(id, questionId, revision) {
  return read(["conversations", "rounds", "versions"], async (stores) => {
    const current = await roundForRevision(stores, id, questionId, revision);
    const raw = await getVersion(stores.versions, current);
    return { question: raw.question.text, answer: raw.answer.text };
  });
}

export function requestHierarchy(id) {
  return write(["conversations", "trees"], async ({ conversations, trees }) => {
    const conversation = await result(conversations.get(id));
    const tree = await result(trees.get(id));
    if (!conversation?.enabled || conversation.rebuild || !tree || !hierarchyKey(tree)) {
      throw new Error("请先启用整理并积累至少两个话题。");
    }
    tree.hierarchy = null;
    tree.hierarchyAfter = 0;
    conversation.graphRevision += 1;
    await result(trees.put(tree));
    await result(conversations.put(conversation));
  });
}

export function getJumpTarget(id, questionId, revision, role) {
  return read(["conversations", "rounds", "versions"], async (stores) => {
    const current = await roundForRevision(stores, id, questionId, revision);
    const raw = await getVersion(stores.versions, current);
    return {
      role, questionId, answerId: current.answerId, pageOrder: current.pageOrder,
      question: textSignature(raw.question.text), answer: textSignature(raw.answer.text),
    };
  });
}

export function getView(id) {
  return read(["conversations", "rounds", "trees", "settings"], async (stores) => {
    const settings = publicSettings(await result(stores.settings.get("model")));
    if (!id) return { settings };

    const conversation = await result(stores.conversations.get(id));
    const stagedTree = await result(stores.trees.get(id)) ?? emptyTree(id);
    const rebuild = conversation?.rebuild;
    const tree = rebuild?.tree ?? stagedTree;
    const key = hierarchyKey(tree);
    const hierarchy = tree.hierarchy?.key === key ? tree.hierarchy : null;
    const publicRound = (round) => ({
      questionId: round.questionId, answerId: round.answerId,
      revision: round.revision, status: round.status, topicId: round.topicId,
      summary: round.summary, questionPreview: round.questionPreview, review: round.review, error: round.error,
      retryAt: round.failure?.retryAt ?? null,
    });
    const rounds = orderedTurns(await allRounds(stores.rounds, id)).map(publicRound);
    return {
      settings, rounds, title: oneLine(conversation?.title ?? ""),
      enabled: Boolean(conversation?.enabled), relations: tree.relations,
      historyMode: captureState(conversation).historyMode,
      history: captureState(conversation).history,
      coverage: rebuild?.coverage ?? conversation?.coverage ?? null,
      rebuilding: Boolean(rebuild),
      displayRounds: rebuild ? orderedTurns(rebuild.rounds).map(publicRound) : null,
      outline: tree.outline ?? null,
      hierarchyAvailable: Boolean(key),
      hierarchyError: !hierarchy?.failure?.retryAt ? hierarchy?.failure?.message ?? null : null,
      hierarchyReady: Boolean(hierarchy?.done),
      nodes: tree.nodes.filter((node) => node.active),
      choices: stagedTree.nodes.map(({ id: topicId, title, parentId }) => ({ id: topicId, title, parentId })),
    };
  });
}

export function libraryEntries() {
  return read(["conversations","trees"],async ({conversations,trees})=>{
    const entries=[];
    const ids=await result(conversations.getAllKeys());
    await Promise.all(ids.filter(id=>/^[a-zA-Z0-9_-]{8,128}$/.test(id)).map(async id=>{
      const c=await result(conversations.get(id));
      const tree=c.rebuild?.tree ?? await result(trees.get(id));
      if(!c.nextSequence && !tree?.nodes.length)return;
      entries.push({id,title:c.title || id,topics:(tree?.nodes ?? []).filter(n=>n.active).map(n=>n.title)});
    }));
    return entries.sort((a,b)=>a.title.localeCompare(b.title,"zh"));
  });
}
