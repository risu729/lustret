// Shared by the offline verifier and the private launch coordinator.
// A well-formed receipt is meaningful only when it comes from the verified build.
export const limit = 25 * 1024 * 1024;

export function packageReceipt({ version, id, sha256, size }) {
  if (
    typeof version !== "string" ||
    !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(version) ||
    version === "0.0.0" ||
    !version.split(".").every((n) => String(Number(n)) === n && Number(n) <= 65535) ||
    typeof id !== "string" ||
    !/^[a-p]{32}$/u.test(id) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > limit
  )
    throw new Error("Invalid managed package receipt");
  return Object.freeze({ version, id, sha256, size });
}
