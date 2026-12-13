// Browser entry for ui://stock-table: mounts the widget. Bundled with React and the
// MCP Apps client into one self-contained HTML page by scripts/build-widgets.mjs.
import { createRoot } from "react-dom/client";
import { StockTableWidget } from "../StockTable.js";

const root = document.getElementById("root");
if (root) createRoot(root).render(<StockTableWidget />);
