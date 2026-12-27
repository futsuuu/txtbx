import { render } from "@solidjs/web";
import { App } from "./app.tsx";
import "./styles.css";

const root = document.getElementById("app");
if (root === null) {
  throw new Error("Missing app root");
}
render(() => <App />, root);
