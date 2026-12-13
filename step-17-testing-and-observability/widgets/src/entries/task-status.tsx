// Browser entry for ui://task-status: mounts the widget. Bundled with React and the
// MCP Apps client into one self-contained HTML page by scripts/build-widgets.mjs.
import { createRoot } from "react-dom/client";
import { TaskStatusWidget } from "../TaskStatus.js";

const root = document.getElementById("root");
if (root) createRoot(root).render(<TaskStatusWidget />);
