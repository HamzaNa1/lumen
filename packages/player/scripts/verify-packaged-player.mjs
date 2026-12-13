import { execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { join } from "node:path";

export default ({ packager, appOutDir }) => {
  const native = join(packager.getResourcesDir(appOutDir), "resources", "native");
  execFileSync("bun", [join(import.meta.dirname, "verify-native-binaries.ts"), native], {
    stdio: "inherit",
  });
  // Signing changes the executable hashes. The manifest only describes the unsigned bundle.
  unlinkSync(join(native, "player-manifest.json"));
};
