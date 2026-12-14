// The utility process's entry: the kernel itself is an ES module.
import('./kernel-main.js').catch((e) => {
  try { process.parentPort.postMessage({ type: 'fatal', message: String((e && e.stack) || e) }); } catch { /* gone */ }
  setTimeout(() => process.exit(1), 100);
});
