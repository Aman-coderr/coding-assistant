import { interrupt } from "@langchain/langgraph";

export function humanInputNode(state) {
  const questions = state.pmQuestions;
  if (!questions?.length) return {};
  const answer = interrupt({ kind: "clarification", questions });
  return {
    pmConversation: [{ role: "user", answers: answer }],
    pmStatus: "idle",
  };
}
