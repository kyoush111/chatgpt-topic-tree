export const RELATION_TYPES = Object.freeze({
  comparison: "对比",
  prerequisite: "前置",
  related: "关联",
});

export const LIMITS = Object.freeze({ title: 48, scope: 140, summary: 180, reason: 180 });

export function oneLine(value) {
  return value.replace(/\s+/gu, " ").trim();
}

export function preview(value, length = 100) {
  const normalized = oneLine(value);
  if (normalized.length <= length) return normalized;
  return Array.from(normalized).slice(0, length - 1).join("") + "…";
}

export function hasId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value);
}

export async function sha256(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function orderedTurns(turns) {
  const allHavePageOrder = turns.length > 0 && turns.every((turn) => Number.isInteger(turn.pageOrder));
  return [...turns].sort((left, right) => (
    (allHavePageOrder ? left.pageOrder - right.pageOrder : 0) || left.sequence - right.sequence
  ));
}

export function emptyTree(conversationId) {
  return { conversationId, nodes: [], relations: [] };
}

function relationWithSource(sourceId, relation) {
  const { targetId, type, direction, reason } = relation;
  let from = sourceId;
  let to = targetId;
  if (type === "prerequisite" ? direction === "in" : from > to) {
    [from, to] = [to, from];
  }
  return { from, to, type, reason };
}

function combineSummaries(summaries) {
  const distinct = [...new Set(summaries)];
  return distinct.length <= 3 ? distinct : [distinct[0], ...distinct.slice(-2)];
}

export function refreshTree(tree, turns) {
  const nodes = new Map(tree.nodes.map((node) => [node.id, node]));
  const summaries = new Map();
  const relations = new Map();

  for (const turn of orderedTurns(turns)) {
    if (turn.status !== "filed" || !nodes.has(turn.topicId)) continue;
    if (!summaries.has(turn.topicId)) summaries.set(turn.topicId, []);
    summaries.get(turn.topicId).push(turn.summary);

    for (const proposed of turn.relations) {
      if (!nodes.has(proposed.targetId) || proposed.targetId === turn.topicId) continue;
      const edge = relationWithSource(turn.topicId, proposed);
      relations.set(JSON.stringify([edge.from, edge.to, edge.type]), edge);
    }
  }

  const visibleIds = new Set();
  function showWithAncestors(nodeId) {
    while (nodes.has(nodeId) && !visibleIds.has(nodeId)) {
      visibleIds.add(nodeId);
      nodeId = nodes.get(nodeId).parentId;
    }
  }
  for (const id of summaries.keys()) showWithAncestors(id);
  for (const edge of relations.values()) {
    showWithAncestors(edge.from);
    showWithAncestors(edge.to);
  }

  for (const node of tree.nodes) {
    const contributions = summaries.get(node.id) ?? [];
    node.active = visibleIds.has(node.id);
    node.turnCount = contributions.length;
    node.summary = contributions.length ? combineSummaries(contributions) : [node.scope];
  }
  tree.relations = [...relations.values()];
}

export function hierarchyKey(tree) {
  const active = tree.nodes.filter((node) => node.active && (!node.structural || node.turnCount > 0));
  if (active.length < 2) return null;
  const evidence = active.map(({ id, turnCount }) => `${id}:${Math.max(0, Math.floor(((turnCount ?? 0) - 1) / 4))}`);
  return `outline-2|${evidence.sort().join("|")}`;
}

export function applyHierarchy(tree, proposal) {
  const nodes = new Map(tree.nodes.map((node) => [node.id, { ...node }]));
  const originalIds = new Set(nodes.keys());
  const groups = new Map();
  const normalizedName = (value) => oneLine(value).normalize("NFKC").toLocaleLowerCase("zh-CN");

  for (const { key, title, scope } of proposal.groups) {
    if (/^(?:其他(?:话题)?|杂项|概述|主题(?:概览)?|一般讨论|miscellaneous|other|overview|general)$/iu.test(normalizedName(title))) {
      return false;
    }
    const existing = [...nodes.values()].find((node) => node.structural && !node.active &&
      normalizedName(node.title) === normalizedName(title));
    const id = existing?.id ?? crypto.randomUUID();
    if ([...groups.values()].includes(id)) return false;
    groups.set(key, id);
    nodes.set(id, { ...existing, id, title, scope, parentId: null, structural: true });
  }

  for (const { key, parent } of proposal.groups) nodes.get(groups.get(key)).parentId = groups.get(parent) ?? parent;
  for (const { id, parent } of proposal.parents) {
    if (!nodes.has(id)) return false;
    nodes.get(id).parentId = groups.get(parent) ?? parent;
  }

  const groupIds = new Set(groups.values());
  const descendants = new Map([...groupIds].map((id) => [id, 0]));
  const contentBranches = new Map([...groupIds].map((id) => [id, new Set()]));
  for (const node of nodes.values()) {
    const visited = new Set([node.id]);
    let child = node.id;
    for (let parent = node.parentId; parent !== null; parent = nodes.get(parent).parentId) {
      if (!nodes.has(parent) || visited.has(parent)) return false;
      visited.add(parent);
      if (groupIds.has(parent) && originalIds.has(node.id) && node.active &&
        (!node.structural || node.turnCount > 0)) {
        descendants.set(parent, descendants.get(parent) + 1);
        contentBranches.get(parent).add(child);
      }
      child = parent;
    }
  }
  if ([...descendants.values()].some((count) => count < 2)) return false;
  for (const branches of contentBranches.values()) {
    if (branches.size !== 1) continue;
    const onlyChild = nodes.get(branches.values().next().value);
    if (onlyChild.structural && !onlyChild.turnCount) return false;
  }

  const newNames = new Set();
  for (const node of nodes.values()) {
    const atLevel = JSON.stringify([node.parentId, normalizedName(node.title)]);
    if (groupIds.has(node.id)) {
      if (newNames.has(atLevel) || [...nodes.values()].some((other) => other.id !== node.id &&
        !groupIds.has(other.id) && other.active && other.parentId === node.parentId &&
        normalizedName(other.title) === normalizedName(node.title))) return false;
      newNames.add(atLevel);
    }
    if (node.parentId && (groupIds.has(node.id) || groupIds.has(node.parentId)) &&
      normalizedName(node.title) === normalizedName(nodes.get(node.parentId).title)) return false;
  }
  if (proposal.order?.length) {
    const ranks = new Map(proposal.order.map((ref, index) => [groups.get(ref) ?? ref, index]));
    for (const node of nodes.values()) node.outlineRank = ranks.get(node.id) ?? null;
  }
  tree.nodes = [...nodes.values()];
  if (proposal.outline) tree.outline = proposal.outline;
  return true;
}

export function textSignature(value) {
  const text = oneLine(value);
  return { length: text.length, start: text.slice(0, 140), end: text.slice(-100) };
}

function matchingTitle(tree, title, parentId) {
  function name(value) {
    return oneLine(value).normalize("NFKC").toLocaleLowerCase("zh-CN");
  }
  return tree.nodes.find((node) => node.parentId === parentId && name(node.title) === name(title));
}

export function ensureParent(tree, parentId) {
  const byId = new Map(tree.nodes.map((node) => [node.id, node]));
  const visited = new Set();
  while (parentId !== null) {
    const parent = byId.get(parentId);
    if (!parent || visited.has(parentId)) throw new Error("父话题已失效或存在循环，请重新选择。");
    visited.add(parentId);
    parentId = parent.parentId;
  }
}

export function applyDecision(tree, turn, decision, { manual = false } = {}) {
  if (decision.action === "create") {
    ensureParent(tree, decision.parentId);
    const duplicate = matchingTitle(tree, decision.title, decision.parentId);
    if (duplicate) {
      if (manual) throw new Error("这一层已有同名话题，可直接归入已有话题。");
      decision = {
        action: "review",
        reason: "这一层已有同名话题，请确认这轮问答的归属。",
        candidateIds: [duplicate.id],
        suggestedTitle: decision.title,
        summary: decision.summary,
      };
    }
  }

  turn.error = null;
  turn.summary = decision.summary;
  if (decision.action === "review") {
    turn.status = "review";
    turn.review = {
      reason: decision.reason,
      candidateIds: decision.candidateIds,
      suggestedTitle: decision.suggestedTitle,
    };
    return;
  }

  let topicId = decision.topicId;
  if (decision.action === "create") {
    topicId = crypto.randomUUID();
    tree.nodes.push({
      id: topicId,
      title: decision.title,
      scope: decision.scope,
      parentId: decision.parentId,
    });
  } else if (!tree.nodes.some((node) => node.id === topicId)) {
    throw new Error("话题已失效，请重新选择。");
  }
  turn.status = "filed";
  turn.topicId = topicId;
  turn.review = null;
  turn.relations = decision.relations.filter((relation) => relation.targetId !== topicId);
}

export function manualDecision(input, turn) {
  const basic = { summary: turn.summary || turn.questionPreview, relations: [] };
  if (input?.action === "assign" && hasId(input.topicId)) {
    return { ...basic, action: "assign", topicId: input.topicId };
  }
  if (input?.action === "create" && typeof input.title === "string" && typeof input.scope === "string") {
    const title = oneLine(input.title);
    const scope = oneLine(input.scope) || title;
    if (title && title.length <= LIMITS.title && scope.length <= LIMITS.scope &&
      (input.parentId === null || hasId(input.parentId))) {
      return { ...basic, action: "create", title, scope, parentId: input.parentId };
    }
  }
  throw new Error("请填写有效的话题名称，或选择已有话题。");
}
