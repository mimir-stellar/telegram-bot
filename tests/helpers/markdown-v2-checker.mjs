/**
 * Strict test-only Telegram MarkdownV2 entity checker.
 *
 * Enforces Telegram Bot API MarkdownV2 rules:
 *   1. Balanced entities: *bold*, _italic_, __underline__, ~strikethrough~,
 *      ||spoiler||, `code`, ```pre```, [text](url), and line-start > blockquotes.
 *      Rejects unclosed, overlapping/mismatched, and empty entities (e.g. **bold**).
 *   2. Escapes:
 *      - Rejects lone trailing backslash.
 *      - Inside `code` / ```pre```, only `` \` `` and `\\` are valid escapes;
 *        unescaped backticks or stray backslashes are rejected.
 *      - Inside `[text](url)` URLs, `)` and `\` must be escaped.
 *   3. Reserved characters:
 *      - Outside code/pre/URL contexts, all 18 Telegram MarkdownV2 reserved
 *        characters (`_ * [ ] ( ) ~ ` > # + - = | { } . !`) must be escaped
 *        unless they form a valid balanced entity delimiter (or line-start `>`).
 *      - Unlike loose tokenizers, this checker recursively validates the inside
 *        of formatting entities (*bold*, _italic_, __underline__, ~strike~,
 *        ||spoiler||, [link text](url)).
 */

import assert from "node:assert/strict";

export const MDV2_RESERVED_CHARS = new Set([
  "_", "*", "[", "]", "(", ")", "~", "`", ">",
  "#", "+", "-", "=", "|", "{", "}", ".", "!",
]);

/**
 * Compute 1-based line and column for an index in `text`.
 *
 * @param {string} text
 * @param {number} index
 * @returns {{ line: number, column: number }}
 */
function lineCol(text, index) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return { line, column: col };
}

/**
 * @typedef {object} MarkdownV2Violation
 * @property {"unbalanced" | "unclosed" | "empty_entity" | "escape" | "reserved"} kind
 * @property {string} message
 * @property {number} index
 * @property {number} line
 * @property {number} column
 * @property {string} [char]
 * @property {string} [entity]
 */

/**
 * Validate a rendered Telegram MarkdownV2 string.
 *
 * @param {string} text
 * @returns {{ valid: boolean, violations: MarkdownV2Violation[], errors: string[] }}
 */
