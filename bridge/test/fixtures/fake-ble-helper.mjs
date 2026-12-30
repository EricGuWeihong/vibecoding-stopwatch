import readline from "node:readline";

process.stdout.write(`${JSON.stringify({ event: "ready", maxFrameBytes: 48 })}\n`);
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const command = JSON.parse(line);
  if (command.command !== "write") process.exit(2);
  if (process.env.VIBECODING_TEST_GATT_FAIL_WRITE === "true") {
    process.stdout.write(`${JSON.stringify({
      event: "write", id: command.id, ok: false, error: "gatt-ProtocolError",
    })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ event: "write", id: command.id, ok: true })}\n`);
  // Exit only once both lines are flushed: on Windows stdout to a pipe is
  // asynchronous, and exiting straight away could drop the write acknowledgement,
  // which made the restart test fail (and then hang) on a loaded machine.
  const exitAfter = process.env.VIBECODING_TEST_EXIT_AFTER_WRITE === "true";
  process.stdout.write(`${JSON.stringify({ event: "frame", data: command.data })}\n`,
    () => { if (exitAfter) process.exit(0); });
});
