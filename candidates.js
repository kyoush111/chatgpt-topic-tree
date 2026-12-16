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

import {rankTopics} from "./embedding.js";

// Take the union for a batch. Keep unindexed topics eligible during upgrades.
export function shortlist(available,profiles,vectors,k){
  const known=new Set(profiles.map(p=>p.id));
  const keep=new Set(available.filter(t=>!known.has(t.id)).map(t=>t.id));
  for(const v of vectors) for(const t of rankTopics(v,profiles).slice(0,k))keep.add(t.id);
  return available.filter(t=>keep.has(t.id)).map(t=>({...t,
    parentId:keep.has(t.parentId)?t.parentId:null,
    relations:t.relations.filter(r=>keep.has(r.targetId))
  }));
}
