// Sub-agent definition files (.claude/agents/<role>.md): only the model: line is ever changed (owner decision D5).

/** Role names that can be a plain file name. Plugin agents ("plugin:name") and anything with a path are not. */
export const ROLE_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const MODEL_VALUE = /^(sonnet|opus|haiku|inherit|claude-[a-z0-9.-]{3,40})$/;

/** The file with its frontmatter model: line set (added if missing). Undefined when there is no frontmatter. */
export function withAgentModel(text: string, model: string): { text: string; before?: string } | undefined {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!m) return undefined;
  const front = m[1];
  const line = front.match(/^model:.*$/m);
  const nextFront = line ? front.replace(/^model:.*$/m, `model: ${model}`) : `${front}\nmodel: ${model}`;
  return { text: text.replace(front, nextFront), before: line?.[0] };
}
