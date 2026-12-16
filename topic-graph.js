const CARD_WIDTH = 136;
const CARD_HEIGHT = 62;
const COLUMN = 160;
const ROW = 108;
const MARGIN = 20;

export function graphLayout(topics, conversationTitle) {
  const ids = new Set(topics.map(({ id }) => id));
  const branches = new Map();
  for (const topic of topics) {
    const parent = ids.has(topic.parentId) ? topic.parentId : null;
    if (!branches.has(parent)) branches.set(parent, []);
    branches.get(parent).push(topic);
  }
  for (const siblings of branches.values()) siblings.sort((left, right) =>
    (left.outlineRank ?? Number.MAX_SAFE_INTEGER) - (right.outlineRank ?? Number.MAX_SAFE_INTEGER));

  const roots = branches.get(null) ?? [];
  const positions = [];
  let nextColumn = 0;
  let lastDepth = 0;
  function place(topic, depth, parentId) {
    const children = branches.get(topic.id) ?? [];
    const begin = nextColumn;
    for (const child of children) place(child, depth + 1, topic.id);
    if (!children.length) nextColumn += 1;
    const middle = (begin + nextColumn - 1) / 2;
    positions.push({ topic, parentId, depth,
      x: MARGIN + middle * COLUMN, y: MARGIN + depth * ROW });
    lastDepth = Math.max(lastDepth, depth);
  }

  const overviewId = "conversation-overview";
  const hasOverview = roots.length > 1;
  for (const root of roots) place(root, hasOverview ? 1 : 0, hasOverview ? overviewId : null);
  if (hasOverview) {
    positions.push({
      topic: { id: overviewId, title: conversationTitle || "当前对话" },
      overview: true, parentId: null, depth: 0,
      x: MARGIN + (nextColumn - 1) * COLUMN / 2, y: MARGIN,
    });
  }
  positions.sort((left, right) => left.depth - right.depth || left.x - right.x);
  return {
    width: MARGIN * 2 + Math.max(0, nextColumn - 1) * COLUMN + CARD_WIDTH,
    height: MARGIN * 2 + lastDepth * ROW + CARD_HEIGHT,
    positions,
  };
}

const svg = (tag) => document.createElementNS("http://www.w3.org/2000/svg", tag);

