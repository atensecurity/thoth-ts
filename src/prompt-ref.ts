import { AsyncLocalStorage } from "node:async_hooks";

// The enforcer keeps the same shape: no spaces, so prompt text cannot be sent in its place.
const PROMPT_REF_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;

const promptRefStore = new AsyncLocalStorage<{ ref?: string }>();

/**
 * Runs `fn` and names the prompt behind the governed calls it makes.
 *
 * `ref` is your own ID for the prompt, such as a message or trace ID: 1 to 128
 * letters, digits, `.`, `_`, `:` or `-`. Thoth records it with each decision, so
 * a reviewer can find the prompt in your logs. Never pass the prompt itself. The
 * ID never affects a decision, and one that does not fit is left out with a
 * warning.
 */
export function withPromptRef<T>(ref: string, fn: () => T): T {
  const valid = typeof ref === "string" && PROMPT_REF_SHAPE.test(ref);
  if (!valid) {
    // The value is not logged: it may be the prompt.
    console.warn(
      "thoth: withPromptRef() needs an ID of 1 to 128 letters, digits, '.', '_', ':' or '-'; it is left out",
    );
  }
  // An ID that does not fit never leaves an outer block's ID on these calls.
  return promptRefStore.run(valid ? { ref } : {}, fn);
}

/** The prompt ID of the innermost withPromptRef() block, if any. */
export function currentPromptRef(): string | undefined {
  return promptRefStore.getStore()?.ref;
}
