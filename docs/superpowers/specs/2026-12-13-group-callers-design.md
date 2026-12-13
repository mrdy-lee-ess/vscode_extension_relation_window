# Group repeated callers in Relation

A JF3 function has one product caller and 25 copies with the same name. Listing each copy consumes the 300-node display budget and repeats entire branches. The copies can differ from the product implementation.

Keep the index and raw relations keyed by symbol ID. Fold sibling incoming function definitions with the same exact name in Callers, References and the incoming half of Both before allocating graph nodes. Keep every definition, location, condition and call site available. Expand all member IDs together, respecting recursion, independent branches and the existing depth limit. Separate outgoing targets, variables and macro candidates retain their own identities.

Show ×N for a function with multiple sites. Clicking a counted node immediately shows the existing details popup while preserving preview and expansion. Distinguish paths and build contexts, preview each location on click and open it on double-click or Enter. A group exposes its individual definitions. Single-site hover and keyboard behavior stays intact.

Verify the two-level JF3 path, repeated calls to one definition, independent implementations, recursion, large groups, paged lookup, and browser navigation across expansion. No workspace exclusions, source changes to firmware, release or deployment.
