// Compatibility shim: the extension ships in `extensions/swarm.ts` (the conventional package
// location). Loading this file directly with `pi -e ./index.ts` still works.
export { default } from "./extensions/swarm.ts";
export * from "./extensions/swarm.ts";
