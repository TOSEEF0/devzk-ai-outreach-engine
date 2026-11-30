export type BatchControlSignal = 'running' | 'paused' | 'cancelled';

export interface ResearchBatchOptions<TItem, TResult> {
  items: TItem[];
  startIndex?: number;
  batchSize?: number;
  delayMs?: number;
  getSignal: () => BatchControlSignal;
  processItem: (item: TItem, index: number) => Promise<TResult>;
  onItemComplete?: (item: TItem, index: number, result: TResult) => Promise<void> | void;
  onItemError?: (item: TItem, index: number, error: Error) => Promise<void> | void;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface ResearchBatchSummary {
  processed: number;
  succeeded: number;
  failed: number;
  stoppedAtIndex: number;
  finalStatus: 'completed' | 'paused' | 'cancelled';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reusable resumable batch processor with configurable concurrency, polite inter-batch delay,
 * and immediate Pause / Cancel checkpoints after each batch.
 */
export async function runResearchBatch<TItem, TResult>(
  options: ResearchBatchOptions<TItem, TResult>
): Promise<ResearchBatchSummary> {
  const {
    items,
    startIndex = 0,
    batchSize = 2,
    delayMs = 400,
    getSignal,
    processItem,
    onItemComplete,
    onItemError,
    sleepFn = defaultSleep,
  } = options;

  const safeBatchSize = Math.max(1, Math.min(20, Math.floor(batchSize)));
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let cursor = Math.max(0, startIndex);

  while (cursor < items.length) {
    const signal = getSignal();
    if (signal === 'paused') {
      return {
        processed,
        succeeded,
        failed,
        stoppedAtIndex: cursor,
        finalStatus: 'paused',
      };
    }
    if (signal === 'cancelled') {
      return {
        processed,
        succeeded,
        failed,
        stoppedAtIndex: cursor,
        finalStatus: 'cancelled',
      };
    }

    const slice = items.slice(cursor, cursor + safeBatchSize);
    const sliceStart = cursor;

    await Promise.all(
      slice.map(async (item, offset) => {
        const idx = sliceStart + offset;
        try {
          const result = await processItem(item, idx);
          succeeded += 1;
          processed += 1;
          if (onItemComplete) {
            await onItemComplete(item, idx, result);
          }
        } catch (err) {
          failed += 1;
          processed += 1;
          const normalizedErr = err instanceof Error ? err : new Error(String(err));
          if (onItemError) {
            await onItemError(item, idx, normalizedErr);
          }
        }
      })
    );

    cursor += slice.length;

    const afterSignal = getSignal();
    if (afterSignal === 'paused') {
      return {
        processed,
        succeeded,
        failed,
        stoppedAtIndex: cursor,
        finalStatus: 'paused',
      };
    }
    if (afterSignal === 'cancelled') {
      return {
        processed,
        succeeded,
        failed,
        stoppedAtIndex: cursor,
        finalStatus: 'cancelled',
      };
    }

    if (cursor < items.length && delayMs > 0) {
      await sleepFn(delayMs);
    }
  }

  return {
    processed,
    succeeded,
    failed,
    stoppedAtIndex: cursor,
    finalStatus: 'completed',
  };
}
