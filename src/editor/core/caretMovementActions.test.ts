import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { autocompletion, completionStatus, selectedCompletion, startCompletion } from "@codemirror/autocomplete";
import { _setFocusedCellEditor } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { registerEditorActions } from "./actions";

let dispose: () => void;
const views: EditorView[] = [];

beforeEach(() => {
  dispose = registerEditorActions();
  useContextKeys.setState({ textEditorActive: true, editorTextFocus: true }, true);
});

afterEach(() => {
  dispose();
  _setFocusedCellEditor(null);
  while (views.length) {
    const v = views.pop()!;
    v.destroy();
    v.dom.remove();
  }
  useContextKeys.setState({}, true);
});

describe("Caret movement actions", () => {
  it("moves the completion popup's selection while it is open (#7714)", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "a",
        selection: EditorSelection.cursor(1),
        extensions: [
          autocompletion({
            override: [() => ({ from: 0, options: [{ label: "alpha" }, { label: "apple" }, { label: "axis" }] })],
            activateOnTyping: false,
            interactionDelay: 0,
          }),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    _setFocusedCellEditor(view);
    startCompletion(view);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    expect(selectedCompletion(view.state)?.label).toBe("alpha");
    await executeAction("editor.down");
    expect(selectedCompletion(view.state)?.label).toBe("apple");
    await executeAction("editor.up");
    expect(selectedCompletion(view.state)?.label).toBe("alpha");
    expect(view.state.selection.main.head).toBe(1);
  });
});
