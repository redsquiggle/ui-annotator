/*
 * Fiber lookup and owner-stack source resolution adapted from React Grab 0.2.0 and bippy
 * (https://github.com/aidenybai/react-grab, https://github.com/aidenybai/bippy).
 * MIT License — Copyright (c) 2024-present Aiden Bai
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 *
 * Changed by this project: runs in the page's main world, follows marked frame and shadow
 * hosts to the target, accepts any component, and reads React 18 `_debugSource` too.
 */

/**
 * Runs in the page's main world through `chrome.scripting.executeScript`, so it must stay
 * self-contained: no imports or outer references. It reads private, development-only React
 * fields; production builds yield minified names or nothing. The caller treats the result as
 * untrusted and validates it.
 */
export function probeReact(attribute: string): unknown {
  type Fiber = {
    tag: number;
    type: unknown;
    return: Fiber | null;
    child: Fiber | null;
    sibling: Fiber | null;
    alternate: Fiber | null;
    _debugOwner?: unknown;
    _debugStack?: unknown;
    _debugSource?: { fileName?: unknown; lineNumber?: unknown };
  };

  // Each frame or open shadow root holds exactly one marked element: the next host, or the target.
  let root: Document | ShadowRoot | null = document;
  let target: Element | null = null;
  for (let hop = 0; root && hop < 32 && !target; hop++) {
    const marked: Element | null = root.querySelector(`[${attribute}]`);
    if (!marked) return [];
    if (marked.getAttribute(attribute) === "target") target = marked;
    else if (marked.tagName === "IFRAME" || marked.tagName === "FRAME")
      root = (marked as HTMLIFrameElement).contentDocument;
    else root = marked.shadowRoot;
  }
  if (!target) return [];

  let fiber: Fiber | undefined;
  for (let node: Element | null = target, depth = 0; node && !fiber && depth < 64; depth++) {
    const key = Object.keys(node).find((name) => name.startsWith("__reactFiber$"));
    if (key) fiber = Reflect.get(node, key) as Fiber;
    node = node.parentElement;
  }

  const nameOf = (type: unknown, depth = 0): string | undefined => {
    if (depth > 4 || (typeof type !== "function" && (typeof type !== "object" || type === null)))
      return undefined;
    const displayName: unknown = Reflect.get(type, "displayName");
    if (typeof displayName === "string" && displayName) return displayName;
    if (typeof type === "function") return type.name || undefined;
    return nameOf(Reflect.get(type, "render") ?? Reflect.get(type, "type"), depth + 1);
  };

  const location = (frame: string | undefined) =>
    frame
      ?.match(/\(?((?:https?|webpack|file):\/\/[^\s)]+)\)?\s*$/)?.[1]
      ?.replace(/\?[^:]*(?=:\d+:\d+$)/, "");

  // React 19 records a stack at each JSX call; the frame above React's bottom frame is the
  // render function that made the element, so a child the component owns locates its file.
  const definition = (component: Fiber) => {
    for (let child = component.child; child; child = child.sibling) {
      const owner = child._debugOwner;
      if (owner !== component && owner !== component.alternate) continue;
      const stack: unknown = Reflect.get(Object(child._debugStack), "stack");
      const frames = typeof stack === "string" ? stack.split("\n") : [];
      const bottom = frames.findIndex((frame) => frame.includes("react_stack_bottom_frame"));
      return bottom > 0 ? location(frames[bottom - 1]) : undefined;
    }
    return undefined;
  };

  const legacySource = ({ _debugSource: source }: Fiber) =>
    typeof source?.fileName === "string"
      ? `${source.fileName}:${String(source.lineNumber ?? "")}`
      : undefined;

  // Function, class, forwardRef, memo, and simple memo components.
  const componentTags = new Set([0, 1, 11, 14, 15]);
  const components: Array<{ name: string; source?: string }> = [];
  for (let node = fiber ?? null, depth = 0; node && components.length < 12 && depth < 500; depth++) {
    const name = componentTags.has(node.tag) ? nameOf(node.type) : undefined;
    if (name) {
      const source = legacySource(node) ?? definition(node);
      components.push(source ? { name: name.slice(0, 120), source: source.slice(0, 400) } : { name: name.slice(0, 120) });
    }
    node = node.return;
  }
  return components;
}
