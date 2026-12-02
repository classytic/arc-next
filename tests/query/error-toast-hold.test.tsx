/** A surface that shows a write's refusal itself presents it once; a toast of any other write is never lost. */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureToast,
  holdErrorToasts,
  useMutationWithTransition,
} from "../../src/query/mutation.js";
import { createTestQueryClient, createWrapper } from "../harness/query-client.js";

const toast = { success: vi.fn(), error: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  configureToast(toast);
});
afterEach(() => vi.useRealTimers());

const failing = () =>
  renderHook(
    () =>
      useMutationWithTransition<void, string>({
        mutationFn: (message) => Promise.reject(new Error(message)),
      }),
    { wrapper: createWrapper(createTestQueryClient()) },
  ).result;

const refusalOf = (write: Promise<unknown>) => write.then(() => null).catch((e: unknown) => e);

describe("holdErrorToasts", () => {
  it("drops the toast of the claimed error, also when the caller wrapped it", async () => {
    const write = failing();
    for (const wrap of [(e: unknown) => e, (e: unknown) => new Error("Not posted", { cause: e })]) {
      const hold = holdErrorToasts();
      await act(async () => {
        hold.claim(wrap(await refusalOf(write.current.mutateAsync("period locked"))));
      });
      hold.release();
    }
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows the toast of another write on release, and an unheld write at once", async () => {
    const write = failing();
    const hold = holdErrorToasts();
    await act(async () => {
      const own = await refusalOf(write.current.mutateAsync("period locked"));
      await refusalOf(write.current.mutateAsync("printer offline"));
      hold.claim(own);
    });
    expect(toast.error).not.toHaveBeenCalled();
    hold.release();
    hold.release();
    expect(toast.error.mock.calls).toEqual([["printer offline"]]);
    await act(async () => void (await refusalOf(write.current.mutateAsync("network down"))));
    expect(toast.error).toHaveBeenLastCalledWith("network down");
  });

  it("shows an unclaimed toast while a long write still holds", async () => {
    const write = failing();
    const hold = holdErrorToasts();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await act(async () => {
      await refusalOf(write.current.mutateAsync("printer offline"));
      vi.advanceTimersByTime(1000);
    });
    expect(toast.error.mock.calls).toEqual([["printer offline"]]);
    hold.release();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
