import { cdp } from "vite-plus/test/browser";

/**
 * Follows the requests for one `/__test-pending/` URL, which the test server never answers.
 * CDP's Fetch.enable can reply before interception reaches the test frame, so a request it was
 * meant to hold can slip through. Await the events: a busy runner delivers them late.
 */
export async function trackPendingRequests(path: `/__test-pending/${string}`) {
  const session = cdp();
  const requestIds: string[] = [];
  const firstRequest = Promise.withResolvers<string>();
  const cancellations = new Map<string, PromiseWithResolvers<void>>();
  const cancellation = (requestId: string) => {
    const pending = cancellations.get(requestId) ?? Promise.withResolvers<void>();
    cancellations.set(requestId, pending);
    return pending;
  };
  const onSent = (event: { requestId: string; request: { url: string } }) => {
    if (!event.request.url.endsWith(path)) return;
    requestIds.push(event.requestId);
    firstRequest.resolve(event.requestId);
  };
  const onFailed = (event: { requestId: string; canceled?: boolean }) => {
    if (event.canceled) cancellation(event.requestId).resolve();
  };
  session.on("Network.requestWillBeSent", onSent);
  session.on("Network.loadingFailed", onFailed);
  await session.send("Network.enable");
  return {
    requestIds,
    firstRequest: firstRequest.promise,
    canceled: (requestId: string) => cancellation(requestId).promise,
    async [Symbol.asyncDispose]() {
      session.off("Network.requestWillBeSent", onSent);
      session.off("Network.loadingFailed", onFailed);
      await session.send("Network.disable");
    },
  };
}
