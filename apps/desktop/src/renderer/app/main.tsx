import "@lumen/ui/styles/global.css";
import { LumenApp } from "@lumen/app";
import { createHashHistory } from "@tanstack/history";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createDesktopRuntime } from "../desktopRuntime";

const root = document.getElementById("root");
if (root === null) throw new Error("Renderer root is missing");
const runtime = createDesktopRuntime(window.lumen);
createRoot(root).render(
  <StrictMode>
    <LumenApp runtime={runtime} history={createHashHistory()} />
  </StrictMode>,
);
