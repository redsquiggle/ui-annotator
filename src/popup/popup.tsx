import "./popup.css";

import { RegistryProvider } from "@effect/atom-react";
import { createRoot } from "react-dom/client";

import { Popup } from "./popup.component.tsx";

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <RegistryProvider>
      <Popup />
    </RegistryProvider>,
  );
