const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes user-provided text before interpolating it into an HTML email body. */
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

/** Normalizes an untrusted request body field into a trimmed string. */
export const toText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Removes line breaks and control characters so the value is safe in a single-line header such as a subject. */
export const toSingleLine = (value: string): string =>
  Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  })
    .join("")
    .replace(/ {2,}/g, " ")
    .trim();
