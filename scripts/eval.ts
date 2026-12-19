/** `npm run eval`: see `src/scripts/eval/cli.ts` and docs/evaluation.md. */
import { runEvalCommand } from "../src/scripts/eval/cli.js";

process.exit(await runEvalCommand(process.argv.slice(2)));
