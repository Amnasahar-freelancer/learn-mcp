// Splitting a policy document into one passage per numbered rule. Shared by
// add_policy_document and the embed script. No imports.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 50;
export const MAX_RULE_CHARS = 1000;

export type Rule = { line: number; content: string };

export class PolicyTextError extends Error {}

/**
 * Rules are lines that start with their number ("1." or "1)"); a following
 * line that is not numbered continues the rule before it. Lines before the
 * first rule (a heading, an introduction) are ignored. The numbers must run
 * 1, 2, 3 ... so that "line N" in a citation is rule N of the document.
 */
export function splitRules(text: string): Rule[] {
  if (typeof text !== "string" || !text.trim()) throw new PolicyTextError("The document is empty.");
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyTextError(`The document is too large: ${text.length} characters, the limit is ${MAX_DOCUMENT_CHARS}.`);
  }
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d{1,3})[.)]\s+(.+)$/.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (n !== rules.length + 1) {
        throw new PolicyTextError(`Rules must be numbered 1, 2, 3 ... in order; found ${n} where ${rules.length + 1} was expected.`);
      }
      rules.push({ line: n, content: m[2].trim() });
    } else if (rules.length > 0) {
      rules[rules.length - 1].content += " " + line;
    }
  }
  if (rules.length === 0) throw new PolicyTextError('No numbered rules found. Write one rule per line, starting "1.", "2.", ...');
  if (rules.length > MAX_RULES) throw new PolicyTextError(`Too many rules: ${rules.length}, the limit is ${MAX_RULES}.`);
  const long = rules.find((r) => r.content.length > MAX_RULE_CHARS);
  if (long) throw new PolicyTextError(`Rule ${long.line} is too long: ${long.content.length} characters, the limit is ${MAX_RULE_CHARS}.`);
  return rules;
}
