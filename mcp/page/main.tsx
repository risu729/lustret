import { RouterProvider } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { app } from "./app.tsx";
import { watch } from "./live.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Vite makes a style sheet of it.
import "./styles.css";

const place = document.getElementById("root");
if (place) createRoot(place).render(<RouterProvider router={app(watch(window))} />);
