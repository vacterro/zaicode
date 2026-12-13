import { z } from "zod";

/** A key the schema does not list, reported at any depth of the parsed value. */
interface UnknownKeysIssue {
  readonly path: readonly PropertyKey[];
  readonly keys: readonly string[];
}

// A union of unions can report its unknown keys one layer at a time.
const MAX_PASSES = 4;

function withoutKeys(value: unknown, path: readonly PropertyKey[], keys: readonly string[]): unknown {
  if (value === null || typeof value !== "object") return value;
  const [head, ...rest] = path;
  if (head !== undefined) {
    if (Array.isArray(value)) {
      return value.map((item, index) => (index === head ? withoutKeys(item, rest, keys) : item));
    }
    return { ...value, [head]: withoutKeys((value as Record<PropertyKey, unknown>)[head], rest, keys) };
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

/**
 * The agent that writes these messages adds facts over time. Read strictly, one field the reader
 * does not list yet costs the whole message, and a lost "turn failed" leaves a finished turn
 * running. Only the unknown field is dropped here; every other defect still refuses the message.
 */
export function ignoringUnknownKeys<T extends z.ZodType>(schema: T) {
  return z.unknown().transform((input, context): z.output<T> => {
    let value = input;
    let parsed = schema.safeParse(value);
    for (let pass = 0; pass < MAX_PASSES && !parsed.success; pass += 1) {
      const unknown: UnknownKeysIssue[] = [];
      for (const issue of parsed.error.issues) {
        if (issue.code === "unrecognized_keys") unknown.push({ path: issue.path, keys: issue.keys });
      }
      if (unknown.length === 0) break;
      for (const { path, keys } of unknown) value = withoutKeys(value, path, keys);
      parsed = schema.safeParse(value);
    }
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      context.addIssue({ code: "custom", message: issue.message, path: [...issue.path] });
    }
    return z.NEVER;
  });
}
