# Call journey and call site preview

## Exploration in Relation

Record explicit visits to function nodes of a function graph. A deep click includes the connecting ancestors. Branch changes start a new segment at the common parent. Arrows in the strip follow exploration order, while the graph keeps its own call directions and dashed candidate links. Hovering only inspects a site. Preserve visits through collapse, undo and redraw. Start over when the root, index, MAP binding or graph query changes. Keep the latest 100 steps for this panel session.

Each step opens the function definition in Context or the exact site for a group without a unique definition. Preserve an explicitly selected group member. History navigation keeps the tree and the editor in place. In Separate mode reveal Context if hidden.

## Layout comparison

An extra sidebar would reduce space for graph depth. A path showing just the last selection loses earlier branches. Use a single horizontally scrollable row above the graph, visible after the first traversal. Keep input focus on the step clicked, bring new steps into view and preserve the existing root and graph controls.

```
Relation    Callers    EMS_WRITE    Callees               Code Guide
Journey     EMS_WRITE → queue_write → push    ↳ EMS_WRITE → notify
            EMS_WRITE ━━┳━━▶ queue_write ━━▶ push
                        ┗━━▶ notify
```

Use the VS Code UI font for controls and editor font for symbols and code. Left align the trail and source. Dark defaults use editor #181b21, surface #222933, text #d8dee9, incoming #79b9ff, outgoing #59d2af and journey #e6b3ff. Use a darker journey ink on light themes. Use thicker connectors and an underline for the current step. Reuse the editor selection treatment for the call line. Keep each symbol a native keyboard button.

## Inspecting calls

Use one code viewport in the existing details dialog. Load the first call on open, then the hovered or focused call row. Seven lines normally include three above and three below. Shift at file boundaries and clip long lines around the call. Keep the row actions for Context and source. Use line numbers, syntax color and a call-line marker. Keep variable uses, arguments and references out of the call preview.

Resolve the ID only against the current graph, source snapshot and build context. Return one bounded snippet separately from regular state. Ignore older replies and clear stale snippets on close. Missing source leaves the location actions available. Test navigation, grouping, stale responses, line boundaries, both directions, narrow layouts and both theme families.
