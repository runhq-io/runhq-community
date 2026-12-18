/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CONSOLE_URL: string;
  readonly VITE_API_URL: string;
  readonly VITE_RUNHQ_PROJECT?: string;
  readonly VITE_RUNHQ_ENV?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** The RunHQ SDK environment this build reports (vite.config.ts, build-config/runhqSdkTag.ts). */
declare const __RUNHQ_SDK_ENVIRONMENT__: string;