export function topicGraph({ topics, relations, conversationTitle, outline, selected, state, onSelect, onOrganize, onWide, hierarchyStatus }) {
  const key = JSON.stringify([topics, relations, conversationTitle, outline, selected, Boolean(onOrganize), Boolean(onWide), hierarchyStatus]);
  if (state.key === key && state.section) return state.section;
  state.key = key;
  const model = graphLayout(topics, outline?.title || conversationTitle);
  const byId = new Map(model.positions.map((point) => [point.topic.id, point]));
  const selectedPath = new Set();
  for (let point = byId.get(selected); point; point = byId.get(point.parentId)) selectedPath.add(point.topic.id);

  const isNew = !state.section;
  const section = state.section ??= document.createElement("section");
  section.className = "graph-card";
  section.setAttribute("aria-label", "话题图谱");
  const toolbar = state.toolbar ??= document.createElement("div");
  toolbar.className = "graph-toolbar";

  const scroller = state.scroller ??= document.createElement("div");
  scroller.className = "graph-scroll";
  scroller.tabIndex = 0;
  scroller.setAttribute("aria-label", "话题图谱，可滚动或拖动空白处");
  const extent = state.extent ??= document.createElement("div");
  extent.className = "graph-extent";
  const world = document.createElement("div");
  world.className = "graph-world";
  world.style.width = model.width + "px";
  world.style.height = model.height + "px";
  const edges = svg("svg");
  edges.setAttribute("width", String(model.width));
  edges.setAttribute("height", String(model.height));
  edges.setAttribute("aria-hidden", "true");
  edges.classList.add("graph-edges");
  const solid = svg("g");
  const dotted = svg("g");
  edges.append(dotted, solid);

  function connect(layer, path, cssClass) {
    const line = svg("path");
    line.setAttribute("d", path);
    line.setAttribute("class", cssClass);
    layer.append(line);
  }

  for (const point of model.positions) {
    const parent = byId.get(point.parentId);
    if (!parent) continue;
    const x = parent.x + CARD_WIDTH / 2;
    const y = parent.y + CARD_HEIGHT;
    const toX = point.x + CARD_WIDTH / 2;
    const toY = point.y - 3;
    const mid = (y + toY) / 2;
    const active = selectedPath.has(point.topic.id);
    const css = active ? "graph-line path-active" : "graph-line";
    connect(solid, `M ${x} ${y} C ${x} ${mid}, ${toX} ${mid}, ${toX} ${toY} m -3 -5 l 3 5 l 3 -5`, css);
  }
  for (const relation of relations) {
    const from = byId.get(relation.from);
    const to = byId.get(relation.to);
    if (!from || !to) continue;
    const facingRight = to.x > from.x;
    const sameColumn = from.x === to.x;
    const a = from.x + (facingRight || sameColumn ? CARD_WIDTH : 0);
    const b = to.x + (!facingRight ? CARD_WIDTH : 0);
    const aY = from.y + CARD_HEIGHT / 2;
    const bY = to.y + CARD_HEIGHT / 2;
    const pull = sameColumn ? 37 : (b - a) / 3;
    const active = from.topic.id === selected || to.topic.id === selected;
    connect(dotted, `M ${a} ${aY} C ${a + pull} ${aY - 17}, ${b + (sameColumn ? pull : -pull)} ${bY - 17}, ${b} ${bY}`,
      active ? "graph-cross cross-active" : "graph-cross");
  }
  world.append(edges);

  for (const point of model.positions) {
    const { topic, depth, overview, x, y } = point;
    const tile = document.createElement(overview ? "div" : "button");
    tile.className = `graph-node${overview || depth === 0 ? " graph-root" : ""}`;
    if (topic.structural && !topic.turnCount) tile.classList.add("graph-structure");
    tile.style.cssText = `left:${x}px;top:${y}px;width:${CARD_WIDTH}px;height:${CARD_HEIGHT}px`;
    if (!overview) {
      tile.type = "button";
      tile.dataset.focusKey = `topic-${topic.id}`;
      tile.classList.add("topic-title");
      tile.setAttribute("aria-pressed", String(topic.id === selected));
      tile.addEventListener("click", () => onSelect(topic.id));
    }
    const title = document.createElement("span");
    title.className = "graph-node-title";
    title.textContent = topic.title;
    tile.title = topic.title;
    tile.append(title);
    if (topic.turnCount) {
      const count = document.createElement("span");
      count.className = "graph-node-count";
      count.textContent = `${topic.turnCount} 轮`;
      tile.append(count);
    }
    world.append(tile);
  }

  function control(label, title, handler) {
    const button = document.createElement("button");
    button.className = "graph-control";
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", title);
    button.title = title;
    button.addEventListener("click", handler);
    return button;
  }

  const fitScale = () => {
    const availableHeight = Number.parseFloat(getComputedStyle(scroller).maxHeight) || window.innerHeight;
    const maximum = document.body.classList.contains("wide-mode") ? 1.25 : 1;
    return Math.min(maximum, Math.max(0.45, Math.min(
      (scroller.clientWidth - 8) / model.width, (availableHeight - 8) / model.height,
    )));
  };
  function redraw(scale, preserve = false) {
    const middle = (scroller.scrollLeft + scroller.clientWidth / 2 - (state.origin ?? 0)) / (state.displayedScale ?? 1);
    const middleY = (scroller.scrollTop + scroller.clientHeight / 2) / (state.displayedScale ?? 1);
    state.displayedScale = scale;
    const origin = state.origin = Math.max(0, (scroller.clientWidth - model.width * scale) / 2);
    world.style.transform = `translateX(${origin}px) scale(${scale})`;
    extent.style.width = `${Math.max(scroller.clientWidth, model.width * scale)}px`;
    extent.style.height = `${model.height * scale}px`;
    if (preserve) {
      scroller.scrollLeft = middle * scale + origin - scroller.clientWidth / 2;
      scroller.scrollTop = middleY * scale - scroller.clientHeight / 2;
    } else if (!state.dragging) {
      const focus = byId.get(selected) ?? model.positions[0];
      scroller.scrollLeft = state.left ?? ((focus?.x ?? 0) + CARD_WIDTH / 2) * scale + origin - scroller.clientWidth / 2;
      scroller.scrollTop = state.top;
    }
  }
  function zoom(change) {
    state.scale = Math.min(1.55, Math.max(0.4, (state.displayedScale ?? 1) + change));
    redraw(state.scale, true);
  }
  const legend = document.createElement("div");
  legend.className = "graph-legend";
  for (const [label, cls] of [["从总到分", "hierarchy-legend"], ["跨话题", "relation-legend"]]) {
    const item = document.createElement("span");
    item.className = cls;
    item.textContent = label;
    legend.append(item);
  }
  const controls = document.createElement("div");
  controls.className = "graph-controls";
  controls.append(control("−", "缩小图谱", () => zoom(-0.15)),
    control("+", "放大图谱", () => zoom(0.15)),
    control("适应", "让图谱适应窗口", () => { state.scale = fitScale(); redraw(state.scale, true); }));
  if (onWide) {
    const wide = control("宽屏打开", "在新标签页打开宽屏图谱", onWide);
    wide.classList.add("graph-wide");
    controls.append(wide);
  }
  if (onOrganize) {
    const organize = control("重整层级", "用模型重新整理概念层级", onOrganize);
    organize.dataset.focusKey = "organize-topics";
    controls.append(organize);
  }
  toolbar.replaceChildren(legend, controls);
  extent.replaceChildren(world);
  const overview = state.overview ??= document.createElement("p");
  overview.className = "graph-overview";
  overview.hidden = !outline?.scope;
  overview.textContent = outline?.scope || "";
  const status = state.status ??= document.createElement("p");
  status.className = "graph-status";
  status.hidden = !hierarchyStatus;
  status.textContent = hierarchyStatus || "";
  state.redraw = () => { if (world.isConnected) redraw(state.scale ?? Math.max(0.68, fitScale())); };
  if (isNew) {
    scroller.append(extent);
    section.append(overview, toolbar, scroller, status);
    bindGraphNavigation(scroller, extent, state);
  }
  requestAnimationFrame(state.redraw);
  return section;
}

