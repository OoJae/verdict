import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../brand/tokens.css";
import "../brand/fonts";
import { App } from "./App";
import { installStrike } from "./lib/motion";
import "./styles.css";

installStrike();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
