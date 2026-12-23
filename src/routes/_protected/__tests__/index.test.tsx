import { describe, expect, it } from "vitest";
import { Route } from "@/routes/_protected/index";

describe("Home route", () => {
  it("is the group overview, not the template placeholder", () => {
    expect(Route.options.component).toBeTypeOf("function");
    expect(Route.options.component?.name).toBe("HomePage");
  });
});