function bindGraphNavigation(scroller, extent, state) {
  scroller.addEventListener("scroll", () => {
    if (scroller.isConnected) {
      state.left = scroller.scrollLeft;
      state.top = scroller.scrollTop;
    }
  }, { passive: true });
  let lastWidth = 0;
  const observer = new ResizeObserver(() => {
    if (scroller.clientWidth && lastWidth !== scroller.clientWidth) {
      lastWidth = scroller.clientWidth;
      state.redraw?.();
    }
  });
  observer.observe(scroller);
  let pointer = null;
  scroller.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !extent.contains(event.target) || event.target.closest?.("button")) return;
    const bounds = scroller.getBoundingClientRect();
    if (event.clientX >= bounds.left + scroller.clientWidth || event.clientY >= bounds.top + scroller.clientHeight) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
  });
  scroller.addEventListener("pointermove", (event) => {
    if (pointer?.id !== event.pointerId) return;
    const x = event.clientX - pointer.x;
    const y = event.clientY - pointer.y;
    if (!state.dragging) {
      if (Math.hypot(x, y) < 5) return;
      scroller.setPointerCapture(event.pointerId);
      scroller.classList.add("dragging");
      state.dragging = true;
    }
    scroller.scrollLeft = pointer.left - x;
    scroller.scrollTop = pointer.top - y;
  });
  const endDrag = () => {
    pointer = null;
    state.dragging = false;
    scroller.classList.remove("dragging");
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) scroller.addEventListener(event, endDrag);
  scroller.addEventListener("pointerleave", () => { if (!state.dragging) endDrag(); });
}
