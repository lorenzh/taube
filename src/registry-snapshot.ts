// Keep the lazy import untyped: Bun emits the bundled JSON as JavaScript.
export { default as snapshot } from "./registry-snapshot.json" with {
  type: "json",
};
