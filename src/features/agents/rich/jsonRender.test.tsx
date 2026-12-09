import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { JsonRenderBlock } from "./jsonRender";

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
