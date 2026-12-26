/**
 * Runs `fn` and names the prompt behind the governed calls it makes.
 *
 * `ref` is your own ID for the prompt, such as a message or trace ID: 1 to 128
 * letters, digits, `.`, `_`, `:` or `-`. Thoth records it with each decision, so
 * a reviewer can find the prompt in your logs. Never pass the prompt itself. The
 * ID never affects a decision, and one that does not fit is left out with a
 * warning.
 */
export declare function withPromptRef<T>(ref: string, fn: () => T): T;
/** The prompt ID of the innermost withPromptRef() block, if any. */
export declare function currentPromptRef(): string | undefined;
//# sourceMappingURL=prompt-ref.d.ts.map