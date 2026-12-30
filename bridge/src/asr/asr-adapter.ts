export interface AsrRequest {
  readonly requestId: string;
  readonly language: string;
  readonly audioFormat: "pcm_s16le" | "opus";
  readonly sampleRate: 16000;
  readonly hotwords: readonly string[];
}

export interface AsrResult {
  readonly requestId: string;
  readonly provider: string;
  readonly model: string;
  readonly transcript: string;
  readonly isFinal: boolean;
  readonly warnings: readonly string[];
}

export interface AsrAdapter {
  readonly id: string;
  transcribe(request: AsrRequest, audio: AsyncIterable<Uint8Array>): Promise<AsrResult>;
}

