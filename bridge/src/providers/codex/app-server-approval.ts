import type { ApprovalDecision } from "../../domain/approval.ts";

export type CodexApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "decline"
  | "cancel";

export function fromCodexDecision(decision: CodexApprovalDecision): ApprovalDecision {
  switch (decision) {
    case "accept":
      return "approve_once";
    case "acceptForSession":
      return "approve_for_session";
    case "decline":
      return "reject";
    case "cancel":
      return "cancel";
  }
}

export function toCodexDecision(decision: ApprovalDecision): CodexApprovalDecision {
  switch (decision) {
    case "approve_once":
      return "accept";
    case "approve_for_session":
      return "acceptForSession";
    case "reject":
      return "decline";
    case "cancel":
      return "cancel";
  }
}

