import { render } from "solid-js/web";
import { App } from "./app";
import "./styles.css";
import "./no-such-file-broken-on-purpose.css";

const root = document.getElementById("root");
if (root) render(() => <App />, root);
