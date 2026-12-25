/** The class and code of an error, for the log. Its text may hold connection
 *  details or a contact's data, so it is not written there. */
export function errorKind(err: unknown): string {
  try {
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    const parts = [name, code].map(String).filter((part) => /^-?\w{1,60}$/.test(part) && part !== "undefined");
    return parts.join(" ") || "unknown error";
  } catch {
    return "unknown error"; // an error whose own fields throw
  }
}
