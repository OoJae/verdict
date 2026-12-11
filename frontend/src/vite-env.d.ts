/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_NETWORK?: string;
  readonly VITE_DATA?: string;
  readonly VITE_BLOCKFROST_URL?: string;
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  readonly VITE_KOIOS_TOKEN?: string;
  readonly VITE_KOIOS_PROXY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
