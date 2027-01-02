import { render } from "@solidjs/web";
import type { JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { onTestFinished } from "vite-plus/test";

export function mount(view: () => JSX.Element) {
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(view, container);
  onTestFinished(() => {
    dispose();
    container.remove();
  });
  flush();
  return container;
}

export function navigateTo(path: string) {
  history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function findButton(container: ParentNode, label: string) {
  return [...container.querySelectorAll("button")].find((button) => button.textContent === label);
}

export function button(container: ParentNode, label: string) {
  const result = findButton(container, label);
  if (!result) {
    throw new Error(`Missing button: ${label}`);
  }
  return result;
}

export function enterValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}
