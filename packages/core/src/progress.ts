import type { ProgressEvent } from './models.ts';

/** Options accepted by every operation that can take a while. */
export interface OperationOptions {
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}
