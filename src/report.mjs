export function overall(rules) {
  if (rules.some((rule) => rule.status === "FAIL")) return "FAIL";
  if (rules.length === 0 || rules.some((rule) => rule.status !== "PASS")) return "INCONCLUSIVE";
  return "PASS";
}

export const exitCodes = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 };

export function asText({ status, rules }) {
  const lines = rules.flatMap((rule) => [`${rule.status.padEnd(14)}${rule.title}  (${rule.id})`, `${" ".repeat(14)}${rule.reason}`, ""]);
  if (status === "PASS") lines.push("A pass means these tries showed no violation, not that there is none.");
  if (status === "INCONCLUSIVE") lines.push("Fix the setup and run again. Inconclusive is not a pass.");
  return lines.join("\n").trimEnd();
}
