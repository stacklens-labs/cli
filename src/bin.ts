import { main } from "./main.js";
import { rerunOnOwnTerminal } from "./prompt.js";

// A closed pipe (`stacklens … | head`) is not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

// `stacklens … < /dev/tty` on a Mac: run again on the terminal's own device (Mac QA 0.1.9, see prompt.ts).
const rerun = rerunOnOwnTerminal({ force: process.env.STACKLENS_TTY_REOPEN === "1" });
if (rerun !== null) process.exitCode = rerun;
else {
  // Ctrl+C before any prompt has set its own handler (Mac QA 0.1.10: typed as the sign-in code appeared, the process
  // ended by the signal and expect read exit 0): one exit for it everywhere, 130, on its own line.
  process.on("SIGINT", () => {
    process.stderr.write("\n");
    process.exit(130);
  });
  main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`Unexpected error: ${(e as Error)?.stack ?? e}\n`);
    process.exitCode = 1;
  },
);
}
