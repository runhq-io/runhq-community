/**
 * The extension points an edition fills in on the `window.server` bridge.
 *
 * Core declares them empty; an edition adds to them by declaration merging
 * (`declare global { interface EditionBridge { … } }`) in the module that
 * implements the addition, and attaches the implementation at boot. The cloud
 * edition's live in packages/ui/src/ee (cloudEdition.ts), which RunHQ Community
 * does not carry — so a Community build has neither the code nor the types.
 */
declare global {
  /**
   * Sections an edition adds to `window.server` (the cloud edition: `billing`,
   * `evolve`). Callers treat every one as optional.
   */
  interface EditionBridge {}

  /** What an edition adds to `window.server.cloud` (the cloud edition: computers and BYOD). Optional, as above. */
  interface EditionCloudBridge {}

  /**
   * Wire shapes only an edition knows, by name: core code passes them through
   * (a workspace row's `computer`) without knowing what is inside. A name no
   * edition declares is `never`, so the field it types can only be absent.
   */
  interface EditionWireTypes {}
}

/** The shape an edition declared under `K` in {@link EditionWireTypes}; `never` (the field can only be absent) when none did. */
export type EditionWire<K extends string> = K extends keyof EditionWireTypes ? EditionWireTypes[K] : never;
