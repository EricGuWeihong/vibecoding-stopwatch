import type { ProviderId } from "../domain/session.ts";
import type { WatchPetProfile } from "../../../shared/watch-ui/model.ts";

/** Default assets live in configuration, not in the Watch renderer. */
export const DEFAULT_WATCH_PET_PROFILES: Readonly<Record<ProviderId, WatchPetProfile>> = {
  codex: {
    assetId: "codex.pet.default",
    interactionPhrases: ["READY TO CODE!", "HELLO!", "LET'S BUILD!"],
  },
  claude: {
    assetId: "claude.buddy.default",
    interactionPhrases: ["READY!", "HELLO!", "LET'S THINK!"],
  },
  dsh: {
    assetId: "dsh.pet.whale",
    interactionPhrases: ["DSH READY!", "HELLO!", "LET'S BUILD!"],
  },
};
