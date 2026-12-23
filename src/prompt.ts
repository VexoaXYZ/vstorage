import { createInterface } from "node:readline/promises";
import { UserError } from "./state";

export async function ask(question: string, fallback?: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await reader.question(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim();
    return answer || fallback || "";
  } finally {
    reader.close();
  }
}

/**
 * Adds one typed character. Terminals can wrap pasted text in markers, which
 * are dropped as soon as they are complete so Backspace never meets one.
 */
export const typeCharacter = (value: string, char: string) =>
  char === "\b" || char === "\x7f"
    ? value.slice(0, -1)
    : (value + char).replace(/\x1b\[20[01]~$/, "");

/** Reads a line without echoing it. */
export async function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    throw new UserError("Run this in your own terminal, so the secret can be typed safely.");
  }
  stdout.write(`${question}: `);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  try {
    return await new Promise<string>((done, cancel) => {
      let value = "";
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === "\r" || char === "\n") {
            stdin.off("data", onData);
            return done(value.trim());
          }
          if (char === "\x03") {
            stdin.off("data", onData);
            return cancel(new UserError("Cancelled."));
          }
          value = typeCharacter(value, char);
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write("\n");
  }
}
