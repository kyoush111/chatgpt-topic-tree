export const EMBEDDING_ORIGIN = "http://localhost/*";
export const EXPERIMENT_MODES = Object.freeze({
  "llm-only": "纯 LLM", "llm-embedding": "LLM + Embedding", "embedding-only": "仅 Embedding",
});

export const EMBEDDING_DEFAULTS = Object.freeze({
  model: "nomic-embed-text:latest", topK: 5, assignThreshold: 0.88, parentThreshold: 0.82,
});

export function normalizeEmbeddingSettings(value) {
  const model = typeof value?.model === "string" ? value.model.trim() : "";
  const { topK, assignThreshold, parentThreshold } = value ?? {};
  if (!/^[\w][\w./:-]{0,119}$/u.test(model) ||
    !Number.isInteger(topK) || topK < 1 || topK > 100 ||
    ![assignThreshold, parentThreshold].every((x) => Number.isFinite(x) && x >= 0 && x <= 1)) {
    throw new Error("请输入有效的 Ollama 模型名、候选数和相似度阈值。");
  }
  return { model, topK, assignThreshold, parentThreshold };
}

function ollamaError(message, code) {
  return Object.assign(new Error(message), { code });
}

async function requestOllama(path, signal, body) {
  const timeout = AbortSignal.timeout(25_000);
  let response;
  try {
    response = await fetch("http://localhost:11434" + path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined, credentials: "omit", redirect: "error", cache: "no-store",
      signal: AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      if (response.status === 403) throw ollamaError("Ollama 拒绝了扩展来源，请检查 OLLAMA_ORIGINS。", "settings");
      if (response.status === 404) throw ollamaError("Ollama 找不到该模型或 Embedding 接口。", "settings");
      if (response.status === 400) throw ollamaError("Ollama 拒绝了该输入，请确认模型支持 Embedding。", "input");
      throw ollamaError(`Ollama 返回 HTTP ${response.status}。`, "transient");
    }
    return { response, data: await response.json() };
  } catch (error) {
    signal.throwIfAborted();
    if (error.code) throw error;
    if (timeout.aborted) throw ollamaError("等待本机 Ollama 响应超时。", "transient");
    if (response?.ok) throw ollamaError("Ollama 返回的数据无法读取。", "format");
    throw ollamaError("无法连接本机 Ollama。请确认 Ollama 正在运行，并已放行本扩展的来源。", "settings");
  }
}

export async function installedEmbedding(model, signal) {
  const { data } = await requestOllama("/api/tags", signal);
  const names = new Set([model]);
  if (!model.split("/").at(-1).includes(":")) names.add(model + ":latest");
  const found = Array.isArray(data?.models) && data.models.find((item) => names.has(item?.model ?? item?.name));
  if (!found?.digest) throw ollamaError("在本机 Ollama 中找不到这个模型。请检查模型名称。", "settings");
  return { model: found.model ?? found.name, digest: found.digest };
}

const utf8 = new TextEncoder();
const decode = new TextDecoder();
export const EMBEDDING_INPUT = Object.freeze({ strategy: "question-answer-head-tail-utf8-v1", prefix: "clustering:",
  questionBytes: 512, answerBytes: 1024, numGpu: 0 });

function clip(text, limit) {
  const bytes = utf8.encode(text);
  if (bytes.length <= limit) return { text, sampled: false };
  const first = Math.floor((limit - 5) * 0.7);
  const head = decode.decode(bytes.subarray(0, first)).replace(/\uFFFD$/u, "");
  const tail = decode.decode(bytes.subarray(bytes.length - (limit - first - 5))).replace(/^\uFFFD+/u, "");
  return { text: head + " … " + tail, sampled: true };
}

export async function embedRound(raw, config, signal, observe) {
  const q = clip(raw.question.text, EMBEDDING_INPUT.questionBytes);
  const a = clip(raw.answer.text, EMBEDDING_INPUT.answerBytes);
  const input = `clustering: Question: ${q.text}\nAnswer: ${a.text}`;
  await observe?.start({ model: config.model, inputBytes: utf8.encode(input).length,
    questionSampled: q.sampled, answerSampled: a.sampled });
  const started = performance.now();
  let stats = { dispatched: false };
  try {
    signal.throwIfAborted();
    stats.dispatched = true;
    const { data } = await requestOllama("/api/embed", signal, {
      model: config.model, input, truncate: false, options: { num_gpu: EMBEDDING_INPUT.numGpu },
    });
    const value = data.embeddings?.[0];
    stats = { ...stats, inputTokens: data.prompt_eval_count ?? null,
      dimensions: Array.isArray(value) ? value.length : null, loadMs: data.load_duration == null ? null :
        Math.round(data.load_duration / 1e6) };
    if (!Array.isArray(value) || !value.length || !value.every(Number.isFinite)) {
      throw ollamaError("Ollama 返回的向量格式无效。", "format");
    }
    const vector = Float32Array.from(value);
    const length = Math.sqrt(dot(vector, vector));
    if (!Number.isFinite(length) || !length) throw ollamaError("Ollama 返回了无效的零向量。", "format");
    return vector.map((x) => x / length);
  } finally {
    await observe?.respond({ ...stats, latencyMs: Math.round(performance.now() - started) });
  }
}

function dot(left, right) {
  if (left.length !== right.length) throw ollamaError("向量维数发生变化，请用固定模型重新采集。", "settings");
  let score = 0;
  for (let i = 0; i < left.length; i += 1) score += left[i] * right[i];
  return score;
}

export function topicCentroids(rounds) {
  const profiles = new Map();
  for (const round of rounds) {
    if (round.status !== "filed" || !round.vector) continue;
    if (!profiles.has(round.topicId)) profiles.set(round.topicId, {
      id: round.topicId, vector: new Float64Array(round.vector.length), count: 0, first: round.sequence,
    });
    const profile = profiles.get(round.topicId);
    for (const [i, value] of round.vector.entries()) profile.vector[i] += value;
    profile.count += 1;
  }
  for (const profile of profiles.values()) {
    const length = Math.sqrt(dot(profile.vector, profile.vector));
    if (length) profile.vector = profile.vector.map((x) => x / length);
  }
  return [...profiles.values()];
}

export function rankTopics(vector, profiles) {
  return profiles.map((profile) => ({ id: profile.id, score: dot(vector, profile.vector), first: profile.first }))
    .sort((left, right) => right.score - left.score || left.first - right.first);
}

export function embeddingDecision(ranking, threshold, sequence) {
  const [top] = ranking;
  if (top && top.score >= threshold) {
    return { action: "assign", topicId: top.id, summary: "", relations: [] };
  }
  const title = `第 ${sequence + 1} 轮话题`;
  return { action: "create", parentId: null, title, summary: "", scope: title, relations: [] };
}

export function embeddingHierarchy(profiles, threshold) {
  const ordered = [...profiles].sort((left, right) => right.count - left.count || left.first - right.first);
  const depths = new Map();
  const parents = ordered.map((profile, index) => {
    const potential = ordered.slice(0, index).filter(({ id }) => depths.get(id) < 2);
    const [best] = rankTopics(profile.vector, potential);
    const parent = best && best.score >= threshold ? best.id : null;
    depths.set(profile.id, parent ? depths.get(parent) + 1 : 0);
    return { id: profile.id, parent };
  });
  return { groups: [], parents, order: ordered.map(({ id }) => id), outline: null };
}
