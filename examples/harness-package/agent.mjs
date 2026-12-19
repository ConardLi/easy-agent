/**
 * expense-desk: a Harness package. The Agent checks travel expenses against
 * the policy this package ships (`policy.md`) and files the claims the
 * policy pays. It writes no code and runs no command.
 *
 *   eagent --harness examples/harness-package -p "I took a taxi to the airport on 1 December: 42 EUR, receipt kept."
 *
 * Easy Agent imports this module, calls its default export with its define
 * functions and `root` (this package's directory, wherever it is installed),
 * and runs the `defineHarness()` definition it returns. The module imports
 * nothing from Easy Agent, so the definition belongs to whichever Easy Agent
 * loads it: the CLI, the SDK (`loadHarnessPackage()`), RPC, or ACP.
 *
 * The Agent builds on the built-in `minimal` and keeps only its own two
 * tools: `CheckExpense` (read-only) and `FileClaim`, which writes a claim to
 * `claims/` in the working directory. The policy text goes into the system
 * prompt; the claims already filed are read again every turn; a permission
 * step lets `FileClaim` through only for expenses the policy pays.
 *
 * Filing a claim changes the workspace, so the step's "allow" counts only in
 * a trusted workspace. Elsewhere the call needs a confirmation, which `-p`
 * denies: trust the directory, or pass `--trust-project-config` for one run.
 * A deny rule in the settings, such as `FileClaim(flight)`, wins over the step.
 *
 * The module runs in the Easy Agent process with its privileges, like any
 * package you install.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The limits in the policy's table, by category: the most it pays per item
 * and the amount above which it needs a receipt.
 * @param {string} text The policy file.
 */
export function parsePolicy(text) {
  /** @type {Map<string, { limit: number, receiptAbove: number }>} */
  const limits = new Map();
  for (const line of text.split(/\r?\n/)) {
    const row = /^\|\s*([a-z]+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|$/.exec(line.trim());
    if (row) limits.set(row[1], { limit: Number(row[2]), receiptAbove: Number(row[3]) });
  }
  return limits;
}

/**
 * Why the policy does not pay an expense, or undefined when it does.
 * @param {ReturnType<typeof parsePolicy>} policy
 * @param {{ category: string, amount: number, receipt: boolean }} expense
 * @returns {string | undefined}
 */
export function whyNotPaid(policy, expense) {
  const rule = policy.get(expense.category);
  if (!rule) return `the policy has no category "${expense.category}"`;
  if (!(expense.amount > 0)) return "the amount must be more than 0";
  if (expense.amount > rule.limit) return `${expense.category} is limited to ${rule.limit} EUR`;
  if (expense.amount > rule.receiptAbove && !expense.receipt) {
    return `${expense.category} above ${rule.receiptAbove} EUR needs a receipt`;
  }
  return undefined;
}

/** @param {import("eagent/sdk").HarnessPackageApi} api */
export default async function expenseDesk({
  defineHarness,
  defineTool,
  definePromptSection,
  defineContextSource,
  definePermissionStep,
  root,
}) {
  // A file the package ships, read from wherever the package is installed.
  const policyText = await readFile(path.join(root, "policy.md"), "utf8");
  const policy = parsePolicy(policyText);
  const expenseFields = {
    category: { type: "string", enum: [...policy.keys()] },
    amount: { type: "number", description: "Amount in EUR" },
    receipt: { type: "boolean", description: "Whether there is a receipt" },
  };

  const checkExpense = defineTool({
    name: "CheckExpense",
    description: "Check one expense against the travel policy. Returns whether the policy pays it, and why not.",
    inputSchema: { type: "object", properties: expenseFields, required: ["category", "amount", "receipt"] },
    // Reads nothing and changes nothing, so it runs without a confirmation.
    capabilities: { planModeAllowed: true },
    readOnly: true,
    /** @param {{ category: string, amount: number, receipt: boolean }} input */
    async call(input) {
      const problem = whyNotPaid(policy, input);
      return problem ? `Not paid: ${problem}.` : `Within policy: ${input.category} ${input.amount} EUR.`;
    },
  });

  const fileClaim = defineTool({
    name: "FileClaim",
    description: "File a claim for one expense the policy pays. Returns the claim number.",
    inputSchema: {
      type: "object",
      properties: {
        ...expenseFields,
        date: { type: "string", description: "Date of the expense, YYYY-MM-DD" },
        description: { type: "string", description: "What the expense was for" },
      },
      required: ["category", "amount", "receipt", "date", "description"],
    },
    // It writes in the workspace; rules can name the category: `FileClaim(flight)`.
    capabilities: { writes: "workspace", targets: { ruleTargetKey: "category" } },
    /** @param {{ category: string, amount: number, receipt: boolean, date: string, description: string }} input */
    async call(input, context) {
      // Refuses a path outside the directories the file tools may touch.
      const dir = await context.services.resolveWorkspacePath("claims");
      await mkdir(dir, { recursive: true });
      const number = `C-${String((await readdir(dir)).length + 1).padStart(3, "0")}`;
      const claim = { number, ...input, filed: new Date().toISOString() };
      await writeFile(path.join(dir, `${number}.json`), `${JSON.stringify(claim, null, 2)}\n`, { flag: "wx" });
      return `Filed claim ${number}: ${input.category} ${input.amount} EUR.`;
    },
  });

  const filedClaims = defineContextSource({
    name: "filed_claims",
    title: "Claims filed in this workspace",
    description: "The claims in claims/, read again at the start of every turn.",
    evaluation: "turn",
    maxChars: 2_000,
    async load(context) {
      const dir = path.join(context.cwd, "claims");
      const files = (await readdir(dir).catch(() => [])).filter((file) => file.endsWith(".json")).sort();
      if (files.length === 0) return "None yet.";
      const lines = [];
      for (const file of files) {
        const claim = JSON.parse(await readFile(path.join(dir, file), { encoding: "utf8", signal: context.signal }));
        lines.push(`- ${claim.number}: ${claim.category} ${claim.amount} EUR on ${claim.date}, ${claim.description}`);
      }
      return lines.join("\n");
    },
  });

  // Which claims may be filed. Every other call is left to the built-in steps.
  const claimPolicy = definePermissionStep({
    id: "claim-policy",
    description: "Files only claims the travel policy pays.",
    before: "read-only",
    decide(call) {
      if (call.toolName !== "FileClaim") return undefined;
      const problem = whyNotPaid(policy, {
        category: String(call.input.category),
        amount: Number(call.input.amount),
        receipt: call.input.receipt === true,
      });
      return problem ? { behavior: "deny", reason: problem } : "allow";
    },
  });

  return defineHarness({
    name: "expense-desk",
    description: "Checks travel expenses against the company policy and files the claims it pays.",
    extends: "minimal",
    spec: {
      tools: { include: ["CheckExpense", "FileClaim"] },
      prompt: {
        identity: "You are the expense desk of a small company. You help employees claim their travel expenses.",
        instructions:
          "Check each expense with CheckExpense before you file it, and file one claim per expense the policy pays. Ask for what is missing (the date, the amount, whether there is a receipt) instead of guessing. Give the claim number of each claim you file, and say plainly why an expense is not paid.",
      },
      // Project instruction files are about code, not expenses.
      context: { agentMd: false },
    },
    tools: [checkExpense, fileClaim],
    promptSections: [definePromptSection({ name: "expense_policy", title: "Travel expense policy", text: policyText })],
    contextSources: [filedClaims],
    permissionSteps: [claimPolicy],
  });
}
