import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Product, productWorkspaces } from "./products";
import { suites } from "./verification";

export const allChecks = { tests: true, desktop: true, server: true, products: "server,desktop" };

export function affectedChecks(root: string, files: readonly string[]) {
  const workspaces = ["apps", "packages"].flatMap((directory) =>
    readdirSync(join(root, directory), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const path = `${directory}/${entry.name}`;
        const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
        return {
          path,
          name: manifest.name as string,
          dependencies: Object.keys({
            ...manifest.dependencies,
            ...manifest.devDependencies,
            ...manifest.peerDependencies,
            ...manifest.optionalDependencies,
          }),
        };
      }),
  );
  const affected = new Set<string>();
  const suiteOwners = new Set<Product>();
  for (const file of files) {
    if (/^(README\.md|AGENTS\.md|CLAUDE\.md|docs\/.*)$/.test(file)) continue;
    if (file.startsWith("tests/e2e/")) {
      const suite = suites[file.slice("tests/e2e/".length)];
      if (!suite?.products.length) return { ...allChecks };
      for (const product of suite.products) suiteOwners.add(product);
      continue;
    }
    const workspace = workspaces.find(({ path }) => file.startsWith(`${path}/`));
    // Root configuration, CI, tooling and unknown/deleted workspaces fail open.
    // packages/config is also consumed through relative tsconfig paths.
    if (!workspace || workspace.path === "packages/config") return { ...allChecks };
    affected.add(workspace.name);
  }
  for (let previousSize = -1; previousSize !== affected.size; ) {
    previousSize = affected.size;
    for (const workspace of workspaces)
      if (workspace.dependencies.some((dependency) => affected.has(dependency)))
        affected.add(workspace.name);
  }
  const paths = new Set(
    workspaces.filter(({ name }) => affected.has(name)).map(({ path }) => path),
  );
  const includesProduct = (product: Product) =>
    suiteOwners.has(product) || productWorkspaces(product).some((path) => paths.has(path));
  const server = includesProduct("server");
  const desktop = includesProduct("desktop");
  return {
    tests: affected.size > 0 || suiteOwners.size > 0,
    desktop,
    server,
    products: [server && "server", desktop && "desktop"].filter(Boolean).join(","),
  };
}
