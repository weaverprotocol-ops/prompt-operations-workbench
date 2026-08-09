import "server-only";

import { createApplication } from "@pow/application";

type PowApplication = ReturnType<typeof createApplication>;

const processGlobal = globalThis as typeof globalThis & {
  __powApplication?: PowApplication;
};

export function application(): PowApplication {
  if (!processGlobal.__powApplication) {
    const dataDir = process.env.POW_DATA_DIR;
    processGlobal.__powApplication = createApplication(dataDir ? { dataDir } : undefined);
  }
  return processGlobal.__powApplication;
}
