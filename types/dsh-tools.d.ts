// Ambient fallback for the plugin's peer dependency.
//
// @deepseek-ai/dsh-tools is provided by the host at run time. On a developer machine it is a junction
// into the DSH checkout (version 0.2.2-rc.5 on the machine this was written); on CI there is nothing to
// resolve - the only version on the public registry is 0.0.1-rc.1, which is not the API this plugin is
// written against. Without this file `npm run types` passes locally and fails on every push, which is
// the worst of both worlds: a gate that only works on one machine.
//
// TypeScript consults an ambient module declaration only when the specifier cannot be resolved to a real
// module, so on a machine that has the package the host's own .d.ts wins and this file is ignored. The
// two signatures here are therefore the fallback, not the contract: they are deliberately loose so a
// local machine (strict, real types) accepting the code implies CI (loose) accepts it too, never the
// other way round.
//
// Keep this list to what the sources actually import. grep for the package name before adding a line -
// the whole point is that it stays smaller than the real module.
declare module "@deepseek-ai/dsh-tools" {
  /** Registers a tool definition and returns it; the spec's own shape is preserved. */
  export function defineTool<T>(spec: T): T;
  /** Validates a value against a JSON schema. */
  export function validateJsonSchemaValue(schema: any, value: any): any;
}
