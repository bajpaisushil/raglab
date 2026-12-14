/**
 * Download/load progress for on-device models.
 *
 * Weights are hundreds of megabytes and are fetched on first use, so without
 * this the UI simply stops responding for minutes with nothing to show for it.
 * transformers.js reports progress per file; this narrows that to the single
 * largest file in flight, which is the one the wait is actually about.
 */

export interface ModelProgress {
  /** Short label for what is loading, e.g. "On-device Qwen2.5-0.5B". */
  model: string;
  file: string;
  /** 0..1, or null while the total size is still unknown. */
  fraction: number | null;
  loadedBytes: number;
  totalBytes: number;
  done: boolean;
}

type Listener = (p: ModelProgress) => void;

const listeners = new Set<Listener>();

export function onModelProgress(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(p: ModelProgress): void {
  listeners.forEach((l) => {
    try {
      l(p);
    } catch {
      // A broken listener must never take down a model load.
    }
  });
}

/** Raw shape from transformers.js; fields vary by `status`, hence all optional. */
interface RawProgress {
  status?: string;
  file?: string;
  progress?: number;
  loaded?: number;
  total?: number;
}

/**
 * Adapts the library's callback to ours. Only `progress` and `done` events
 * carry sizes; the rest are lifecycle noise that would make a meter jump.
 */
export function progressCallbackFor(model: string): (raw: RawProgress) => void {
  let largestFile = '';
  let largestTotal = 0;
  let announced = false;

  return (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const file = typeof raw.file === 'string' ? raw.file : '';
    const total = typeof raw.total === 'number' ? raw.total : 0;
    const loaded = typeof raw.loaded === 'number' ? raw.loaded : 0;

    if ((raw.status === 'initiate' || raw.status === 'download') && !announced) {
      announced = true;
      emit({ model, file, fraction: null, loadedBytes: 0, totalBytes: 0, done: false });
      return;
    }

    if (raw.status === 'done' && (file === largestFile || largestTotal === 0)) {
      emit({ model, file, fraction: 1, loadedBytes: largestTotal, totalBytes: largestTotal, done: true });
      return;
    }
    if (raw.status !== 'progress' || total <= 0) return;

    // Several files download at once and the small ones finish instantly; a
    // meter that followed whichever reported last would flicker. Follow the
    // biggest, which is the weights file the wait is really about.
    if (total > largestTotal) {
      largestTotal = total;
      largestFile = file;
    }
    if (file !== largestFile) return;

    emit({
      model,
      file,
      fraction: Math.max(0, Math.min(1, loaded / total)),
      loadedBytes: loaded,
      totalBytes: total,
      done: false,
    });
  };
}
