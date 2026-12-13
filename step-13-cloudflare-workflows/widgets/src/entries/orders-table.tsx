// Browser entry for ui://orders-table: mounts the widget. Bundled with React and the
// MCP Apps client into one self-contained HTML page by scripts/build-widgets.mjs.
import { createRoot } from "react-dom/client";
import { OrdersTableWidget } from "../OrdersTable.js";

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrdersTableWidget />);
