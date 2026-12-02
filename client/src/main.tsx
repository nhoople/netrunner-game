import { render } from "solid-js/web";
import { App } from "./app";

const brokenOnPurpose: number = "1";
void brokenOnPurpose;
import "./styles.css";

const root = document.getElementById("root");
if (root) render(() => <App />, root);
