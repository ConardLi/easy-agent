import "./design/tokens.css";
import { MotionConfig } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, applyTheme } from "./App";
import { desktop } from "./lib/desktop";
import { bootstrap } from "./state/actions";
import { loadPrefs, usePrefs } from "./state/prefs";
import { useUi } from "./state/ui";

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

document.documentElement.dataset.platform = desktop.platform;
const [appInfo] = await Promise.all([desktop.app.info(), loadPrefs()]);
useUi.setState({ appInfo });
applyTheme(usePrefs.getState().theme);

createRoot(root).render(
  <StrictMode>
    {/* Follows the system 「减少动态效果」 setting: no movement, only fades. */}
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  </StrictMode>,
);
void bootstrap();
