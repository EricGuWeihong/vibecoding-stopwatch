export interface BailianAsrConfig {
  readonly endpoint: URL;
  readonly workspaceId: string;
  readonly model: "fun-asr-realtime";
  readonly apiKeyEnv: "DASHSCOPE_API_KEY";
  readonly enableHotwords: true;
  readonly enableTimestamps: true;
}

export type BailianRegion = "cn-beijing";

export function createBailianAsrConfig(workspaceId: string, region: BailianRegion): BailianAsrConfig {
  if (!/^[a-zA-Z0-9-]+$/.test(workspaceId)) throw new Error("Invalid DASHSCOPE_WORKSPACE_ID");
  if (region !== "cn-beijing") throw new Error("Paraformer realtime ASR requires cn-beijing");
  return {
    endpoint: new URL(`wss://${workspaceId}.${region}.maas.aliyuncs.com/api-ws/v1/inference`),
    workspaceId,
    model: "fun-asr-realtime",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    enableHotwords: true,
    enableTimestamps: true,
  };
}

export function readBailianApiKey(env: Readonly<Record<string, string | undefined>>): string {
  const value = env.DASHSCOPE_API_KEY?.trim();
  if (!value) throw new Error("DASHSCOPE_API_KEY is not configured");
  return value;
}

export function readBailianAsrConfig(
  env: Readonly<Record<string, string | undefined>>,
): BailianAsrConfig {
  const workspaceId = env.DASHSCOPE_WORKSPACE_ID?.trim();
  const region = env.DASHSCOPE_REGION?.trim();
  if (!workspaceId) throw new Error("DASHSCOPE_WORKSPACE_ID is not configured");
  if (region !== "cn-beijing") {
    throw new Error("Paraformer realtime ASR requires DASHSCOPE_REGION=cn-beijing");
  }
  return createBailianAsrConfig(workspaceId, region);
}
