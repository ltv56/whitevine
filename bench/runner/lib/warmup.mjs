// A cold app serves the first concurrent requests one after another (the worker
// pool has not grown yet), which hides races. Hit a cheap page with parallel
// requests until the pool has grown, before any concurrent round is counted.
// A failed warm-up request is ignored: after a pause the app may have closed an idle
// keep-alive connection, and a dead app shows up in the next round anyway. A hung one
// is cut off, so a batch always ends.
export async function warmUp({ base, healthPath, concurrency, seconds }) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    await Promise.all(
      Array.from({ length: concurrency * 4 }, () =>
        fetch(base + healthPath, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
          .then((r) => r.arrayBuffer())
          .catch(() => {}),
      ),
    );
  }
}
