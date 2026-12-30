let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const message = JSON.parse(input.trim());
  const sessionId = process.argv[2];
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\n");
  process.stdout.write(JSON.stringify({ ...message, session_id: sessionId, isReplay: true }) + "\n");
  setTimeout(() => process.exit(0), 20);
});
