import { hasId } from "./domain.js";

function entriesFromExport(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.conversations)) return data.conversations;
  if (data?.mapping) return [data];
  return [];
}

export function activeBranch(conversation) {
  const mapping = conversation.mapping;
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    throw new Error("这条导出对话缺少消息记录。");
  }
  let tip = conversation.current_node;
  if (tip == null) {
    const parents = new Set(Object.values(mapping).map((node) => node?.parent));
    const leaves = Object.keys(mapping).filter((id) => !parents.has(id));
    if (leaves.length !== 1) throw new Error("导出文件里有多个分支，无法判断应整理哪一条。");
    [tip] = leaves;
  }
  if (!hasId(tip)) throw new Error("导出对话的末条消息标识无效。");

  const branch = [];
  const seen = new Set();
  let child = null;
  for (let id = tip; id !== null;) {
    const node = hasId(id) && Object.hasOwn(mapping, id) ? mapping[id] : null;
    if (!node || seen.has(id) || (node.id != null && node.id !== id) ||
      (child && Array.isArray(node.children) && !node.children.includes(child))) {
      throw new Error("导出对话的消息链有缺口或顺序异常，无法确认从第一条开始。");
    }
    seen.add(id);
    branch.push(node);
    child = id;
    id = node.parent;
  }
  return branch.reverse();
}

const visibleRoles = new Set(["user", "assistant"]);
const textTypes = new Set(["text", "multimodal_text", "code"]);

function visibleMessage(message) {
  const role = message?.author?.role;
  if (!visibleRoles.has(role) || message.metadata?.is_visually_hidden_from_conversation ||
    message.metadata?.is_user_system_message || (message.recipient && message.recipient !== "all") ||
    message.channel === "analysis" ||
    ["thoughts", "reasoning_recap", "execution_output"].includes(message.content?.content_type)) return null;
  const { content } = message;
  const text = !content?.content_type || textTypes.has(content.content_type)
    ? Array.isArray(content?.parts)
      ? content.parts.filter((part) => typeof part === "string").map((part) => part.trim()).filter(Boolean).join("\n\n")
      : typeof content?.text === "string" ? content.text.trim() : ""
    : "";
  return { id: message.id, role, text };
}

export function extractArchivedConversation(data, conversationId) {
  const matches = entriesFromExport(data).filter((entry) =>
    (entry?.conversation_id ?? entry?.id) === conversationId);
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error("导出文件包含多份同一对话，请选择一份较新的导出。");

  const [conversation] = matches;
  return archiveFromMessages(activeBranch(conversation).map(({ message }) => message), conversationId, conversation.title).archive;
}

export function archiveFromMessages(rawMessages, conversationId, title) {
  const messages = rawMessages.map(visibleMessage).filter(Boolean);
  const ids = new Set();
  for (const { id } of messages) {
    if (!hasId(id) || ids.has(id)) throw new Error("导出对话有缺失或重复的原消息标识，无法核验。");
    ids.add(id);
  }
  const rounds = [];
  let question = null;
  let answerParts = [];
  let skippedQuestions = 0;
  function finishQuestion() {
    if (!question) return;
    if (!question.text || !answerParts.length) {
      skippedQuestions += 1;
      return;
    }
    rounds.push({
      question: { id: question.id, text: question.text },
      answer: { id: answerParts.at(-1).id, text: answerParts.map(({ text }) => text).join("\n\n") },
    });
  }
  for (const message of messages) {
    if (message.role === "user") {
      finishQuestion();
      question = message;
      answerParts = [];
    } else if (message.text) {
      answerParts.push(message);
    }
  }
  finishQuestion();
  if (!rounds.length) throw new Error("这条导出对话还没有可整理的完整文字问答。");
  return {
    ids,
    archive: {
      title: typeof title === "string" ? title : "",
      conversationId, rounds,
      coverage: {
        firstMessageId: messages[0].id, lastMessageId: messages.at(-1).id,
        messageCount: messages.length, skippedQuestions,
      },
    },
  };
}
