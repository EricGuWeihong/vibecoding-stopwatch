export type DeliveryState =
  | "draft"
  | "queued"
  | "dispatching"
  | "accepted"
  | "ambiguous"
  | "failed";

const ALLOWED_TRANSITIONS: Readonly<Record<DeliveryState, readonly DeliveryState[]>> = {
  draft: ["queued"],
  queued: ["dispatching", "failed"],
  dispatching: ["accepted", "ambiguous", "failed"],
  accepted: [],
  ambiguous: ["accepted", "failed"],
  failed: ["queued"],
};

export function transitionDelivery(from: DeliveryState, to: DeliveryState): DeliveryState {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new Error(`Invalid delivery transition: ${from} -> ${to}`);
  }
  return to;
}

