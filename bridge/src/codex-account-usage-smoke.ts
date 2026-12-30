import { discoverCodexAccountUsage } from "./providers/codex/account-usage.ts";

console.log(JSON.stringify(await discoverCodexAccountUsage(), null, 2));
