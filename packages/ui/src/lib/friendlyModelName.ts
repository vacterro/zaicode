/**
 * T-830: a model as a person names it. Providers list ids ("deepseek/deepseek-v4.1-flash",
 * "zai-glm-5-3", "amazon/ergo-1.0:free"); the choice of a model showed them raw. A name the
 * operator or the provider wrote for people is left alone, and the id stays in the tooltip.
 */

/** Words whose usual spelling is not "first letter up". */
const SPELLING: Readonly<Record<string, string>> = {
  ai: "AI",
  chatgpt: "ChatGPT",
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  llm: "LLM",
  minimax: "MiniMax",
  moe: "MoE",
  openai: "OpenAI",
  oss: "OSS",
  tts: "TTS",
  vl: "VL",
  xai: "xAI",
};

function word(token: string): string {
  const known = SPELLING[token];
  if (known) return known;
  // Sizes ("14b", "8x7b", "a3b") and compression marks ("iq3", "q4", "fp16").
  if (/^[a-z]?\d+(x\d+)?b$/.test(token))
    return token.replace(/b$/, "B").replace(/^[a-z]/, (c) => c.toUpperCase());
  if (/^(i?q|fp|int)\d+$/.test(token)) return token.toUpperCase();
  // OpenAI writes its "o" models small.
  if (/^o\d/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

export function friendlyModelName(raw: string): string {
  const trimmed = raw.trim();
  // With a space in it, it is a name already.
  if (!trimmed || /\s/.test(trimmed)) return raw;
  const id = trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
  // "GLM-5.3", "SAIFREN": spelled by a person; only the owner in front goes.
  if (/[^a-z0-9._:@-]/.test(id)) return id;
  let tokens = id.split(/[-_:@]+/).filter(Boolean);
  if (tokens[0] === "zai" && tokens[1] === "glm") tokens = tokens.slice(1);
  let free = false;
  if (tokens.length > 1 && tokens.at(-1) === "free") {
    free = true;
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length > 1 && tokens.at(-1) === "latest") tokens = tokens.slice(0, -1);
  const words: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    // "5-3" and "v4-1" are versions whose dot the provider could not write.
    if (next && /^v?\d{1,2}$/.test(token) && /^\d{1,2}$/.test(next)) {
      words.push(`${word(token)}.${next}`);
      index += 1;
    } else words.push(word(token));
  }
  return words.length > 0 ? `${words.join(" ")}${free ? " (free)" : ""}` : raw;
}

/**
 * The names of one provider's list. `given` is what somebody called the model; providers that
 * only echo the id there count as having given none. Two ids that would read the same keep
 * their ids.
 */
export function friendlyModelNames(
  models: readonly { id: string; given?: string | null | undefined }[],
): string[] {
  const names = models.map(({ id, given }) => {
    const own = given?.trim();
    return own && !id.endsWith(own) ? own : friendlyModelName(id);
  });
  return names.map((name, index) =>
    names.some((other, at) => at !== index && other === name) ? models[index]!.id : name,
  );
}
