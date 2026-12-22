// When the page is replaced by another document while a Page.captureScreenshot runs, Chrome fails it
// ("Not attached to an active page", or "Unable to capture screenshot" for a slow one) or never
// answers it: the command would hold the Space's queue until its deadline (45 s).
import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

export interface CaptureOpts {
  /** Calls `fn` each time a new top document is committed in the tab; returns how to stop that. */
  onCommit: (fn: () => void) => () => void;
  /** Whether nothing more may be asked of the page (the command is over, the human has it). */
  over: () => boolean;
  /** How long the capture may still answer after a commit before another one is asked for. More
   *  commits meanwhile start this again, up to twice this long in all. */
  graceMs: number;
  /** How long the answer may still be held for another capture that was already asked for. */
  holdMs: () => number;
}

/** The grace for a capture. For a clip, a picture beyond the view or an emulated device Chrome
 *  resizes the page's view and puts back what it found at the start. If the first capture was only
 *  slow, the second one finds the first one's size, and the page can stay at it. Nothing cheap
 *  undoes that, so a second one waits longer there: the new page's first paint is then rarely
 *  still to come. */
export function captureGrace(params: Record<string, unknown>, emulated: boolean): number {
  return emulated || params.clip || params.captureBeyondViewport ? 2000 : 300;
}

/** The answer of `capture`. After a commit another capture is asked for: if that one is answered
 *  first, the first never will be, and this fails with PAGE_NAVIGATED. The second picture is not
 *  handed out: what to capture was worked out on the page before. A slow page delays both, so it
 *  is not taken for a lost capture. */
export function captureUnlessReplaced<T>(capture: () => Promise<T>, o: CaptureOpts): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let committed = false;
    /** When the first commit came since the last capture was asked for. */
    let since: number | undefined;
    let decided = false;
    const others: Promise<unknown>[] = [];
    const end = (answer: () => void, hold = false) => {
      if (decided) return;
      decided = true;
      stop();
      clearTimeout(timer);
      if (!hold || !others.length) return answer();
      // At its end another capture puts back the view and the emulation it started with: the next
      // command must not run beside it, or that would undo what it sets.
      const t = setTimeout(answer, o.holdMs());
      void Promise.allSettled(others).then(() => {
        clearTimeout(t);
        answer();
      });
    };
    const replaced = () => reject(new OvertakeError(ErrorCode.PAGE_NAVIGATED, 'The page was replaced by another document while the picture was taken, so there is none. Take it again.'));
    const failure = (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      const gone = /Not attached to an active page/i.test(msg) || (committed && /Unable to capture screenshot/i.test(msg));
      return gone ? replaced : () => reject(e);
    };
    const stop = o.onCommit(() => {
      committed = true;
      if (o.over()) return end(replaced);
      // Several commits in a row (redirects): the last one counts, its page has still to paint. But
      // a page that never stops replacing itself must not put this off until the deadline.
      clearTimeout(timer);
      since ??= Date.now();
      timer = setTimeout(() => {
        since = undefined;
        if (o.over()) return end(replaced);
        const other = capture();
        others.push(other);
        other.then(() => end(replaced), (e) => end(failure(e)));
      }, Math.max(0, Math.min(o.graceMs, since + 2 * o.graceMs - Date.now())));
    });
    capture().then((v) => end(() => resolve(v), true), (e) => end(failure(e), true));
  });
}
