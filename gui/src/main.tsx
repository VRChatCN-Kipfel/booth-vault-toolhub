import React from "react";
import ReactDOM from "react-dom/client";
import "./i18n";
import App from "./App";
import { ToastWindow } from "./pages/ToastWindow";

const isToastWindow =
  new URLSearchParams(window.location.search).get("window") === "toast";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isToastWindow ? <ToastWindow /> : <App />}
  </React.StrictMode>,
);
