export const minute = 60_000;
export const day = 24 * 60 * minute;
// The owner chose three minutes without use. A call can ask for up to 30.
export const idleMinutes = 3;
// For one call that stops the guest or changes a slot.
const callLimit = minute / 2;
/** For a question whose answer only helps the agent or the owner to go on. */
export const askLimit = minute / 12;

export const ignore = () => {};

export async function limited<Value>(call: () => Promise<Value>, limit = callLimit) {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("Late reply")), limit);
  try {
    return await Promise.race([call(), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
