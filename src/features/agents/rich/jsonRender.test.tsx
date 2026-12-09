import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { JsonRenderBlock } from "./jsonRender";
import { renderableSpec } from "./jsonRenderSpec";

const line = (patch: object) => JSON.stringify(patch);

it("renders a json-render card with text and a table", () => {
  const spec = [
    line({ op: "add", path: "/root", value: "card" }),
    line({
      op: "add",
      path: "/elements/card",
      value: { type: "Card", props: { title: "Result" }, children: ["summary", "table"] },
    }),
    line({
      op: "add",
      path: "/elements/summary",
      value: { type: "Text", props: { text: "All checks pass" } },
    }),
    line({
      op: "add",
      path: "/elements/table",
      value: {
        type: "Table",
        props: {
          columns: ["Check", "Status"],
          rows: [
            ["lint", "ok"],
            ["test", "ok"],
          ],
        },
      },
    }),
  ].join("\n");

  const { container } = render(<JsonRenderBlock source={spec} />);
  expect(screen.getByText("Result")).toBeInTheDocument();
  expect(screen.getByText("All checks pass")).toBeInTheDocument();
  const cells = [...container.querySelectorAll("td")].map((cell) => cell.textContent);
  expect(cells).toEqual(["lint", "ok", "test", "ok"]);
});

it("does not apply constructor/prototype patches to Object.prototype", () => {
  const spec = [
    line({ op: "add", path: "/root", value: "card" }),
    line({ op: "add", path: "/elements/card", value: { type: "Text", props: { text: "safe" } } }),
    line({ op: "replace", path: "/elements/constructor/prototype/polluted", value: true }),
  ].join("\n");

  render(<JsonRenderBlock source={spec} />);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(screen.getByText("safe")).toBeInTheDocument();
});

it("rejects a diamond DAG that expands exponentially", () => {
  const levels = 30;
  const spec = [line({ op: "add", path: "/root", value: "n0" })];
  for (let i = 0; i < levels; i += 1) {
    spec.push(
      line({
        op: "add",
        path: `/elements/n${i}`,
        value: { type: "Text", props: { text: "x" }, children: [`n${i + 1}`, `n${i + 1}`] },
      }),
    );
  }
  spec.push(line({ op: "add", path: `/elements/n${levels}`, value: { type: "Text", props: { text: "leaf" } } }));
  expect(renderableSpec(spec.join("\n"))).toBeNull();
});

it("renders an unsafe Link as plain text and rounds a fractional heading level", () => {
  const spec = [
    line({ op: "add", path: "/root", value: "card" }),
    line({
      op: "add",
      path: "/elements/card",
      value: { type: "Card", props: {}, children: ["link", "heading"] },
    }),
    line({
      op: "add",
      path: "/elements/link",
      value: { type: "Link", props: { href: "javascript:alert(1)", label: "bad" } },
    }),
    line({
      op: "add",
      path: "/elements/heading",
      value: { type: "Heading", props: { level: 2.5, text: "Rounded" } },
    }),
  ].join("\n");

  const { container } = render(<JsonRenderBlock source={spec} />);
  expect(screen.getByText("bad").closest("a")).toBeNull();
  expect(container.querySelector("h3")?.textContent).toBe("Rounded");
});
