// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStoredChoice } from "../use-stored-choice";

const KEY = "chorus_test_view_mode";
const MODES = ["list", "grid"] as const;
type Mode = (typeof MODES)[number];

function useMode() {
  return useStoredChoice<Mode>(KEY, MODES, "list");
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("useStoredChoice", () => {
  it("returns the fallback when nothing is stored and does not write it", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = renderHook(useMode);
    expect(result.current[0]).toBe("list");
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("applies a stored value after mount and never overwrites it with the fallback", () => {
    localStorage.setItem(KEY, "grid");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = renderHook(useMode);
    expect(result.current[0]).toBe("grid");
    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe("grid");
  });

  it("round-trips a chosen value through storage", () => {
    const first = renderHook(useMode);
    act(() => first.result.current[1]("grid"));
    expect(first.result.current[0]).toBe("grid");
    expect(localStorage.getItem(KEY)).toBe("grid");
    first.unmount();

    const second = renderHook(useMode);
    expect(second.result.current[0]).toBe("grid");
    act(() => second.result.current[1]("list"));
    expect(localStorage.getItem(KEY)).toBe("list");
  });

  it("gives the fallback for an invalid stored value", () => {
    localStorage.setItem(KEY, "kanban");
    const { result } = renderHook(useMode);
    expect(result.current[0]).toBe("list");
    expect(localStorage.getItem(KEY)).toBe("kanban");
  });

  it("gives the fallback when nothing is allowed, even for an empty stored string", () => {
    localStorage.setItem(KEY, "");
    const { result } = renderHook(() => useStoredChoice<string>(KEY, [], "list"));
    expect(result.current[0]).toBe("list");
  });

  it("gives the fallback and keeps working when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const { result } = renderHook(useMode);
    expect(result.current[0]).toBe("list");
    act(() => result.current[1]("grid"));
    expect(setItem).toHaveBeenCalledWith(KEY, "grid");
    expect(result.current[0]).toBe("grid");
  });

  it("accepts an inline allowed array without re-reading storage on every render", () => {
    localStorage.setItem(KEY, "grid");
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const { result, rerender } = renderHook(() => useStoredChoice<Mode>(KEY, ["list", "grid"], "list"));
    rerender();
    rerender();
    expect(result.current[0]).toBe("grid");
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it("server-renders the fallback and hydrates a stored 'grid' without a mismatch", async () => {
    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    function Probe() {
      const [mode] = useMode();
      return <span data-mode={mode}>{mode}</span>;
    }

    // A real server has no storage, so render before the preference exists.
    const html = renderToString(<Probe />);
    expect(html).toContain('data-mode="list"');
    localStorage.setItem(KEY, "grid");

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recoverable = vi.fn();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, <Probe />, { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(container.querySelector("span")?.dataset.mode).toBe("grid");
    act(() => root?.unmount());
    container.remove();
  });
});
