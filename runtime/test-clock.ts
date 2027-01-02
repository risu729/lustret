// A test that stops the clock need not start it again.
import { afterEach, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
});
