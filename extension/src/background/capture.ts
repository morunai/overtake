// When the page is replaced by another document while a Page.captureScreenshot runs, Chrome fails it
// ("Not attached to an active page") or never answers it: the command would hold the Space's queue
// until its deadline (45 s).
import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

export interface CaptureOpts {
  /** Calls `fn` each time a new top document is committed in the tab; returns how to stop that. */
  onCommit: (fn: () => void) => () => void;
  /** Whether nothing more may be asked of the page (the command is over, the human has it). */
  over: () => boolean;
  /** How long the capture may still answer after a commit before another one is asked for. */
  graceMs?: number;
}

/** The answer of `capture`. After a commit another capture is asked for: if that one is answered
 *  first, the first never will be, and this fails with PAGE_NAVIGATED. The second picture is not
 *  handed out: what to capture was worked out on the page before. A slow page delays both, so it
 *  is not taken for a lost capture. */
export function captureUnlessReplaced<T>(capture: () => Promise<T>, o: CaptureOpts): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      stop();
      clearTimeout(timer);
    };
    const replaced = () => {
      end();
      reject(new OvertakeError(ErrorCode.PAGE_NAVIGATED, 'The page was replaced by another document while the picture was taken, so there is none. Take it again.'));
    };
    const failed = (e: unknown) => {
      if (/Not attached to an active page/i.test(e instanceof Error ? e.message : String(e))) return replaced();
      end();
      reject(e);
    };
    const stop = o.onCommit(() => {
      // Several commits in a row: the last one counts, as it can take the second capture too.
      clearTimeout(timer);
      if (o.over()) return replaced();
      timer = setTimeout(() => {
        if (o.over()) replaced();
        else capture().then(replaced, failed);
      }, o.graceMs ?? 300);
    });
    capture().then((v) => {
      end();
      resolve(v);
    }, failed);
  });
}
