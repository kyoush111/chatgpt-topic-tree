export const allTopicsProvider = Object.freeze({
  name: "all-topics",
  async getCandidates({ topics, relations }) {
    const links = new Map(topics.map(({ id }) => [id, []]));
    for (const { from, to, type } of relations) {
      links.get(from)?.push({ targetId: to, type, direction: "out" });
      links.get(to)?.push({ targetId: from, type, direction: "in" });
    }
    return topics.map(({ id, title, summary, scope, parentId, active }) => ({
      id, title, scope, summary, parentId, active, relations: links.get(id),
    }));
  },
});