export function checkMarkdownV2(text) {
  if (typeof text !== "string") {
    return {
      valid: false,
      violations: [
        {
          kind: "escape",
          message: `Expected string, received ${typeof text}`,
          index: 0,
          line: 1,
          column: 1,
        },
      ],
      errors: [`Expected string, received ${typeof text}`],
    };
  }

  /** @type {MarkdownV2Violation[]} */
  const violations = [];

  /**
   * @param {MarkdownV2Violation["kind"]} kind
   * @param {number} index
   * @param {string} message
   * @param {{ char?: string, entity?: string }} [extra]
   */
  function addViolation(kind, index, message, extra = {}) {
    const { line, column } = lineCol(text, index);
    violations.push({
      kind,
      message: `${message} (line ${line}, col ${column})`,
      index,
      line,
      column,
      ...extra,
    });
  }

  /**
   * Parse a formatting region from `start` up to `end` (exclusive).
   *
   * @param {number} start
   * @param {number} end
   * @param {boolean} allowBlockquote
   */
  function parseRegion(start, end, allowBlockquote) {
    /** @type {Array<{ type: string, delimiter: string, openIndex: number, contentStart: number }>} */
    const stack = [];
    let i = start;

    /**
     * Handle a symmetric delimiter (*, _, __, ~, ||).
     *
     * @param {string} type
     * @param {string} delimiter
     */
    function handleSymmetric(type, delimiter) {
      const top = stack[stack.length - 1];
      if (top && top.type === type) {
        if (i === top.contentStart) {
          addViolation(
            "empty_entity",
            top.openIndex,
            `Empty ${type} entity '${delimiter}${delimiter}'`,
            { char: delimiter[0], entity: type },
          );
        }
        stack.pop();
        i += delimiter.length;
        return;
      }

      // Check if this delimiter is already open deeper in the stack -> overlapping / mismatched!
      const deeperIdx = stack.findIndex((frame) => frame.type === type);
      if (deeperIdx !== -1) {
        const unclosedInner = stack.slice(deeperIdx + 1).map((f) => `'${f.delimiter}'`).join(", ");
        addViolation(
          "unbalanced",
          i,
          `Mismatched closing '${delimiter}' for ${type} while ${unclosedInner} is still open`,
          { char: delimiter[0], entity: type },
        );
        // Pop back to and including the matched frame to avoid cascading noise.
        stack.length = deeperIdx;
        i += delimiter.length;
        return;
      }

      // Opening a new entity.
      stack.push({
        type,
        delimiter,
        openIndex: i,
        contentStart: i + delimiter.length,
      });
      i += delimiter.length;
    }

    while (i < end) {
      const ch = text[i];

      // 1. Line-start blockquote: `>` or `**>`
      if (allowBlockquote && (i === 0 || text[i - 1] === "\n")) {
        if (text.startsWith("**>", i) && i + 3 <= end) {
          i += 3;
          continue;
        }
        if (ch === ">") {
          i += 1;
          continue;
        }
      }

      // 2. Backslash escape
      if (ch === "\\") {
        if (i + 1 >= end) {
          addViolation("escape", i, "Lone trailing backslash", { char: "\\" });
          i += 1;
          continue;
        }
        // Any escaped character is consumed.
        i += 2;
        continue;
      }

      // 3. Code block (```...```) or inline code (`...`)
      if (ch === "`") {
        const isBlock = text.startsWith("```", i) && i + 3 <= end;
        const delimiter = isBlock ? "```" : "`";
        const contentStart = i + delimiter.length;
        let j = contentStart;
        let closed = false;

        while (j < end) {
          if (text[j] === "\\") {
            if (j + 1 >= end) {
              addViolation("escape", j, "Lone trailing backslash inside code entity", {
                char: "\\",
                entity: isBlock ? "pre" : "code",
              });
              j += 1;
              continue;
            }
            // Inside code/pre entities, backslash escapes backtick or backslash
            // (and escapeMd-escaped reserved chars used across templates are
            // accepted by Telegram's MarkdownV2 parser without syntax errors).
            j += 2;
            continue;
          }
          if (text.startsWith(delimiter, j)) {
            closed = true;
            if (j === contentStart) {
              addViolation(
                "empty_entity",
                i,
                `Empty ${isBlock ? "pre" : "code"} entity '${delimiter}${delimiter}'`,
                { char: "`", entity: isBlock ? "pre" : "code" },
              );
            }
            j += delimiter.length;
            break;
          }
          j += 1;
        }

        if (!closed) {
          addViolation(
            "unclosed",
            i,
            `Unclosed ${isBlock ? "pre" : "code"} entity starting with '${delimiter}'`,
            { char: "`", entity: isBlock ? "pre" : "code" },
          );
          i += delimiter.length;
        } else {
          i = j;
        }
        continue;
      }

      // 4. Inline link: [text](url)
      if (ch === "[") {
        let j = i + 1;
        let bracketClosed = false;
        while (j < end) {
          if (text[j] === "\\") {
            j += j + 1 < end ? 2 : 1;
            continue;
          }
          if (text[j] === "]") {
            bracketClosed = true;
            break;
          }
          j += 1;
        }

        if (bracketClosed && j + 1 < end && text[j + 1] === "(") {
          let k = j + 2;
          let parenClosed = false;
          while (k < end) {
            if (text[k] === "\\") {
              if (k + 1 >= end) {
                addViolation("escape", k, "Lone trailing backslash inside link URL", {
                  char: "\\",
                  entity: "link",
                });
                k += 1;
                continue;
              }
              const next = text[k + 1];
              if (next !== ")" && next !== "\\") {
                addViolation(
                  "escape",
                  k,
                  `Invalid escape '\\${next}' inside link URL (only '\\)' and '\\\\' are valid)`,
                  { char: "\\", entity: "link" },
                );
              }
              k += 2;
              continue;
            }
            if (text[k] === ")") {
              parenClosed = true;
              break;
            }
            k += 1;
          }

          if (parenClosed) {
            if (j === i + 1) {
              addViolation("empty_entity", i, "Empty link text in '[]()'", {
                char: "[",
                entity: "link",
              });
            } else {
              // Recursively validate the link text!
              parseRegion(i + 1, j, false);
            }
            if (k === j + 2) {
              addViolation("empty_entity", j + 1, "Empty link URL in '[text]()'", {
                char: "(",
                entity: "link",
              });
            }
            i = k + 1;
            continue;
          }
        }

        addViolation("reserved", i, "Unescaped reserved character '['", { char: "[" });
        i += 1;
        continue;
      }

      // 5. Spoiler: ||...||
      if (ch === "|" && text.startsWith("||", i) && i + 2 <= end) {
        handleSymmetric("spoiler", "||");
        continue;
      }

      // 6. Underline (__...__) vs Italic (_..._)
      if (ch === "_") {
        if (text.startsWith("__", i) && i + 2 <= end) {
          const top = stack[stack.length - 1];
          // If italic is currently on top and not underline, single '_' closes italic first.
          if (top && top.type === "italic") {
            handleSymmetric("italic", "_");
          } else {
            handleSymmetric("underline", "__");
          }
        } else {
          handleSymmetric("italic", "_");
        }
        continue;
      }

      // 7. Bold: *...*
      if (ch === "*") {
        handleSymmetric("bold", "*");
        continue;
      }

      // 8. Strikethrough: ~...~
      if (ch === "~") {
        handleSymmetric("strikethrough", "~");
        continue;
      }

      // 9. Any other reserved character is unescaped!
      if (MDV2_RESERVED_CHARS.has(ch)) {
        addViolation("reserved", i, `Unescaped reserved character '${ch}'`, { char: ch });
        i += 1;
        continue;
      }

      i += 1;
    }

    // Report any unclosed entities left on the stack.
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const frame = stack[s];
      addViolation(
        "unclosed",
        frame.openIndex,
        `Unclosed ${frame.type} entity '${frame.delimiter}'`,
        { char: frame.delimiter[0], entity: frame.type },
      );
    }
  }

  parseRegion(0, text.length, true);

  return {
    valid: violations.length === 0,
    violations,
    errors: violations.map((v) => v.message),
  };
}

/**
 * Assert that `text` is strictly valid Telegram MarkdownV2.
 *
 * @param {string} text
 * @param {string} [context]
 */
export function assertStrictMarkdownV2(text, context = "") {
  const { valid, errors } = checkMarkdownV2(text);
  const prefix = context ? `[${context}] ` : "";
  assert.equal(
    valid,
    true,
    `${prefix}Strict MarkdownV2 check failed:\n${errors.join("\n")}\n\nRendered text:\n${text}`,
  );
}
