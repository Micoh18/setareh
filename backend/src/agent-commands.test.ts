import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { terminal } from "./agent-commands.js";

/** A terminal echoes each key through readline's output; the screen here records everything written to it. */
function fakeTerminal() {
  const input = new PassThrough();
  const screen = new PassThrough();
  let shown = "";
  screen.on("data", (chunk) => { shown += String(chunk); });
  return { input, io: terminal(input, screen, true), shown: () => shown };
}

test("an agent key pasted into init is never echoed, and normal questions still are", async () => {
  const { input, io, shown } = fakeTerminal();
  try {
    const key = "sak_" + "a1B2".repeat(13);
    const secret = io.askSecret("Clave de agente: ");
    input.write(`${key}\r`);
    assert.equal(await secret, key, "the pasted key is read complete");
    assert.match(shown(), /Clave de agente: /, "the question is shown");
    assert.equal(shown().includes(key), false, "the key is not on the screen");
    assert.equal(shown().includes("a1B2"), false, "nor any part of it");

    const answer = io.ask("¿Seguimos? ");
    input.write("si\r");
    assert.equal(await answer, "si");
    assert.match(shown(), /si/, "after the secret, typing is echoed again");
  } finally {
    io.close();
  }
});
