// What is left of restarting in the desktop client: a session started again in the kernel process (/cd, a kernel
// process that gives way to the next one) and the limits that keep that from becoming a loop. (claude-pro's
// supervisor, its self-check and its watch on the source files are not part of the desktop client: the app's own
// update replaces the whole program.)

export const RESTART_EXIT_CODE = 75; // EX_TEMPFAIL: the usual "start me again"
export const MAX_RESTARTS = 5; // more than this many within RESTART_WINDOW_MS is a loop, not a workflow
export const RESTART_WINDOW_MS = 5 * 60_000;

export function restartNote({ reason = '', then = '' } = {}) {
  const why = reason ? ` (${reason})` : '';
  return `[The session was restarted${why}. The conversation was resumed from the saved session. ${then ? `Continue with: ${then}` : 'Carry on where you left off.'}]`;
}
